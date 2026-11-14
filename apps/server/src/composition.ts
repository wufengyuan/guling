// Wires PostgreSQL-backed services and the kernel runtime. Used by main.ts and isolation tests.
// This file is a composition root: it may register kernel adapters (dependency rule apps-not-depend-on-kernel-dsh).
import { createPublicKey } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { KernelProfile, missingCapabilities, type KernelAdapter } from '@guling/kernel-port';
import {
  ApprovalService,
  ConsoleService,
  CredentialService,
  DEFAULT_APPROVAL_TIMEOUTS,
  EventLog,
  InstructionService,
  LocalIdentityProvider,
  RateLimiter,
  RuntimePool,
  SessionService,
  TenancyService,
  WebSessionService,
  WorkspaceService,
  routeKeyOf,
  type ApprovalKind,
  type AuditSink,
  type KernelRegistry,
  type PoolOptions,
  type RuntimeLauncher,
  type WorkspaceFs,
  type WriteExecutor,
  type WriteOutcome,
} from '@guling/core';
import { Ed25519TokenSigner } from '@guling/crypto';
import {
  Database,
  PgApprovalStore,
  PgAuditQueryStore,
  PgModelCatalogStore,
  PgSpaceConfigStore,
  PgAuditSink,
  PgApprovalSweepSource,
  PgCredentialStore,
  PgEventStore,
  PgInstanceStore,
  PgInstructionStore,
  PgLoginStore,
  PgSessionStore,
  PgSessionSweepSource,
  PgTenancyRepo,
  PgToolWriteStore,
  PgToolWriteSweepSource,
  PgWebSessionStore,
  type DbConfig,
} from '@guling/db';
import { DshAdapter, supportMatrix } from '@guling/kernel-dsh';
import { launchRemote, listRemote, relaunchRemote } from '@guling/runtime-launcher';
import type { ServerDeps } from './context.ts';

export { CREDENTIAL_HEADER } from './context.ts';
import { CREDENTIAL_HEADER } from './context.ts';

/**
 * The tamper-evident audit log (spec 005) plus a one-line structured log entry (type and target only) so operators
 * can search recent events without querying the database.
 */
export function databaseAuditSink(db: Database, log: (obj: Record<string, unknown>) => void): AuditSink {
  const sink = new PgAuditSink(db);
  return {
    async record(e) {
      try {
        await sink.record(e);
      } catch (error) {
        // Cause type/code only: pg's `detail` on a check failure contains the whole row (the payload).
        const cause = (error as { cause?: { code?: unknown; name?: unknown } }).cause;
        log({ level: 'warn', event: 'audit.write-failed', auditType: e.type, tenantId: e.tenantId, causeCode: cause?.code, causeName: cause?.name });
        throw error;
      }
      // Written when the row is inserted, not when it commits: an enclosing transaction may still roll it back.
      log({ audit: true, committed: false, type: e.type, tenantId: e.tenantId, target: e.target });
    },
  };
}

export const nodeWorkspaceFs: WorkspaceFs = {
  ensureDir: async (p) => void (await mkdir(p, { recursive: true, mode: 0o755 })),
  writeFile: (p, c) => writeFile(p, c, { mode: 0o644 }),
  removeFile: (p) => rm(p, { force: true }),
};

export interface RuntimeConfig {
  /** kernel version → runtime-host base URL */
  hosts: Record<string, string>;
  hostSecret: string;
  modelGatewayUrl: string;
  modelIds: string[];
  workspaceRoot: string;
  /** The data plane's MCP endpoint, `http(s)://host[:port]/mcp` (spec 010); mounts are `${toolBusUrl}/i/<instance>`. */
  toolBusUrl: string;
  /** Base URL of the data plane's internal API (write execution). */
  dataPlaneInternalUrl: string;
  /** Server's Ed25519 private key (PEM): signs internal tokens to the data plane. */
  serverSigningKeyPem: string;
  /** Data plane's Ed25519 public key (PEM): verifies its internal tokens. */
  dataPlanePublicKeyPem: string;
  approvalTimeouts?: Partial<Record<ApprovalKind, number>>;
  /** Override adapters (tests use the fake kernel). */
  adapterFor?: (version: string) => KernelAdapter;
  fs?: WorkspaceFs;
}

