// Wires PostgreSQL-backed services and the kernel runtime. Used by main.ts and isolation tests.
// This file is a composition root: it may register kernel adapters (dependency rule apps-not-depend-on-kernel-dsh).
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { KernelProfile, type KernelAdapter } from '@guling/kernel-port';
import {
  CredentialService,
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
  type AuditSink,
  type KernelRegistry,
  type RuntimeLauncher,
  type WorkspaceFs,
} from '@guling/core';
import {
  Database,
  PgCredentialStore,
  PgEventStore,
  PgInstanceStore,
  PgInstructionStore,
  PgLoginStore,
  PgSessionStore,
  PgTenancyRepo,
  PgWebSessionStore,
  type DbConfig,
} from '@guling/db';
import { DshAdapter, supportMatrix } from '@guling/kernel-dsh';
import { launchRemote } from '@guling/runtime-launcher';
import type { ServerDeps } from './context.ts';

export const CREDENTIAL_HEADER = 'x-guling-session';

/** Until step 2.8: security events go to the structured log (spec 002 AC4b). */
export function logAuditSink(log: (obj: Record<string, unknown>) => void): AuditSink {
  return { record: (e) => log({ audit: true, ...e }) };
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
  toolBusUrl?: string;
  /** Override adapters (tests use the fake kernel). */
  adapterFor?: (version: string) => KernelAdapter;
  fs?: WorkspaceFs;
}

export function dshRegistry(config: RuntimeConfig): KernelRegistry {
  const matrix = supportMatrix();
  const supported = new Set(matrix.versions.map((v) => v.version));
  const adapters = new Map<string, KernelAdapter>();
  return {
    resolve(version) {
      const host = config.hosts[version];
      if (host === undefined || !(supported.has(version) || config.adapterFor)) return undefined;
      let adapter = adapters.get(version);
      if (adapter === undefined) {
        adapter = config.adapterFor ? config.adapterFor(version) : new DshAdapter({ version });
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
    async remove(host, instanceId) {
      await fetch(`${host}/instances/${instanceId}`, { method: 'DELETE', headers: { authorization: `Bearer ${secret}` } });
    },
  };
}

export function composeServices(
  config: DbConfig,
  audit: AuditSink,
  runtime: RuntimeConfig,
  log: (e: Record<string, unknown>) => void = () => undefined,
  launcher: RuntimeLauncher = remoteLauncher(runtime.hostSecret),
): { db: Database; deps: ServerDeps; credentials: CredentialService } {
  const db = new Database(config);
  const webSessions = new WebSessionService(new PgWebSessionStore(db));
  const credentials = new CredentialService(new PgCredentialStore(db));
  const tenancy = new TenancyService({ repo: new PgTenancyRepo(db), sessions: webSessions, credentials, audit });
  const kernels = dshRegistry(runtime);
  const pool = new RuntimePool({ store: new PgInstanceStore(db), launcher, kernels }, { log });
  const instructionStore = new PgInstructionStore(db);
  const profile = KernelProfile.parse({
    modelGateway: { baseUrl: runtime.modelGatewayUrl, apiKeyEnv: 'GULING_MODEL_KEY', models: runtime.modelIds.map((id) => ({ id, contextWindow: 131072 })), defaultModel: runtime.modelIds[0]! },
  });
  const kernelVersionFor = async (tenantId: string, spaceId: string) => {
    const space = (await tenancy.spacesOf(tenantId)).find((s) => s.id === spaceId);
    return space?.kernelVersion ?? kernels.productionVersion();
  };
  const sessions = new SessionService({
    pool,
    kernels,
    tenancy,
    workspace: new WorkspaceService(runtime.workspaceRoot, runtime.fs ?? nodeWorkspaceFs, instructionStore),
    credentials,
    store: new PgSessionStore(db),
    events: new EventLog(new PgEventStore(db)),
    config: { profileFor: async () => profile, kernelVersionFor, credentialHeader: CREDENTIAL_HEADER, ...(runtime.toolBusUrl ? { toolBusUrl: runtime.toolBusUrl } : {}) },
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
      instructions: new InstructionService(instructionStore),
      runtime: { pool, reconcileTenantRoutes },
    },
  };
}
