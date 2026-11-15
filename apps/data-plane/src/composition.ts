// Composition root of the data plane (spec 010): core PEP + PostgreSQL stores + HTTP clients.
import { createPublicKey } from 'node:crypto';
import { CredentialService, HandleService, TenancyService, ToolBusService, createRuleInputGuard, WebSessionService, type AuditSink, type InputGuard } from '@guling/core';
import { Ed25519TokenSigner, HANDLE_SCHEME, HandleKeyring } from '@guling/crypto';
import { Database, PgAuditSink, PgBreakGlassStore, PgHandleKeyRegistry, PgHandleStore, PgCredentialStore, PgDataPlaneSessionReader, PgSpaceConfigStore, PgTenancyRepo, PgToolContextSource, PgToolWriteStore, PgWebSessionStore, type DbConfig } from '@guling/db';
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
  /** Entity-handle master key: exactly 32 bytes (spec 012, ADR-0019). */
  handleMasterKey: Uint8Array;
  /** The deployment's own domains (INTERNAL_DOMAINS, spec 014): sending to them is not exfiltration. */
  internalDomains?: string[];
}

/** The handle master key (`platform/data-plane/handles` field `masterKey`): 64 hex characters. Anything else refuses to start. */
export function parseHandleMasterKey(text: string): Buffer {
  const hex = text.trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('the handle master key must be 64 lowercase hex characters (32 bytes)');
  return Buffer.from(hex, 'hex');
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
  const catalog = new RegistryCatalog({ connectors: validateRegistrations(config.connectors), signer, rpc: (url, token, method, params) => mcpRpc(url, token, method, params, 10_000), log, guard: { internalDomains: config.internalDomains ?? [] } });
  const gateway = new ServerGateway({ baseUrl: config.serverInternalUrl, signer });
  const keyring = new HandleKeyring(config.handleMasterKey);
  const handles = new HandleService({ keyring, store: new PgHandleStore(db), log });
  const bus = new ToolBusService({
    contexts: new PgToolContextSource(db),
    credentials,
    tenancy,
    sessions: new PgDataPlaneSessionReader(db),
    configs: new PgSpaceConfigStore(db),
    catalog,
    connectors: new HttpConnectorInvoker({ catalog, signer }),
    approvals: gateway,
    events: gateway,
    writes: new PgToolWriteStore(db),
    audit,
    tx: db,
    log,
    handles,
    guard: overrides.guard ?? createRuleInputGuard({ internalDomains: config.internalDomains ?? [] }),
    // Slow path (write execution) only; tool calls get break-glass from auth_tool_context. No `pdp` here: production
    // uses the rule PDP over ACCESS_POLICY (ADR-0022; composition.test.ts asserts it).
    breakGlass: new PgBreakGlassStore(db),
  });
  let listeners: Listening[] = [];
  return {
    db,
    bus,
    catalog,
    signer,
    async start(): Promise<{ mcp: Listening; internal: Listening }> {
      // A master key other than the registered one would make every existing handle unresolvable: refuse to start.
      if (!(await new PgHandleKeyRegistry(db).check(HANDLE_SCHEME, keyring.fingerprint()))) {
        log({ level: 'fatal', event: 'handle.key-mismatch' });
        throw new Error('handle master key does not match the registered fingerprint');
      }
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