export function dshRegistry(config: RuntimeConfig, log: (event: Record<string, unknown>) => void = () => undefined): KernelRegistry {
  if (config.adapterFor !== undefined && process.env.NODE_ENV === 'production') throw new Error('adapterFor is a test-only override');
  const matrix = supportMatrix();
  const supported = new Set(matrix.versions.map((v) => v.version));
  const adapters = new Map<string, KernelAdapter>();
  return {
    resolve(version) {
      const host = config.hosts[version];
      if (host === undefined || !(supported.has(version) || config.adapterFor)) return undefined;
      let adapter = adapters.get(version);
      if (adapter === undefined) {
        const candidate = config.adapterFor ? config.adapterFor(version) : new DshAdapter({ version });
        // Core assumes the required capabilities without branching: a kernel lacking one is refused.
        const missing = missingCapabilities(candidate.capabilities);
        if (missing.length > 0) {
          log({ event: 'kernel.capabilities-missing', version, missing });
          return undefined;
        }
        adapter = candidate;
        adapters.set(version, adapter);
      }
      return { adapter, host };
    },
    productionVersion: () => matrix.production,
    versions: () => Object.keys(config.hosts).filter((v) => supported.has(v) || config.adapterFor !== undefined),
  };
}

export function remoteLauncher(secret: string): RuntimeLauncher {
  return {
    launch: (host, plan) => launchRemote({ baseUrl: host, secret }, plan),
    // runtime-host reuses the plan it validated at creation (spec 009); ours is not sent.
    relaunch: (host, instanceId) => relaunchRemote({ baseUrl: host, secret }, instanceId),
    list: (host) => listRemote({ baseUrl: host, secret }),
    async remove(host, instanceId) {
      // Bounded: a hung runtime-host must not stall health rounds (the removal is retried later).
      const res = await fetch(`${host}/instances/${encodeURIComponent(instanceId)}`, { method: 'DELETE', headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(30_000) });
      // 404: already gone. Anything else means the process may still run (and hold the model key).
      if (!res.ok && res.status !== 404) throw new Error(`runtime-host DELETE ${instanceId}: HTTP ${res.status}`);
    },
  };
}

export const SERVER_KID = 'server';
export const DATA_PLANE_KID = 'data-plane';

/** Calls the data plane's internal API to execute an approved write (spec 010 AC4); one-time jti per call. */
export class DataPlaneWriteExecutor implements WriteExecutor {
  private readonly baseUrl: string;
  private readonly signer: Ed25519TokenSigner;
  constructor(baseUrl: string, signer: Ed25519TokenSigner) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.signer = signer;
  }
  async execute(tenantId: string, approvalId: string): Promise<WriteOutcome> {
    const token = this.signer.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), approvalId, tenantId }, 60);
    const res = await fetch(`${this.baseUrl}/internal/v1/writes/${approvalId}/execute`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tenantId }),
      signal: AbortSignal.timeout(60_000),
    });
    if (res.status !== 200) throw new Error(`data plane HTTP ${res.status}`);
    return (await res.json()) as WriteOutcome;
  }
}

