// Composition root of the data plane (spec 010): core PEP + PostgreSQL stores + HTTP clients.
import { createPublicKey } from 'node:crypto';
import { CredentialService, TenancyService, ToolBusService, WebSessionService, type AuditSink, type InputGuard } from '@guling/core';
import { Ed25519TokenSigner } from '@guling/crypto';
import { Database, PgAuditSink, PgCredentialStore, PgSessionStore, PgSpaceConfigStore, PgTenancyRepo, PgToolContextSource, PgToolWriteStore, PgWebSessionStore, type DbConfig } from '@guling/db';
import { RegistryCatalog, validateRegistrations, type ConnectorRegistration } from './catalog.ts';
import { HttpConnectorInvoker } from './connectors.ts';
import { listenInternal } from './internal.ts';
import { listenMcp, type Listening } from './mcp.ts';
import { mcpRpc } from './rpc.ts';
import { ServerGateway } from './server-gateway.ts';

export const DATA_PLANE_KID = 'data-plane';
export const SERVER_KID = 'server';

export interface DataPlaneConfig {
  db: DbConfig;
  serverInternalUrl: string;
  connectors: ConnectorRegistration[];
  /** Private key of the data plane (signs connector, catalog and internal tokens). */
  signingKeyPem: string;
  /** Public key of the server (verifies the server's internal tokens). */
  serverPublicKeyPem: string;
  mcp: { host: string; port: number };
  internal: { host: string; port: number };
}

const publicOf = (privatePem: string) => createPublicKey(privatePem).export({ type: 'spki', format: 'pem' }).toString();

export function auditSinkWithLog(db: Database, log: (e: Record<string, unknown>) => void): AuditSink {
  const sink = new PgAuditSink(db);
  return {
    async record(e) {
      try {
        await sink.record(e);
      } catch (error) {
        log({ level: 'warn', event: 'audit.write-failed', auditType: e.type, tenantId: e.tenantId });
        throw error;
      }
    },
  };
}

export function composeDataPlane(config: DataPlaneConfig, log: (e: Record<string, unknown>) => void = () => undefined, overrides: { guard?: InputGuard; audit?: (db: Database) => AuditSink } = {}) {
  const db = new Database(config.db);
  const audit = overrides.audit?.(db) ?? auditSinkWithLog(db, log);
  const credentials = new CredentialService(new PgCredentialStore(db));
  const tenancy = new TenancyService({ repo: new PgTenancyRepo(db), sessions: new WebSessionService(new PgWebSessionStore(db)), credentials, audit, tx: db });
  const signer = Ed25519TokenSigner.fromPem(DATA_PLANE_KID, config.signingKeyPem, publicOf(config.signingKeyPem));
  const serverVerifier = Ed25519TokenSigner.fromPem(SERVER_KID, undefined, config.serverPublicKeyPem);
  const catalog = new RegistryCatalog({ connectors: validateRegistrations(config.connectors), signer, rpc: (url, token, method, params) => mcpRpc(url, token, method, params, 10_000), log });
  const gateway = new ServerGateway({ baseUrl: config.serverInternalUrl, signer });
  const bus = new ToolBusService({
    contexts: new PgToolContextSource(db),
    credentials,
    tenancy,
    sessions: new PgSessionStore(db),
    configs: new PgSpaceConfigStore(db),
    catalog,
    connectors: new HttpConnectorInvoker({ catalog, signer }),
    approvals: gateway,
    events: gateway,
    writes: new PgToolWriteStore(db),
    audit,
    tx: db,
    log,
    ...(overrides.guard ? { guard: overrides.guard } : {}),
  });
  let listeners: Listening[] = [];
  return {
    db,
    bus,
    catalog,
    signer,
    async start(): Promise<{ mcp: Listening; internal: Listening }> {
      await catalog.refresh();
      catalog.start();
      const mcp = await listenMcp(bus, config.mcp.port, config.mcp.host);
      const internal = await listenInternal({ bus, verifier: serverVerifier, log }, config.internal.port, config.internal.host);
      listeners = [mcp, internal];
      return { mcp, internal };
    },
    async close(): Promise<void> {
      catalog.stop();
      for (const l of listeners) await l.close();
      await db.close();
    },
  };
}