export function composeServices(
  config: DbConfig,
  runtime: RuntimeConfig,
  log: (e: Record<string, unknown>) => void = () => undefined,
  launcher: RuntimeLauncher = remoteLauncher(runtime.hostSecret),
  overrides: { audit?: (db: Database) => AuditSink; pool?: Omit<PoolOptions, 'log'> } = {},
): { db: Database; deps: ServerDeps; credentials: CredentialService } {
  const db = new Database(config);
  // Every business change and its audit row commit together through the ambient transaction (ADR-0016).
  const tx = db;
  const audit = overrides.audit?.(db) ?? databaseAuditSink(db, log);
  const webSessions = new WebSessionService(new PgWebSessionStore(db));
  const credentials = new CredentialService(new PgCredentialStore(db));
  const tenancy = new TenancyService({ repo: new PgTenancyRepo(db), sessions: webSessions, credentials, audit, tx });
  const kernels = dshRegistry(runtime, log);
  const pool = new RuntimePool({ store: new PgInstanceStore(db), launcher, kernels }, { ...overrides.pool, log });
  const instructionStore = new PgInstructionStore(db);
  const profile = KernelProfile.parse({
    modelGateway: { baseUrl: runtime.modelGatewayUrl, apiKeyEnv: 'GULING_MODEL_KEY', models: runtime.modelIds.map((id) => ({ id, contextWindow: 131072 })), defaultModel: runtime.modelIds[0]! },
  });
  const kernelVersionFor = async (tenantId: string, spaceId: string) => {
    const space = (await tenancy.spacesOf(tenantId)).find((s) => s.id === spaceId);
    return space?.kernelVersion ?? kernels.productionVersion();
  };
  const sessions = new SessionService({
    audit,
    tx,
    pool,
    kernels,
    tenancy,
    workspace: new WorkspaceService(runtime.workspaceRoot, runtime.fs ?? nodeWorkspaceFs, instructionStore),
    credentials,
    store: new PgSessionStore(db),
    events: new EventLog(new PgEventStore(db)),
    log,
    sweepSource: new PgSessionSweepSource(db),
    config: {
      profileFor: async () => profile,
      kernelVersionFor,
      credentialHeader: CREDENTIAL_HEADER,
      toolBusUrl: runtime.toolBusUrl,
    },
  });
  // Registered here, before main's reconcileOnStartup(): interrupted sessions also cancel their to-dos.
  const signer = Ed25519TokenSigner.fromPem(SERVER_KID, runtime.serverSigningKeyPem, createPublicKey(runtime.serverSigningKeyPem).export({ type: 'spki', format: 'pem' }).toString());
  const writes = new PgToolWriteStore(db);
  const approvals = new ApprovalService({
    store: new PgApprovalStore(db),
    sweepSource: new PgApprovalSweepSource(db),
    sessions,
    tenancy,
    audit,
    tx,
    log,
    config: { timeoutSeconds: { ...DEFAULT_APPROVAL_TIMEOUTS, ...runtime.approvalTimeouts } },
    writes,
    writeSweepSource: new PgToolWriteSweepSource(db),
    executor: new DataPlaneWriteExecutor(runtime.dataPlaneInternalUrl, signer),
  });
  const reconcileTenantRoutes = async (tenantId: string) => {
    const spaces = (await tenancy.spacesOf(tenantId)).filter((s) => s.status === 'active');
    const keys = new Set(spaces.map((s) => routeKeyOf(tenantId, s.kernelVersion ?? kernels.productionVersion(), profile)));
    await pool.reconcileRoutes(tenantId, keys);
  };
  return {
    db,
    credentials,
    deps: {
      identity: new LocalIdentityProvider(new PgLoginStore(db)),
      loginLimiter: new RateLimiter(),
      webSessions,
      tenancy,
      sessions,
      approvals,
      credentials,
      instructions: new InstructionService(instructionStore, { audit, tx, spaceInTenant: async (tenantId, spaceId) => (await tenancy.spacesOf(tenantId)).some((s) => s.id === spaceId) }),
      audit,
      console: new ConsoleService({ configs: new PgSpaceConfigStore(db), models: new PgModelCatalogStore(db), auditQuery: new PgAuditQueryStore(db), audit, tx }),
      runtime: { pool, reconcileTenantRoutes, kernels: () => ({ production: kernels.productionVersion(), versions: kernels.versions() }) },
      internalVerifier: Ed25519TokenSigner.fromPem(DATA_PLANE_KID, undefined, runtime.dataPlanePublicKeyPem),
    },
  };
}
