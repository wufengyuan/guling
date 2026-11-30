// Wires PostgreSQL-backed services and the kernel runtime. Used by main.ts and isolation tests.
// This file is a composition root: it may register kernel adapters (dependency rule apps-not-depend-on-kernel-dsh).
import { createHash, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executorModelRouting, KernelProfile, missingCapabilities, type CompositionPolicy, type KernelAdapter } from '@guling/kernel-port';
import {
  ACCESS_POLICY,
  PluginAppService,
  PluginForkService,
  PERSONAL_PLUGIN_MODIFY_NOTE,
  classifyModelDomain,
  ExecutorService,
  routeInDomain,
  type ExecutorStatusView,
  type SealOutcome,
  AuthoringPluginSet,
  AuthoringService,
  ArchiveConsoleService,
  ApprovalService,
  ForensicService,
  AuthService,
  BreakGlassService,
  ConsoleService,
  TenantShellService,
  ModelProviderService,
  AgentSettingsService,
  isProviderBackend,
  memberModelName,
  type ProviderKeyStore,
  CredentialService,
  DEFAULT_APPROVAL_TIMEOUTS,
  DEFAULT_MODEL,
  profileReplyCap,
  DomainError,
  EventLog,
  InProcessTodoHub,
  InstructionService,
  LocalIdentityProvider,
  OidcLoginService,
  PresetService,
  PluginService,
  RunnerPool,
  type PluginCatalogControl,
  type RunnerControl,
  RateLimiter,
  RuntimePool,
  SessionService,
  SpaceGrantService,
  TenancyService,
  TenantKeyring,
  type DekWrapper,
  type TenantHmac,
  TodoNotifier,
  WebSessionService,
  WorkspaceService,
  HostInstructionFs,
  NoThirdPartyContent,
  FixturePluginSet,
  KernelPermissionService,
  PluginSetExecutable,
  PreparationPipeline,
  localToolsOf,
  compositionPolicyFor,
  needsRebuild,
  type EffectivePluginSetSource,
  type PluginArchiveRef,
  withPlatformReviewRefs,
  PERSONAL_WORKSPACE_ROOT,
  type PersonalHosts,
  routeKeyOf,
  spaceConfigOf,
  type ApprovalKind,
  type TenantKeyCreator,
  type AuditSink,
  type HostClass,
  type KernelRegistry,
  type SupervisorClient,
  type OidcProvider,
  type SsoMemberStore,
  type PoolOptions,
  type RuntimeLauncher,
  type WorkspaceFs,
  type WriteExecutor,
  type WriteOutcome,
  MarketService,
  MarketIntakeWorker,
  InstallService,
  InstallPluginSet,
  UnionPluginSet,
  RevocationService,
  identifierFormatsDigest,
  serverModelBackends,
  memberInstallsOf,
  type IntakeHost,
  auditOrAlert as auditOrAlertData,
  type DataMount,
  DataPluginService,
  type DataInstall,
  type DataRunnerControl,
  dataPlugins, InstallsAdmin, refPackage, ConsoleGovernanceService, knowledge, MemoryService, EvaluationService, FeedbackService, ArtifactService, ActivityService, sessionTurnSource } from '@guling/core';
import { CheckpointKeyring, mintModelTokenV3, mintModelTokenV4, type Sm2PublicKey, serviceTokenSignerFromPem, servicePublicPem, type ServiceTokenSigner, sealPackage, suiteFromEnv, verifiersFor, type CryptoSuite, type RetiredKeys } from '@guling/crypto';
import {
  Database,
  PgAccessDirectory,
  PgArchiveStatusStore,
  PgForensicReader,
  PgApprovalStore,
  PgBreakGlassStore,
  PgBreakGlassSweepSource,
  PgGrantSweepSource,
  PgSpaceGrantStore,
  PgAuditQueryStore,
  PgModelCatalogStore,
  PgTenantShellStore,
  PgMemberProviderStore,
  PgModelProviderStore,
  PgAgentSettingsStore,
  PgPluginSettingsStore,
  PgExecutorStore,
  PgSpaceConfigStore,
  PgAuditSink,
  PgApprovalSweepSource,
  PgKernelPermissionOverdueSource,
  PgCredentialStore,
  PgEventStore,
  PgSessionImageStore,
  PgInstanceStore,
  PgInstructionStore,
  PgLoginStore,
  PgSessionStore,
  PgSessionSweepSource,
  PgSsoMemberStore,
  PgTenancyRepo,
  PgTenantDirectory,
  PgToolWriteStore,
  PgToolWriteSweepSource,
  PgWebSessionStore,
  ColumnCrypto,
  PgDekStore,
  PgPresetStore,
  PgAssignmentStore,
  PgPluginStore,
  PgPersonalStore,
  PgDraftRepository,
  PgTurnMarkers,
  PgPreparationStore,
  allTenantIds,
  type DbConfig,
  PgTenantMarketRepository,
  PgPlatformMarketRepository,
  PgIntakeRepository,
  PgRevocationRepository,
  PgInstallRepository,
  PgAdminInstallsRepository,
  PgApprovalOverviewStore,
  PgKnowledgeStore,
  PgMemoryStore,
  PgEvaluationStore,
  PgFeedbackStore,
  PgArtifactStore,
  PgActivityStore,
  PgRowDisableRepository,
  PgMarketAdmission,
  PgSessionDataMounts,
  PgDataPluginRepository,
  readPlatformSuite,
} from '@guling/db';
import { FileDekWrapper, FileKv, FileTenantHmac, ProviderDekWrapper, ProviderTenantHmac, SoftSmProvider } from '@guling/secrets';
import { DshAdapter, supportMatrix } from '@guling/kernel-dsh';
import { launchRemote, listRemote, relaunchRemote } from '@guling/runtime-launcher';
import { AUTHORING_DEFAULTS, type OidcConfig } from './config.ts';
import type { ServerDeps } from './context.ts';
import { OpenIdClientAdapter } from './oidc-client.ts';
import { HttpPersonalHosts, type PersonalHostEntry } from './personal-hosts.ts';
import { DataPlanePluginCatalog, HttpRunnerControl } from './plugins.ts';
import { DataPlaneRevealClient } from './handle-reveal.ts';
import { HttpIntakeHosts, type IntakeHostEntry } from './intake-host.ts';
import { marketApi } from './market.ts';
import { HttpDataRunnerControl } from './data-runners.ts';
import { sessionEvalPort } from './eval-runner.ts';

export { CREDENTIAL_HEADER } from './context.ts';
import { CREDENTIAL_HEADER } from './context.ts';
import { metadataReviewer, presetReviewer, providerProbeClient, reviewUrlOf } from './review-client.ts';

/**
 * The tamper-evident audit log (spec 005) plus a one-line structured log entry (type and target only) so operators
 * can search recent events without querying the database.
 */
/** No intake host chosen yet (replaced once the intake worker exists). */
const noHost = (): string | undefined => undefined;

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
  readFile: async (p) => {
    try {
      return await readFile(p, 'utf8');
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return undefined;
      throw error;
    }
  },
  // Spec 036 AC5: temporary file in the same directory, then rename — a reader never sees a half-written file.
  writeFileAtomic: async (p, c) => {
    const tmp = `${p}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, c, { mode: 0o644, flag: 'wx' });
    await rename(tmp, p);
  },
  listDirs: async (p) => {
    const entries = await readdir(p, { withFileTypes: true }).catch((error: unknown) => {
      if ((error as { code?: string }).code === 'ENOENT') return [];
      throw error;
    });
    return Promise.all(entries.filter((e) => e.isDirectory()).map(async (e) => ({ name: e.name, mtimeMs: (await stat(join(p, e.name))).mtimeMs })));
  },
  removeDir: (p) => rm(p, { recursive: true, force: true }),
};

/**
 * The instance's launch secret (spec 019 AC6): a glm3_ credential signed by Transit and verified with the published key
 * before use; its key version is recorded in `kernel_instances.model_key_version` (`secrets:retire` checks it). Signing
 * failure or a result that does not verify throws: the instance does not start (session creation 503).
 */
export function instanceModelSecrets(tokens: RuntimeConfig['modelTokens'], store: { setModelKeyVersion(tenantId: string, id: string, version: number, alg?: 'ed25519' | 'sm2'): Promise<void> }, suite: CryptoSuite = suiteFromEnv(process.env)) {
  return async (id: string, p: KernelProfile, tenantId: string): Promise<Record<string, string>> => {
    const models = p.modelGateway.models.map((m) => m.id);
    // Spec 021 AC11: sm → glm4_ signed by the CryptoProvider's SM2 model-token key; the row records the algorithm.
    if (suite.modelToken.keyAlg === 'sm2') {
      if (tokens.sm2 === undefined) throw new Error('model token: the sm suite needs the SM2 model-token key (CryptoProvider)');
      const { token, version } = await mintModelTokenV4(tokens.sm2.sign, tokens.sm2.publicKey, id, models);
      await store.setModelKeyVersion(tenantId, id, version, 'sm2');
      return { [p.modelGateway.apiKeyEnv]: token };
    }
    const { token, version } = await mintModelTokenV3(tokens.sign, tokens.publicKey, id, models);
    await store.setModelKeyVersion(tenantId, id, version, 'ed25519');
    return { [p.modelGateway.apiKeyEnv]: token };
  };
}

export interface RuntimeConfig {
  /** Spec 021: the crypto suite; default from GULING_CRYPTO. */
  suite?: CryptoSuite;
  /** kernel version → runtime-host base URL */
  hosts: Record<string, string>;
  hostSecret: string;
  modelGatewayUrl: string;
  /**
   * Instance-bound model gateway credentials v3 (spec 019 AC6): Transit signs (`guling-model-token`); the public key of
   * the returned version verifies the result before the credential is handed out.
   */
  modelTokens: {
    sign: (message: Uint8Array) => Promise<{ version: number; signature: Uint8Array }>;
    publicKey: (version: number) => KeyObject | undefined | Promise<KeyObject | undefined>;
    /** Spec 021 (sm): SM2 signing through the CryptoProvider and the published SM2 keys (glm4_). */
    sm2?: { sign: (id: Uint8Array, message: Uint8Array) => Promise<{ version: number; signature: Uint8Array }>; publicKey: (version: number) => Sm2PublicKey | undefined | Promise<Sm2PublicKey | undefined> };
  };
  workspaceRoot: string;
  /** The data plane's MCP endpoint, `http(s)://host[:port]/mcp` (spec 010); mounts are `${toolBusUrl}/i/<instance>`. */
  toolBusUrl: string;
  /** Prototype period: GULING_DEV_DOMAIN_ONLY_EGRESS=1 (compose-dev only) — the "only domain models" label is not shown. */
  devDomainOnlyEgress?: boolean;
  /** NFR-SEC-010 revision pending the user's decision: GULING_DEV_ROOT_SAMPLE_EXEMPTION=1 (compose-dev only). */
  devRootSampleExemption?: boolean;
  /** Base URL of the data plane's internal API (write execution). */
  dataPlaneInternalUrl: string;
  /** Server's Ed25519 private key (PEM): signs internal tokens to the data plane. */
  serverSigningKeyPem: string;
  /** Spec 054: tenant model provider keys, write-only (OpenBao backend only; absent → adding a provider answers 503). */
  modelProviderKeys?: ProviderKeyStore;
  /** Data plane's Ed25519 public key (PEM): verifies its internal tokens. */
  dataPlanePublicKeyPem: string;
  approvalTimeouts?: Partial<Record<ApprovalKind, number>>;
  /** Spec 019: creates each new tenant's Transit KEK; absent only in tests that do not exercise tenant creation. */
  tenantKeys?: TenantKeyCreator;
  /** Single sign-on (spec 016); absent = no providers, every SSO request is refused. */
  oidc?: OidcConfig;
  /** Audit checkpoint public keys and the archive lag threshold (spec 018); main.ts always passes them. */
  /** `retired`: the legacy (spec 018 file) keys, valid only for checkpoints before the cutover (spec 019). */
  audit?: { publicKeysPem: string; maxLagDays: number; retired?: RetiredKeys };
  /**
   * Spec 020: the columns DEK series' KEK (Transit guling-tenant-<id>) and the tenant HMAC. main.ts always passes them;
   * absent only under the test runner (NODE_ENV=test), which gets the file backend in GULING_TEST_KEK_DIR.
   */
  envelope?: { columns: DekWrapper; hmac: TenantHmac };
  /** Override adapters (tests use the fake kernel). */
  adapterFor?: (version: string) => KernelAdapter;
  /** Spec 036 / ADR-0043: trial pool limits and the preset budget margin (defaults when absent). */
  presets?: { trialMaxInstances?: number; trialIdleMinutes?: number; trialSessionTtlHours?: number; budgetMarginBytes?: number };
  /** RUNTIME_LAUNCH_TIMEOUT_MS and NONPROD_CRASH_COOLDOWN_MINUTES (spec 038 design 8; pool defaults when absent). */
  launchTimeoutMs?: number;
  nonprodCrashCooldownMinutes?: number;
  /**
   * The non-production runtime host (spec 038 design 8, ADR-0043): trial instances run only there. Absent = no trial
   * (503 trial-unavailable), never a fallback to a production host.
   */
  nonprod?: NonprodRuntime;
  /** Spec 024 AC21 / AC33: the tenant-pinned executor host; absent = no executor pool (createExecutor answers 503). */
  executor?: ExecutorRuntime;
  fs?: WorkspaceFs;
  /** Connector plugins (spec 038 design 4); absent = no runners (plugin features 503 plugins-unavailable). */
  plugins?: PluginsRuntime;
  /** Personal runtime hosts (spec 039); absent = 503 personal-unavailable (the test runner keeps shared instances). */
  personal?: PersonalRuntime;
  /** Spec 041: intake hosts and market settings; absent = no intake (versions stay `checking`) and no registered formats. */
  market?: MarketRuntime;
  /** Spec 044: data plugin runners and their settings; absent = no runner (registration and orchestration 503 / idle). */
  data?: DataRuntime;
}

export interface DataRuntime {
  runners: dataPlugins.DataRunnerRef[];
  /** Control key per runner (OpenBao platform/server/data-runner/<id>). */
  keys: Record<string, string>;
  /** mTLS client identity `server` and the CA of the runners' certificates. */
  tls?: { ca: string; cert: string; key: string };
  supervisors: ReadonlyMap<string, { verify(): Promise<dataPlugins.SupervisorVerdict> }>;
  /** OpenBao metadata of `kv/guling/data-sources/<tenant>/<ref>` (never the value). */
  credentialExists(tenantId: string, ref: string): Promise<boolean>;
  /** Prototype P0-2: write-only credential entry and reference list (OpenBao backend only). */
  credentialWrite?(tenantId: string, ref: string, value: string): Promise<void>;
  credentialRefs?(tenantId: string): Promise<string[]>;
  /** Claims verification public keys (kid → key). */
  claimsKeys(): Promise<Record<string, string>>;
  deploymentDenied: string[];
  refreshMinutes: number;
  drainMinutes: number;
  /** Tests replace the HTTP control client and the clock. */
  control?: DataRunnerControl;
  clock?: { now(): Date };
}

export interface MarketRuntime {
  intakeHosts: IntakeHostEntry[];
  identifierFormats: unknown[];
  pathHmacKey: Buffer;
  archiveMaxBytes?: number;
  intakeTimeoutMs?: number;
  intakeConcurrency?: number;
  vulndbMaxAgeDays?: number;
  revokeSweepS?: number;
  revokeDeadlineS?: number;
  recycleJobs?: number;
  /** Tests: how long a recycle waits for a new boot nonce. */
  recycleConfirmMs?: number;
  /** AC25: `true` compares with the model gateway's health digest; a function in tests; absent = no comparison (tests only). */
  gatewayFormatsSha256?: true | (() => Promise<string | undefined>);
  /** Tests replace the HTTP intake host client and the clock. */
  intake?: IntakeHost;
  clock?: { now(): Date };
}

export interface PersonalRuntime {
  hosts: PersonalHostEntry[];
  startTimeoutMs: number;
  tenantMaxDefault: number;
  diskQuotaDefaultMiB: number;
  allowDevForm: boolean;
  /** Tests replace the HTTP client and the sandbox's loopback forwarders (no sandbox in the test runner). */
  client?: PersonalHosts;
  loopback?: { modelGatewayUrl: string; toolBusUrl: string };
  /** Spec 040 */
  prepareTimeoutMs?: number;
  kernelPermissionTimeoutS?: number;
  skillIndexCacheS?: number;
  skillContentMaxBytes?: number;
  pluginFixtures?: { assignmentsPath: string; manifestPath: string };
  /** Spec 043: authoring limits (absent: defaults). */
  authoring?: Partial<import('./config.ts').AuthoringLimits>;
}

/**
 * Spec 043 L4: after a review state change of a market version, review trial rows are re-judged at once. Spec 049 (security
 * L4, L5): also a platform recheck, a revocation request's resolution and a package decision's revocation.
 */
export const REVIEW_CHANGING_OPS = ['decideTenantMarketVersion', 'assignTenantMarketReviewer', 'withdrawTenantMarketVersion', 'decidePlatformMarketVersion', 'assignPlatformMarketReviewer', 'withdrawPlatformMarketVersion', 'decideFallbackReview', 'recheckTenantMarketVersion',
  'recheckPlatformMarketVersion', 'resolveRevocationRequest', 'revokePackageDecision'] as const;
export function withReviewHooks(api: import('./market-api.ts').MarketApi, changed: () => void): import('./market-api.ts').MarketApi {
  const out = { ...api };
  for (const op of REVIEW_CHANGING_OPS) {
    const fn = api[op];
    // Spec 049 security review L5: also when the operation fails (it may have committed part of its effect).
    if (fn !== undefined) out[op] = async (c) => {
      try {
        return await fn(c);
      } finally {
        changed();
      }
    };
  }
  return out;
}

/** Spec 049 security review L5: the lapse job (lapsed package decisions) re-judges review trials as well, also on failure. */
export function withLapseHook(lapse: () => Promise<number>, changed: () => void): () => Promise<number> {
  return async () => {
    try {
      return await lapse();
    } finally {
      changed();
    }
  };
}

/** `GET /internal/v1/spaces/{id}/data-profile` (spec 039 design 8); any failure counts as "involves patient data". */
async function dataProfileInvolves(baseUrl: string, signer: ServiceTokenSigner, tenantId: string, spaceId: string): Promise<boolean> {
  const token = signer.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), tenantId }, 60);
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/internal/v1/spaces/${spaceId}/data-profile`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
  if (res.status !== 200) return true;
  return ((await res.json()) as { involvesPatientData?: unknown }).involvesPatientData !== false;
}

export interface PluginsRuntime {
  runners: { id: string; class: 'trial' | 'production'; control: string; key: string }[];
  supervisors: ReadonlyMap<string, SupervisorClient>;
  productionClass: 'enabled' | 'disabled';
  trialIdleMinutes: number;
  production?: { hostVerified: boolean };
  /** GULING_ALLOW_DEV_PLUGIN_HOST=1: runners with supervisor-only root limits may be used (review M2). */
  devHost?: boolean;
  /** Tests replace the HTTP adapters. */
  control?: RunnerControl;
  catalog?: PluginCatalogControl;
}

export interface ExecutorRuntime {
  /** kernel version → executor runtime-host base URL. */
  hosts: Record<string, string>;
  hostSecret: string;
  /** `runtime-dsh-exec-sup`: confirms host restarts before the tenant pin changes (R161, same as R92). */
  supervisor: SupervisorClient;
  maxInstances?: number;
  idleMinutes?: number;
}

export interface NonprodRuntime {
  /** kernel version → nonprod runtime-host base URL. */
  hosts: Record<string, string>;
  hostSecret: string;
  /** Model gateway kernel-np listener: the only launch-plan difference from production (REQ-KER-005). */
  modelGatewayUrl: string;
  /** Data plane kernel-np MCP listener. */
  toolBusUrl: string;
  /** `runtime-dsh-np-sup`: confirms host restarts before the tenant pin changes (R92). */
  supervisor: SupervisorClient;
}

/**
 * The envelope KEKs: main.ts passes Transit (intl) or the CryptoProvider (sm); only the test runner falls back to a
 * stable local file backend — Transit-like files (intl) or the software SM provider over files (sm, spec 021).
 */
export function envelopeFor(runtime: Pick<RuntimeConfig, 'envelope'>, env: Record<string, string | undefined> = process.env, suite: CryptoSuite = suiteFromEnv(env)): { columns: DekWrapper; hmac: TenantHmac } {
  if (runtime.envelope !== undefined) return runtime.envelope;
  if (env.NODE_ENV !== 'test') throw new Error('envelope KEKs are required (Transit guling-tenant-<id>)');
  const dir = env.GULING_TEST_KEK_DIR ?? join(tmpdir(), 'guling-test-kek');
  if (suite.columnAlg === 2) {
    const provider = new SoftSmProvider({ kv: new FileKv(dir), creates: ['columns', 'instructions'] });
    return { columns: new ProviderDekWrapper(provider, 'columns'), hmac: new ProviderTenantHmac(provider) };
  }
  return { columns: new FileDekWrapper(dir, 'columns'), hmac: new FileTenantHmac(dir) };
}

export function dshRegistry(config: RuntimeConfig, log: (event: Record<string, unknown>) => void = () => undefined): KernelRegistry {
  if (config.adapterFor !== undefined && process.env.NODE_ENV === 'production') throw new Error('adapterFor is a test-only override');
  const matrix = supportMatrix();
  const supported = new Set(matrix.versions.map((v) => v.version));
  const adapters = new Map<string, KernelAdapter>();
  const usable = (v: string) => supported.has(v) || config.adapterFor !== undefined;
  return {
    resolve(version, hostClass: HostClass = 'production') {
      // No fallback between classes (ADR-0043): a version without a nonprod host has no nonprod binding; a personal
      // binding needs a personal host of that version (spec 039).
      const host = hostClass === 'nonprod' ? config.nonprod?.hosts[version] : hostClass === 'executor' ? config.executor?.hosts[version] : hostClass === 'personal' ? config.personal?.hosts.find((h) => h.kernelVersion === version)?.hostId : config.hosts[version];
      if (host === undefined || !usable(version)) return undefined;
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
      // Same adapter (same launch policy and patches) for both classes; only the gateway address differs.
      return hostClass === 'nonprod' ? { adapter, host, modelGatewayUrl: config.nonprod!.modelGatewayUrl } : { adapter, host };
    },
    productionVersion: () => matrix.production,
    versions: () => Object.keys(config.hosts).filter(usable),
    hosts: () => [
      ...Object.entries(config.hosts).filter(([v]) => usable(v)).map(([, host]) => ({ host, hostClass: 'production' as const })),
      ...Object.entries(config.nonprod?.hosts ?? {}).filter(([v]) => usable(v)).map(([, host]) => ({ host, hostClass: 'nonprod' as const })),
      ...Object.entries(config.executor?.hosts ?? {}).filter(([v]) => usable(v)).map(([, host]) => ({ host, hostClass: 'executor' as const })),
    ],
  };
}

/**
 * runtime-host client. Each host class has its own secret (spec 038 design 8): nonprod hosts get the nonprod secret,
 * every other host the production one — a nonprod host never sees the production secret.
 */
export function remoteLauncher(secret: string, nonprod?: { hosts: Iterable<string>; secret: string }, executor?: { hosts: Iterable<string>; secret: string }): RuntimeLauncher {
  const nonprodHosts = new Set(nonprod?.hosts ?? []);
  const executorHosts = new Set(executor?.hosts ?? []);
  const secretOf = (host: string) => (nonprodHosts.has(host) ? nonprod!.secret : executorHosts.has(host) ? executor!.secret : secret);
  /** Spec 024: the executor host's working directories (bounded; anything but the expected status throws). */
  const work = async (host: string, method: string, path: string, body: unknown, expect: number[]) => {
    if (!executorHosts.has(host)) throw new Error('executor work only on executor runtime hosts');
    const res = await fetch(`${host}${path}`, { method, headers: { authorization: `Bearer ${secretOf(host)}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!expect.includes(res.status)) {
      await res.body?.cancel();
      throw new Error(`runtime-host ${method} ${path.split('/').slice(0, 2).join('/')}: HTTP ${res.status}`);
    }
    return res;
  };
  return {
    ...(executor === undefined
      ? {}
      : {
          executorWork: {
            async prepare(host: string, tenantId: string, executorId: string, input: { instructions: string; rootMarker: string }) {
              const res = await work(host, 'PUT', `/executor-work/${tenantId}/${executorId}`, input, [201]);
              const out = (await res.json()) as { workingDirectory?: unknown };
              if (typeof out.workingDirectory !== 'string' || !out.workingDirectory.startsWith('/')) throw new Error('runtime-host executor work: malformed response');
              return out.workingDirectory;
            },
            async remove(host: string, tenantId: string, executorId: string) {
              await (await work(host, 'DELETE', `/executor-work/${tenantId}/${executorId}`, undefined, [204])).body?.cancel();
            },
            async purge(host: string, keep: readonly { tenantId: string; executorId: string }[], keepNewerThanMs: number) {
              const res = await work(host, 'POST', '/executor-work/purge', { keep, keepNewerThanMs }, [200]);
              const out = (await res.json()) as { removed?: unknown };
              return typeof out.removed === 'number' ? out.removed : 0;
            },
          },
        }),
    launch: (host, plan) => launchRemote({ baseUrl: host, secret: secretOf(host) }, plan),
    // runtime-host reuses the plan it validated at creation (spec 009); ours is not sent.
    relaunch: (host, instanceId) => relaunchRemote({ baseUrl: host, secret: secretOf(host) }, instanceId),
    list: (host) => listRemote({ baseUrl: host, secret: secretOf(host) }),
    async remove(host, instanceId) {
      // Bounded: a hung runtime-host must not stall health rounds (the removal is retried later).
      const res = await fetch(`${host}/instances/${encodeURIComponent(instanceId)}`, { method: 'DELETE', headers: { authorization: `Bearer ${secretOf(host)}` }, signal: AbortSignal.timeout(30_000) });
      // 404: already gone. Anything else means the process may still run (and hold the model key).
      if (!res.ok && res.status !== 404) throw new Error(`runtime-host DELETE ${instanceId}: HTTP ${res.status}`);
    },
    async recycle(host) {
      // Only nonprod and executor hosts accept it (404 elsewhere); 409 instances-running while any instance runs.
      if (!nonprodHosts.has(host) && !executorHosts.has(host)) throw new Error('recycle is only for nonprod and executor runtime hosts');
      const res = await fetch(`${host}/host/recycle`, { method: 'POST', headers: { authorization: `Bearer ${secretOf(host)}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
      await res.body?.cancel();
      if (res.status !== 202) throw new Error(`runtime-host recycle: HTTP ${res.status}`);
    },
  };
}

/** Catalog model names (migration 0007). */
const MODEL_NAME = /^[a-z0-9][a-z0-9._-]{1,63}$/;

export const SERVER_KID = 'server';
export const DATA_PLANE_KID = 'data-plane';

/** Spec 024 AC9: the data plane's sealing and ledger endpoints (claims executorId + tenantId, one-time jti). */
export class DataPlaneExecutorClient {
  private readonly baseUrl: string;
  private readonly signer: ServiceTokenSigner;
  constructor(baseUrl: string, signer: ServiceTokenSigner) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.signer = signer;
  }
  private token(tenantId: string, executorId: string): string {
    return this.signer.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), executorId, tenantId }, 60);
  }
  /** 30-second bound; a network error or another status is `refused/unavailable` (fail closed). */
  async seal(tenantId: string, executorId: string, text: string): Promise<SealOutcome> {
    try {
      const res = await fetch(`${this.baseUrl}/internal/v1/executors/${executorId}/seal`, { method: 'POST', headers: { authorization: `Bearer ${this.token(tenantId, executorId)}`, 'content-type': 'application/json' }, body: JSON.stringify({ tenantId, text }), signal: AbortSignal.timeout(30_000) });
      if (res.status !== 200 && res.status !== 409) return { status: 'refused', reason: 'unavailable' };
      const out = (await res.json()) as SealOutcome;
      return out.status === 'sealed' || out.status === 'refused' ? out : { status: 'refused', reason: 'unavailable' };
    } catch {
      return { status: 'refused', reason: 'unavailable' };
    }
  }
  async dropLedger(tenantId: string, executorId: string): Promise<void> {
    const res = await fetch(`${this.baseUrl}/internal/v1/executors/${executorId}/ledger`, { method: 'DELETE', headers: { authorization: `Bearer ${this.token(tenantId, executorId)}`, 'content-type': 'application/json' }, body: JSON.stringify({ tenantId }), signal: AbortSignal.timeout(10_000) });
    if (res.status !== 204) throw new Error(`data plane HTTP ${res.status}`);
  }
}

/** Calls the data plane's internal API to execute an approved write (spec 010 AC4); one-time jti per call. */
export class DataPlaneWriteExecutor implements WriteExecutor {
  private readonly baseUrl: string;
  private readonly signer: ServiceTokenSigner;
  constructor(baseUrl: string, signer: ServiceTokenSigner) {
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

/** Spec 020 AC3: asks the data plane to create the tenant's handle DEK version 1 (only it can; H1). */
export class DataPlaneHandleKeys {
  private readonly baseUrl: string;
  private readonly signer: ServiceTokenSigner;
  constructor(baseUrl: string, signer: ServiceTokenSigner) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.signer = signer;
  }
  async create(tenantId: string): Promise<{ version: number; created: boolean }> {
    const token = this.signer.sign({ sub: 'guling-server', aud: 'guling-data-plane', typ: 'internal', jti: crypto.randomUUID(), tenantId }, 60);
    const res = await fetch(`${this.baseUrl}/internal/v1/tenants/${tenantId}/handle-keys`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    if (res.status !== 200 && res.status !== 201) throw new Error(`data plane HTTP ${res.status}`);
    return { version: ((await res.json()) as { version: number }).version, created: res.status === 201 };
  }
}

/**
 * Spec 018: the server only verifies checkpoints (public keys); it never holds the signing key or S3 credentials. Without
 * configured keys only the test runner (NODE_ENV=test) gets a throw-away key; anything else refuses to start.
 */
export function auditKeyringFor(runtime: Pick<RuntimeConfig, 'audit' | 'serverSigningKeyPem' | 'dataPlanePublicKeyPem' | 'suite'>, env: Record<string, string | undefined> = process.env): CheckpointKeyring {
  if (runtime.audit === undefined && env.NODE_ENV !== 'test') throw new Error('audit public keys are required (AUDIT_PUBLIC_KEYS_FILE)');
  return CheckpointKeyring.fromPemBundle(
    runtime.audit?.publicKeysPem ?? generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    [servicePublicPem(runtime.serverSigningKeyPem), runtime.dataPlanePublicKeyPem],
    runtime.audit?.retired,
    // Spec 021 AC5: an SM2 checkpoint key is accepted only under the sm suite.
    verifiersFor(runtime.suite ?? suiteFromEnv(env)).checkpointSigAlgs,
  );
}

// Spec 042 AC7: `dryRun` is the literal "true" (schema: string enum), never a coerced value.
const dry = (c: { query: Record<string, unknown> }) => c.query.dryRun === 'true';
const preview = (impact: unknown) => ({ status: 200, body: { impact, dryRun: true } });

export function composeServices(
  config: DbConfig,
  runtime: RuntimeConfig,
  log: (e: Record<string, unknown>) => void = () => undefined,
  launcher: RuntimeLauncher = remoteLauncher(runtime.hostSecret, runtime.nonprod && { hosts: Object.values(runtime.nonprod.hosts), secret: runtime.nonprod.hostSecret }, runtime.executor && { hosts: Object.values(runtime.executor.hosts), secret: runtime.executor.hostSecret }),
  overrides: { audit?: (db: Database) => AuditSink; pool?: Omit<PoolOptions, 'log'>; ssoMembers?: (db: Database) => SsoMemberStore } = {},
): { db: Database; deps: ServerDeps; credentials: CredentialService; columnKeys: TenantKeyring; runnerPool: RunnerPool } {
  if (overrides.ssoMembers !== undefined && process.env.NODE_ENV === 'production') throw new Error('ssoMembers is a test-only override');
  const db = new Database(config);
  // Spec 021: the deployment suite (checked against the platform record by main.ts before serving).
  const suite = runtime.suite ?? suiteFromEnv(process.env);
  // Every business change and its audit row commit together through the ambient transaction (ADR-0016).
  const tx = db;
  const audit = overrides.audit?.(db) ?? databaseAuditSink(db, log);
  const webSessions = new WebSessionService(new PgWebSessionStore(db), undefined, suite);
  const credentials = new CredentialService(new PgCredentialStore(db), suite);
  const tenancyRepo = new PgTenancyRepo(db);
  // Spec 020: the columns DEK series — the server creates versions (canCreate) and checks tenant status.
  const envelope = envelopeFor(runtime, process.env, suite);
  const columnKeys = new TenantKeyring({ purpose: 'columns', store: new PgDekStore(db), wrapper: envelope.columns, canCreate: true, checkTenantStatus: true, log, suite });
  const columns = new ColumnCrypto(columnKeys, db);
  const grantStore = new PgSpaceGrantStore(db, columns);
  // Membership supersedes an open grant or request in the same transaction (spec 017 AC10).
  const tenancy = new TenancyService({ repo: tenancyRepo, sessions: webSessions, credentials, audit, tx, grants: grantStore, suite, ...(runtime.tenantKeys ? { tenantKeys: runtime.tenantKeys } : {}) });
  const tenants = new PgTenantDirectory(db);
  const oidcConfig = runtime.oidc ?? { providers: [], allowInsecure: false };
  const providers = new Map<string, OidcProvider>(
    oidcConfig.providers.map((p) => [p.tenantCode, { tenantCode: p.tenantCode, issuer: p.issuer, redirectUri: p.redirectUri, client: new OpenIdClientAdapter(p, { allowInsecure: oidcConfig.allowInsecure, log }) }]),
  );
  const oidcKeys = oidcConfig.stateKey && oidcConfig.subjectKey ? { stateKey: oidcConfig.stateKey, subjectKey: oidcConfig.subjectKey } : undefined;
  const kernels = dshRegistry(runtime, log);
  // Each instance gets its own model gateway credential, delivered in its launch plan (spec 013 AC2).
  const instanceStore = new PgInstanceStore(db);
  const authoringLimits = { ...AUTHORING_DEFAULTS, ...runtime.personal?.authoring };
  const personalStore = runtime.personal === undefined ? undefined : new PgPersonalStore(db, { authoringMemberMax: authoringLimits.memberMax, authoringTenantMax: authoringLimits.tenantMax });
  // Spec 043: drafts, their chunks and the authoring instances' trial rows (member transactions).
  const drafts = new PgDraftRepository(db);
  const personalHosts = runtime.personal === undefined ? undefined : (runtime.personal.client ?? new HttpPersonalHosts(runtime.personal.hosts));
  // Spec 040: profile preparation, the effective plugin set (production: none; fixtures only in the development form, AC20).
  const preparationStore = runtime.personal === undefined ? undefined : new PgPreparationStore(db);
  const fixtures = runtime.personal?.pluginFixtures;
  const spaceConfigsForPlugins = new PgSpaceConfigStore(db);
  // Spec 041 AC15: the install table is the effective plugin set; fixtures only in the development form (union).
  const marketRepo = new PgTenantMarketRepository(db);
  const marketClock = runtime.market?.clock ?? { now: () => new Date() };
  const rowDisables = new PgRowDisableRepository(db);
  const installRepo = new PgInstallRepository(db);
  const installs = new InstallService({
    repo: installRepo,
    market: marketRepo,
    audit,
    tx,
    allowMemberInstalls: async (tenantId, spaceId) => memberInstallsOf((await spaceConfigsForPlugins.read(tenantId, spaceId))?.raw ?? {}),
    tenantKernels: async (tenantId) => [...new Set((await tenancy.spacesOf(tenantId)).filter((s) => s.status === 'active').map((s) => s.kernelVersion ?? kernels.productionVersion()))],
    enterSpace: async (p, spaceId) => void (await tenancy.assertCanEnterSpace(p, spaceId)),
    // Spec 042: row disables, the space's kernel version and the member's policy, and the running generations' archives.
    rowRepo: rowDisables,
    rowContext: async (tenantId, spaceId) => {
      const space = (await tenancy.spacesOf(tenantId)).find((s) => s.id === spaceId);
      const kernelVersion = space?.kernelVersion ?? kernels.productionVersion();
      const adapter = kernels.resolve(kernelVersion, 'personal')?.adapter;
      if (space === undefined || adapter?.profilePreparation === undefined || !adapter.capabilities.personalComposition) return undefined;
      const policy = compositionPolicyFor(adapter.capabilities, localToolsOf((await spaceConfigsForPlugins.read(tenantId, spaceId))?.raw ?? {}));
      return { kernelVersion, policy, baseRowIds: new Set(adapter.profilePreparation.baseRows(policy).map((r) => r.id)) };
    },
    runningArchives: async (tenantId, memberId, spaceId) => {
      if (personalStore === undefined || preparationStore === undefined) return [];
      const live = (await personalStore.list(tenantId, memberId)).filter((i) => i.spaceId === spaceId && ['starting', 'ready', 'draining'].includes(i.status));
      return Promise.all(live.map(async (i) => ((await preparationStore.latestOk(tenantId, i.id))?.plugins ?? []).map((x) => x.sha256)));
    },
  });
  const installSet = new InstallPluginSet(installs, rowDisables, tx);
  const pluginSet: EffectivePluginSetSource = fixtures === undefined ? installSet : new UnionPluginSet(installSet, new FixturePluginSet({ assignmentsPath: fixtures.assignmentsPath, manifestPath: fixtures.manifestPath, files: { read: (f) => readFileSync(f, 'utf8'), mtime: (f) => statSync(f).mtimeMs } }), log);
  const admission = new PgMarketAdmission(db);
  const platformMarketRepo = new PgPlatformMarketRepository(db);
  // Spec 049 AC4 (security L1): platform review items get their archive from `platform_market_trial_ref` (no actor).
  const authoringTrials = withPlatformReviewRefs(drafts, async (tenantId, instanceId, trialId) => {
    const r = await platformMarketRepo.reviewTrialRef(tenantId, instanceId, trialId);
    if (r === undefined) return undefined;
    return {
      sha256: r.sha256, label: `platform-review:${r.platformVersionId}`, root: { name: r.rootName, version: r.version ?? '0.0.0' }, executableStatic: r.executableStatic !== false, hasSkills: r.hasSkills === true, skills: r.skills,
      packages: r.packages.map(refPackage), referenceRows: r.referenceRows as PluginArchiveRef['referenceRows'], kernelVersions: r.kernelVersions,
      ...(r.kind === 'data' ? { kind: 'data' as const } : {}),
    };
  });
  const authoringSet = new AuthoringPluginSet({ installs: pluginSet, trials: authoringTrials });
  const localToolsFor = async (tenantId: string, spaceId: string) => localToolsOf((await spaceConfigsForPlugins.read(tenantId, spaceId))?.raw ?? {});
  const pluginExecutable = preparationStore === undefined ? new NoThirdPartyContent() : new PluginSetExecutable({ source: pluginSet, localTools: localToolsFor, sticky: (t, m, sp, pu) => preparationStore.stickyForKey(t, m, sp, pu) });
  // Assigned below once the session service exists (the pipeline is built first).
  // oxlint-disable-next-line unicorn/consistent-function-scoping
  let onRebuilt: (tenantId: string, instanceId: string, info: { reason: string; quarantine: { dir: string | null } | null; sessions: string[] }) => Promise<void> = async () => undefined;
  const preparation = personalHosts === undefined || preparationStore === undefined ? undefined : new PreparationPipeline({ hosts: personalHosts, store: preparationStore, audit, clock: { now: () => new Date() }, log, onRebuilt: (t, i, info) => onRebuilt(t, i, info), buildAdmission: (triples) => admission.buildAdmission(triples), admissible: (t, i, g) => admission.generationAdmissible(t, i, g) });
  const sessionDataMounts = new PgSessionDataMounts(db);
  const pool = new RuntimePool(
    {
      store: instanceStore,
      launcher,
      kernels,
      instanceSecrets: instanceModelSecrets(runtime.modelTokens, instanceStore, suite),
      // R92: every nonprod host is watched by runtime-dsh-np-sup (one nonprod host per deployment in v1).
      // R161: the executor host is watched by runtime-dsh-exec-sup the same way (tenant pin, recycle).
      supervisors: new Map([...Object.values(runtime.nonprod?.hosts ?? {}).map((host) => [host, runtime.nonprod!.supervisor] as const), ...Object.values(runtime.executor?.hosts ?? {}).map((host) => [host, runtime.executor!.supervisor] as const)]),
      ...(personalHosts === undefined || personalStore === undefined ? {} : { personalHosts, personalStore, executableContent: pluginExecutable, ...(preparation === undefined ? {} : { preparation }) }),
    },
    {
      ...(runtime.personal === undefined
        ? {}
        : { ...(runtime.personal.loopback === undefined ? {} : { personalModelGatewayUrl: runtime.personal.loopback.modelGatewayUrl }), personalStartTimeoutMs: runtime.personal.startTimeoutMs, personalPrepareTimeoutMs: runtime.personal.prepareTimeoutMs ?? 120_000, personalTenantMaxDefault: runtime.personal.tenantMaxDefault, personalDiskQuotaDefaultMiB: runtime.personal.diskQuotaDefaultMiB, personalAllowDevForm: runtime.personal.allowDevForm, ...(fixtures === undefined ? {} : { personalPluginsOnHost: async (hostId: string) => runtime.personal!.allowDevForm && (await personalHosts!.health(hostId)).form === 'dev' }) }),
      ...(runtime.presets?.trialMaxInstances !== undefined ? { trialMaxInstances: runtime.presets.trialMaxInstances } : {}),
      ...(runtime.presets?.trialIdleMinutes !== undefined ? { trialIdleMs: runtime.presets.trialIdleMinutes * 60_000 } : {}),
      ...(runtime.launchTimeoutMs !== undefined ? { launchTimeoutMs: runtime.launchTimeoutMs } : {}),
      ...(runtime.nonprodCrashCooldownMinutes !== undefined ? { trialCooldownMs: runtime.nonprodCrashCooldownMinutes * 60_000 } : {}),
      ...(runtime.executor?.maxInstances !== undefined ? { executorMaxInstances: runtime.executor.maxInstances } : {}),
      ...(runtime.executor?.idleMinutes !== undefined ? { executorIdleMs: runtime.executor.idleMinutes * 60_000 } : {}),
      ...overrides.pool,
      log,
    },
  );
  const instructionStore = new PgInstructionStore(db);
  // Spec 013 AC3: the space's model route names (catalog names) are the model ids the kernel sends to the gateway.
  const spaceConfigs = new PgSpaceConfigStore(db);
  const presetStore = new PgPresetStore(db);
  /**
   * Spec 036 4.4: the space routes, then the sorted, de-duplicated routes of the space's active presets and any extra
   * (trial draft) routes; the default model stays the space orchestrator. Publishing or retiring a preset with new
   * routes changes the route key (new sessions go to a new instance, R86).
   */
  const profileFor = async (tenantId: string, spaceId: string, extraRoutes: readonly string[] = [], memberId?: string) => {
    const raw = await spaceConfigs.read(tenantId, spaceId);
    const route = raw === undefined ? {} : spaceConfigOf(raw.raw).modelRoute;
    const orchestrator = route.orchestrator ?? DEFAULT_MODEL;
    const presetRoutes = await presetStore.activeRevisions(tenantId, spaceId).then((rs) => rs.flatMap((r) => [r.content.routes.orchestrator, r.content.routes.executor]));
    // Spec 054: every model of the tenant's own providers is usable in every space (always egress; the gateway decides).
    const rows = await catalogRows(tenantId);
    const providerModels = [...rows].filter(([, r]) => isProviderBackend(r.backend)).map(([name]) => name);
    // 2026-11-27: models a tenant admin added to a platform row in 设置 › 模型 are usable in every space, like provider models.
    const platformModels = (await modelProviderStore.platformModels(tenantId)).filter((n) => rows.has(n));
    // 2026-11-27: a member's own provider models — only in that member's personal instance profile (`memberId` given by the
    // session service for personal instances only; never shared instances); the gateway checks the owner again.
    const memberRows = memberId === undefined ? [] : (await memberProviderStore.list(tenantId, memberId)).flatMap((r) => r.models.map((bm) => [memberModelName(r.id, bm), { backendModel: bm, maxOutputTokens: r.maxOutputTokens !== undefined && Object.hasOwn(r.maxOutputTokens, bm) ? r.maxOutputTokens[bm] : null }] as const));
    const memberModels = memberRows.map(([name]) => name);
    const memberCaps = new Map(memberRows);
    const rest = [...new Set([route.executor, ...presetRoutes, ...extraRoutes, ...providerModels, ...platformModels, ...memberModels].filter((n): n is string => n !== undefined && n !== orchestrator))].toSorted();
    const ids = [orchestrator, ...rest];
    if (ids.some((id) => id !== DEFAULT_MODEL && !MODEL_NAME.test(id))) throw new DomainError('invalid', '空间的模型路由无效');
    // Spec 052: a model accepts images when its catalog row's backend is declared `imageInput` in MODEL_BACKENDS_FILE.
    const imageInput = (id: string) => executorBackends.get(rows.get(id)?.backend ?? '')?.imageInput === true;
    return KernelProfile.parse({
      // 2026-11-29: each model's own reply cap (set in 设置 › 模型, else by name family); the gateway clamps to the same.
      modelGateway: { baseUrl: runtime.modelGatewayUrl, apiKeyEnv: 'GULING_MODEL_KEY', models: ids.map((id) => ({ id, contextWindow: 131072, maxTokens: profileReplyCap(id, memberCaps.get(id) ?? rows.get(id)), ...(imageInput(id) ? { imageInput: true } : {}) })), defaultModel: orchestrator },
    });
  };
  const kernelVersionFor = async (tenantId: string, spaceId: string) => {
    const space = (await tenancy.spacesOf(tenantId)).find((s) => s.id === spaceId);
    return space?.kernelVersion ?? kernels.productionVersion();
  };
  const sessionStore = new PgSessionStore(db, columns);
  const modelProviderStore = new PgModelProviderStore(db);
  const memberProviderStore = new PgMemberProviderStore(db);
  // Spec 055: 设置 › 内置插件 / Agent 预设 — the member's built-in row disables and default preset per space.
  // Spec 051 revision 2026-11-29: members' saved settings of third-party DSH plugins (and plugin-interface activity).
  const pluginSettings = new PgPluginSettingsStore(db);
  const agentSettings = new AgentSettingsService({
    store: new PgAgentSettingsStore(db),
    audit,
    tx,
    tenancy: { assertCanEnterSpace: (p, spaceId) => tenancy.assertCanEnterSpace(p, spaceId) },
    adapterFor: async (tenantId, spaceId) => kernels.resolve(await kernelVersionFor(tenantId, spaceId), 'personal')?.adapter,
    localTools: localToolsFor,
    spacePresets: (p, spaceId) => presets.listSpacePresets(p, spaceId),
  });
  // Spec 056 package C (security review L7): confirmed memory items are rendered into AGENTS.md by BOTH workspaces.
  const memoryStore = new PgMemoryStore(db);
  const workspace = new WorkspaceService(runtime.workspaceRoot, runtime.fs ?? nodeWorkspaceFs, instructionStore, { log, suite, memory: memoryStore, ...(runtime.presets?.budgetMarginBytes !== undefined ? { presetBudgetMarginBytes: runtime.presets.budgetMarginBytes } : {}) });
  const sessions: SessionService = new SessionService({
    audit,
    tx,
    pool,
    kernels,
    tenancy,
    workspace,
    credentials,
    store: sessionStore,
    events: new EventLog(new PgEventStore(db, columns), log),
    // Spec 052: message images (encrypted with the session column key, tenant RLS).
    images: new PgSessionImageStore(db, columns),
    // Spec 020 M6: a session starts and a message reaches the kernel only when the tenant's column DEK is usable.
    cryptoGate: async (tenantId) => void (await columnKeys.prepare(tenantId, 64)),
    log,
    sweepSource: new PgSessionSweepSource(db),
    config: {
      profileFor,
      kernelVersionFor,
      credentialHeader: CREDENTIAL_HEADER,
      toolBusUrl: runtime.toolBusUrl,
      // Spec 024 security review M1: shared-instance turns are written too (auth_tool_context returns their source).
      sharedTurns: new PgTurnMarkers(db),
      ...(runtime.devDomainOnlyEgress === true ? { devDomainOnlyEgress: true } : {}),
      // Spec 054: the member's default model, when the session's profile holds it.
      memberDefaultModel: async (tenantId: string, memberId: string, ids: readonly string[]) => {
        const m = await modelProviderStore.defaultModel(tenantId, memberId);
        return m !== undefined && ids.includes(m) ? m : undefined;
      },
      // Spec 055: the member's default space preset for a new session naming none.
      memberDefaultPreset: (tenantId: string, memberId: string, spaceId: string) => agentSettings.defaultSpacePreset(tenantId, memberId, spaceId),
      ...(runtime.nonprod === undefined ? {} : { toolBusUrlNonprod: runtime.nonprod.toolBusUrl }),
      ...(runtime.presets?.trialSessionTtlHours !== undefined ? { trialSessionTtlHours: runtime.presets.trialSessionTtlHours } : {}),
      // Spec 039: interactive sessions on personal instances; none configured → 503 (the test runner keeps shared ones).
      ...(runtime.personal !== undefined
        ? {
            personal: {
              workspace: () => {
                const fs = new HostInstructionFs(PERSONAL_WORKSPACE_ROOT);
                return { fs, workspace: new WorkspaceService(PERSONAL_WORKSPACE_ROOT, fs, instructionStore, { log, suite, memory: memoryStore, platformNote: PERSONAL_PLUGIN_MODIFY_NOTE, ...(runtime.presets?.budgetMarginBytes !== undefined ? { presetBudgetMarginBytes: runtime.presets.budgetMarginBytes } : {}) }) };
              },
              executable: pluginExecutable,
              involvesPatientData: (tenantId: string, spaceId: string) => dataProfileInvolves(runtime.dataPlaneInternalUrl, signer, tenantId, spaceId),
              turns: new PgTurnMarkers(db),
              plugins: pluginSet,
              localTools: localToolsFor,
              // Spec 055: the member's built-in row disables (member-toggleable rows only) join memberDisabledRows.
              builtinRows: (tenantId: string, memberId: string, spaceId: string, adapter: KernelAdapter, policy: CompositionPolicy) => agentSettings.disabledRowsFor(tenantId, memberId, spaceId, adapter, policy),
              // Spec 051 revision 2026-11-29: saved plugin settings enter the last patch layer.
              pluginSettings: (tenantId: string, memberId: string, packageNames: readonly string[]) => pluginSettings.list(tenantId, memberId, packageNames),
              kernelPermissions: { handle: (target, request, tools, signal) => kernelPermissions.handle(target, request, tools, signal) },
              // Spec 021 T024 (A5): the skill-read audit's name HMAC (tenant columns KEK, Transit HMAC).
              hmac: envelope.hmac,
              toolBusUrl: runtime.personal.loopback?.toolBusUrl ?? 'http://127.0.0.1:18081/mcp',
              // Spec 042 AC10: the current generation's archives and the reviewed skill bodies (definer function).
              currentArchives: async (tenantId: string, instanceId: string) => (await preparationStore?.latestOk(tenantId, instanceId))?.plugins.map((x) => ({ sha256: x.sha256, name: x.name })),
              skillBody: (tenantId: string, sha256: string, name: string) => marketRepo.skillBody(tenantId, sha256, name),
              // Spec 044 AC10: session data mounts (recorded, reused on resume) and the relay's exact path list.
              dataMounts: {
                record: (tenantId: string, sessionId: string, mounts: readonly DataMount[], kernelVersion: string) => sessionDataMounts.record(tenantId, sessionId, mounts, kernelVersion),
                recorded: (tenantId: string, sessionId: string) => sessionDataMounts.recorded(tenantId, sessionId),
                instancePaths: (tenantId: string, instanceId: string) => sessionDataMounts.instancePaths(tenantId, instanceId),
                publish: async (tenantId: string, instanceId: string, paths: readonly string[]) => {
                  const live = pool.personalLive(tenantId).find((r) => r.id === instanceId);
                  const hosts = personalHosts as { putDataMounts?: (h: string, i: string, p: readonly string[]) => Promise<void> } | undefined;
                  // Fail closed: without the host's list the relay refuses every data mount path.
                  if (live?.host !== undefined && hosts?.putDataMounts !== undefined) await hosts.putDataMounts(live.host, instanceId, paths);
                },
                conflicts: async (tenantId: string, instanceId: string, conflicts: { installId: string; reason: string; servers: string[] }[]) => {
                  for (const c of conflicts) await auditOrAlertData(audit, { type: 'data-plugin.mount-conflict', tenantId, actor: 'system', target: c.installId, after: { instanceId, installId: c.installId, servers: c.servers, reason: c.reason } }, log);
                },
              },
              // Spec 043: authoring instances only with non-production personal hosts configured.
              ...(runtime.personal.hosts.some((h) => h.hostClass === 'personal-nonprod') || runtime.personal.client !== undefined
                ? {
                    authoring: {
                      plugins: authoringSet,
                      facts: (tenantId: string) => (shas: string[]) => marketRepo.exemptionFacts(tenantId, shas),
                      defaultPurpose: async (tenantId: string, spaceId: string) => {
                        const raw = (await spaceConfigsForPlugins.read(tenantId, spaceId))?.raw as { defaultPurpose?: unknown } | undefined;
                        return raw?.defaultPurpose === 'qc_audit' || raw?.defaultPurpose === 'research' ? raw.defaultPurpose : 'clinical';
                      },
                    },
                  }
                : {}),
            },
          }
        : process.env.NODE_ENV === 'test' ? {} : { personal: 'unavailable' as const }),
    },
  });
  // Spec 036: presets. Session creation resolves them; the preset service closes sessions through the session service.
  const presets = new PresetService({
    suite,
    store: presetStore,
    configs: spaceConfigs,
    models: new PgModelCatalogStore(db),
    instructions: instructionStore,
    tenancy,
    audit,
    tx,
    log,
    capabilitiesFor: async (tenantId, spaceId) => kernels.resolve(await kernelVersionFor(tenantId, spaceId))?.adapter.capabilities,
    // Spec 022 AC14 (R100): the pr1 review through the model gateway (veto only).
    ...(reviewUrlOf(process.env) === undefined ? {} : { presetReview: presetReviewer({ url: reviewUrlOf(process.env)!, signer: serviceTokenSignerFromPem(suite, SERVER_KID, runtime.serverSigningKeyPem, servicePublicPem(runtime.serverSigningKeyPem)) }) }),
  });
  sessions.attachPresets(presets);
  presets.attach(sessions, workspace);
  // Spec 038: connector plugins. Without configured runners the pool has none (every check / trial 503).
  const pluginStore = new PgPluginStore(db);
  const assignmentStore = new PgAssignmentStore(db);
  // Spec 021 table A A3: connector-runner tokens are signed by the suite's algorithm (EdDSA intl / SM2SM3 sm).
  const pluginSigner = serviceTokenSignerFromPem(suite, SERVER_KID, runtime.serverSigningKeyPem, servicePublicPem(runtime.serverSigningKeyPem));
  let pluginService: PluginService | undefined;
  const runnerPool = new RunnerPool({
    runners: (runtime.plugins?.runners ?? []).map((r) => ({ id: r.id, class: r.class })),
    supervisors: runtime.plugins?.supervisors ?? new Map(),
    control: runtime.plugins?.control ?? new HttpRunnerControl(new Map((runtime.plugins?.runners ?? []).map((r) => [r.id, { url: r.control, key: r.key }]))),
    catalog: runtime.plugins?.catalog ?? new DataPlanePluginCatalog(runtime.dataPlaneInternalUrl, pluginSigner),
    assignments: assignmentStore,
    productionClass: runtime.plugins?.productionClass ?? 'disabled',
    ...(runtime.plugins?.production === undefined ? {} : { production: runtime.plugins.production }),
    allowSupervisedRootLimits: runtime.plugins?.devHost === true,
    trialIdleMs: (runtime.plugins?.trialIdleMinutes ?? 5) * 60_000,
    bundleOf: async (tenantId, a) => {
      const plugin = await pluginStore.getPlugin(tenantId, a.pluginId);
      if (plugin === undefined) return undefined;
      if (a.versionId !== null) {
        const v = await pluginStore.getVersion(tenantId, a.versionId);
        return v === undefined ? undefined : { name: plugin.name, bundle: v.bundle };
      }
      const d = a.draftId === null ? undefined : await pluginStore.getDraftById(tenantId, a.draftId);
      return d?.bundle === null || d === undefined ? undefined : { name: plugin.name, bundle: d.bundle };
    },
    suspend: (tenantId, pluginId, reason) => pluginService!.suspend(tenantId, pluginId, reason),
    log,
  });
  pluginService = new PluginService({
    suite,
    store: pluginStore,
    runners: runnerPool,
    tenancy,
    audit,
    tx,
    log,
    productionClass: runtime.plugins?.productionClass ?? 'disabled',
    onlineOf: async (tenantId, pluginId, versionId) => (await assignmentStore.list(tenantId)).some((a) => a.class === 'production' && a.pluginId === pluginId && a.versionId === versionId && a.status === 'ready'),
  });
  const plugins = pluginService;
  sessions.attachPlugins(plugins);
  plugins.attach(sessions);
  tenancy.onSpaceRolesChanged((tenantId, spaceId, memberId, roles) =>
    presets.onSpaceRolesChanged(tenantId, spaceId, memberId, roles).catch((error: unknown) => log({ level: 'alert', event: 'preset.trial-close-failed', tenantId, error: String(error).slice(0, 200) })),
  );
  tenancy.onSpaceRolesChanged((tenantId, spaceId, memberId, roles) =>
    plugins.onSpaceRolesChanged(tenantId, spaceId, memberId, roles).catch((error: unknown) => log({ level: 'alert', event: 'plugin.trial-close-failed', tenantId, error: String(error).slice(0, 200) })),
  );
  // Registered here, before main's reconcileOnStartup(): interrupted sessions also cancel their to-dos.
  // Spec 021 AC11: EdDSA (intl) or SM2SM3 (sm); the verifiers fix the algorithm by the suite.
  const signer = serviceTokenSignerFromPem(suite, SERVER_KID, runtime.serverSigningKeyPem, servicePublicPem(runtime.serverSigningKeyPem));
  const writes = new PgToolWriteStore(db, columns);
  // Spec 020 AC3: a new tenant gets its column DEK (server) and handle DEK (data plane) version 1; failures only alert.
  const handleKeysClient = new DataPlaneHandleKeys(runtime.dataPlaneInternalUrl, signer);
  tenancy.onTenantCreated(async (tenantId) => {
    await columnKeys.ensureCurrent(tenantId).catch((error: unknown) => log({ level: 'alert', event: 'crypto.dek-create-failed', tenantId, purpose: 'columns', code: (error as { publicCode?: string }).publicCode ?? 'error' }));
    await handleKeysClient.create(tenantId).catch((error: unknown) => log({ level: 'alert', event: 'crypto.dek-create-failed', tenantId, purpose: 'handles', error: String(error).slice(0, 200) }));
  });
  const approvalStore = new PgApprovalStore(db, columns);
  const approvals = new ApprovalService({
    store: approvalStore,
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
    kernelPermissions: { decide: (record, memberId, action) => kernelPermissions.decide(record, memberId, action) },
  });
  // Spec 040 AC10: native permission requests of personal instances become `kernel-permission` to-dos.
  // Spec 057 P0-3: activities (message bodies sealed with the tenant column key); summary sessions run no tool (review H1).
  const activityStore = new PgActivityStore(db, columns);
  const kernelPermissions: KernelPermissionService = new KernelPermissionService({ store: approvalStore, audit, hmac: envelope.hmac, tx, timeoutSeconds: runtime.personal?.kernelPermissionTimeoutS ?? 600, overdueSource: new PgKernelPermissionOverdueSource(db), appendEvent: (t, sid, type, payload) => sessions.events.append(t, sid, type, payload), sensitive: (text) => intakeWorker?.isSensitive(text) ?? true, log, toolFreeSession: (t, sid) => activityStore.isSummarySession(t, sid) });
  // Spec 024: executors — only in the executor pool (createExecutor answers 503 without an executor host).
  const modelCatalog = new PgModelCatalogStore(db);
  const executorBackends = serverModelBackends(process.env, (f) => readFileSync(f, 'utf8')) ?? new Map<string, { egress: boolean; auth?: 'none' | 'tenant' | 'platform'; imageInput?: boolean }>();
  const catalogRows = async (tenantId: string) => new Map((await modelCatalog.list(tenantId)).map((m) => [m.name, { egress: m.egress, backend: m.backend, backendModel: m.backendModel, maxOutputTokens: m.maxOutputTokens ?? null }]));
  const executors = runtime.executor === undefined ? undefined : new ExecutorService({
    store: new PgExecutorStore(db),
    sessions: sessionStore,
    events: sessions.events,
    pool,
    kernels,
    credentials,
    env: {
      kernelVersionFor,
      spaceConfig: async (tenantId, spaceId) => {
        const raw = await spaceConfigs.read(tenantId, spaceId);
        if (raw === undefined) return undefined;
        const c = spaceConfigOf(raw.raw);
        return { modelRoute: c.modelRoute, toolAllowlist: c.toolAllowlist };
      },
      rolesOf: async (tenantId, memberId, spaceId) => {
        const p = await tenancy.principal(tenantId, memberId).catch(() => undefined);
        if (p === undefined || !(await tenancy.assertCanEnterSpace(p, spaceId).then(() => true, () => false))) return undefined;
        return p.spaceRoles.get(spaceId) ?? [];
      },
      // Design revision 1: the pool instance's profile lists only the execution model, as its default.
      executorProfile: async (tenantId, _spaceId, model) => {
        if (model !== DEFAULT_MODEL && !MODEL_NAME.test(model)) throw new DomainError('invalid', '空间的模型路由无效');
        const maxTokens = profileReplyCap(model, model === DEFAULT_MODEL ? undefined : (await catalogRows(tenantId)).get(model));
        return KernelProfile.parse({ modelGateway: { baseUrl: runtime.modelGatewayUrl, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: model, contextWindow: 131072, maxTokens }], defaultModel: model } });
      },
      catalog: catalogRows,
      backends: executorBackends,
      toolBusUrl: runtime.toolBusUrl,
      credentialHeader: CREDENTIAL_HEADER,
      instructionRootMarker: KernelProfile.parse({ modelGateway: { baseUrl: runtime.modelGatewayUrl, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: DEFAULT_MODEL }], defaultModel: DEFAULT_MODEL } }).instructionRootMarker,
      // Spec 024 AC26: the parent's data mounts (read) and the executor's own rows (written in its creation transaction).
      dataMounts: { recorded: (tenantId, sessionId) => sessionDataMounts.recorded(tenantId, sessionId), record: (tenantId, sessionId, mounts, kernelVersion) => sessionDataMounts.record(tenantId, sessionId, mounts, kernelVersion) },
    },
    parents: {
      turnOf: (sessionId) => sessions.turnOf(sessionId),
      recovering: (tenantId, sessionId) => sessions.recoveryPending(tenantId, sessionId),
      deliver: (tenantId, sessionId, text, extra) => sessions.deliver(tenantId, sessionId, text, 'executor', extra),
      closeForRouteLock: async (tenantId, sessionId) => void (await sessions.closeSessions(tenantId, [sessionId], 'l3-route-locked')),
    },
    dataPlane: new DataPlaneExecutorClient(runtime.dataPlaneInternalUrl, signer),
    audit,
    tx,
    log,
  });
  if (executors !== undefined) {
    // AC10: the parent's end (closed, expired, interrupted, grant ended, member deactivated) and its "停止" cascade.
    sessions.onSessionEnded((tenantId, sessionId) => executors.endForParent(tenantId, sessionId, 'parent-ended'));
    sessions.onSessionCancelled((tenantId, sessionId) => executors.endForParent(tenantId, sessionId, 'user-cancel'));
  }
  /** Spec 024 AC14: the space's executor status (display only; capability of the executor host's adapter). */
  const executorStatus = async (tenantId: string, spaceId: string, spaceConfig: { modelRoute: { orchestrator?: string; executor?: string } }, kernelVersion: string | null): Promise<ExecutorStatusView> => {
    const binding = kernels.resolve(kernelVersion ?? kernels.productionVersion(), 'executor');
    const routing = binding === undefined ? 'none' : executorModelRouting(binding.adapter.capabilities);
    if (routing === 'none') return { state: 'unsupported' };
    const model = spaceConfig.modelRoute.executor;
    if (model === undefined) return { state: 'not-configured' };
    const rows = await catalogRows(tenantId);
    const inDomain = classifyModelDomain(model, rows.get(model), executorBackends) === 'in-domain';
    const parentRouteInDomain = routeInDomain(spaceConfig.modelRoute, rows, executorBackends);
    const levels = Object.values(ACCESS_POLICY.purposes).map((r) => r.domainMaxLevel);
    const ceiling = inDomain ? (levels.includes('L3') ? 'L3' : levels.includes('L2') ? 'L2' : 'L1') : (ACCESS_POLICY.kernelMaxLevel as 'L1' | 'L2');
    const state = routing === 'shared' ? (inDomain ? 'shared-ready' : 'shared-not-in-domain') : 'per-session-ready';
    void spaceId;
    return { state, ceiling, parentRouteInDomain, model };
  };
  // Spec 040 AC7: sessions of a rebuilt instance are interrupted; their event streams say why and where the quarantine is.
  onRebuilt = async (tenantId, _instanceId, info) => {
    for (const sid of info.sessions) {
      await sessions.events.append(tenantId, sid, 'instance.rebuilt', { reason: info.reason, quarantineDir: info.quarantine?.dir ?? null, message: '已隔离可能被插件改写的项目配置，请检查后自行恢复' }).catch(() => undefined);
      await sessions.events.append(tenantId, sid, 'session.interrupted', { reason: '实例已重建，本会话不能再继续，请新建会话' }).catch(() => undefined);
    }
  };
  // Spec 017: temporary grants, break-glass access, to-do signals (single replica, in-process).
  const directory = new PgAccessDirectory(db);
  const todo = new InProcessTodoHub();
  const notifier = new TodoNotifier({ signals: todo, recipients: directory, log });
  const grants = new SpaceGrantService({
    store: grantStore,
    spaces: tenancyRepo,
    configs: spaceConfigs,
    credentials,
    sessions,
    owners: directory,
    notifier,
    sweepSource: new PgGrantSweepSource(db),
    audit,
    tx,
    log,
  });
  tenancy.onGrantsSuperseded((tenantId, spaceId, memberId) => void notifier.grantChanged(tenantId, spaceId, memberId));
  const breakGlassStore = new PgBreakGlassStore(db, columns);
  const breakGlass = new BreakGlassService({
    store: breakGlassStore,
    sessions: sessionStore,
    events: sessions.events,
    tenancy,
    configs: spaceConfigs,
    auditors: directory,
    notifier,
    sweepSource: new PgBreakGlassSweepSource(db),
    audit,
    tx,
    log,
  });
  sessions.attachBreakGlass(breakGlass);
  const reconcileTenantRoutes = async (tenantId: string) => {
    const spaces = (await tenancy.spacesOf(tenantId)).filter((s) => s.status === 'active');
    // Profiles are per space now (spec 013: the model route is part of the profile).
    const keys = new Set<string>();
    for (const s of spaces) {
      // An invalid route only excludes that space; any other failure (a database hiccup) aborts this reconciliation
      // instead of draining every instance of the tenant.
      const p = await profileFor(tenantId, s.id).catch((error: unknown) => {
        if (error instanceof DomainError && error.code === 'invalid') return undefined;
        throw error;
      });
      if (p !== undefined) keys.add(routeKeyOf(tenantId, s.kernelVersion ?? kernels.productionVersion(), p));
    }
    await pool.reconcileRoutes(tenantId, keys);
  };
  // Spec 041: the market, its intake worker and the security revoke.
  const marketRt = runtime.market;
  const revocation = new RevocationService({
    repo: new PgRevocationRepository(db),
    stopper: {
      stop: async (tenantId, instanceId, sha256) => {
        const active = await sessionStore.activeOnInstance(tenantId, instanceId);
        const v = await tx.inTenant(tenantId, () => marketRepo.catalog(tenantId)).then((c) => c.find((x) => x.sha256 === sha256)).catch(() => undefined);
        for (const sess of active) await sessions.events.append(tenantId, sess.id, 'plugin.revoked', { entryTitle: v?.title ?? '', versionLabel: v?.version ?? '', sha256 }).catch(() => undefined);
        await pool.stopPersonal(tenantId, instanceId);
        return active.length;
      },
    },
    audit,
    tx,
    clock: marketClock,
    log,
    deadlineS: marketRt?.revokeDeadlineS ?? 300,
  });
  const intakeHost = marketRt?.intake ?? (marketRt !== undefined && marketRt.intakeHosts.length > 0 ? new HttpIntakeHosts(marketRt.intakeHosts) : undefined);
  let pickIntakeHost: () => string | undefined = noHost;
  const market = new MarketService({ rootContentExemption: runtime.devRootSampleExemption === true, suite, hmac: envelope.hmac, tenant: marketRepo, platform: platformMarketRepo, audit, tx, formats: marketRt?.identifierFormats ?? [], ...(intakeHost === undefined ? {} : { intakeHost }), archiveMaxBytes: marketRt?.archiveMaxBytes ?? 67_108_864, revocation, log, clock: marketClock, pickHost: () => pickIntakeHost() });
  let formatsMatch = marketRt?.gatewayFormatsSha256 === undefined;
  const localFormats = identifierFormatsDigest(marketRt?.identifierFormats ?? [], (t) => createHash('sha256').update(t).digest('hex'));
  const intakeWorker = intakeHost === undefined || marketRt === undefined ? undefined : new MarketIntakeWorker({
    suite,
    repo: new PgIntakeRepository(db), host: intakeHost, audit, tx, clock: marketClock, log, formats: marketRt.identifierFormats, rootContentExemption: runtime.devRootSampleExemption === true, pathHmacKey: marketRt.pathHmacKey,
    kernels: [...new Set(intakeHost.hosts().map((h) => h.kernelVersion))].flatMap((version) => {
      try {
        return [{ version, adapter: runtime.adapterFor ? runtime.adapterFor(version) : new DshAdapter({ version }) }];
      } catch {
        return [];
      }
    }),
    concurrency: marketRt.intakeConcurrency ?? 2, timeoutMs: marketRt.intakeTimeoutMs ?? 600_000, vulndbMaxAgeDays: marketRt.vulndbMaxAgeDays ?? 30, recycleJobs: marketRt.recycleJobs ?? 50, ...(marketRt.recycleConfirmMs === undefined ? {} : { recycleConfirmMs: marketRt.recycleConfirmMs }),
    paused: () => !formatsMatch,
  });
  if (intakeWorker !== undefined) pickIntakeHost = () => intakeWorker.pickHost();
  // Spec 051: DSH plugin apps — browser modules from the instance's current-generation archives (definer function), read in
  // the intake host's read-file sandbox (the server never unpacks); HTTP to plugin Host routes through the app tunnel.
  const pluginAppHosts = personalHosts as { appHttp?: HttpPersonalHosts['appHttp'] } | undefined;
  const pluginApps = runtime.personal === undefined ? undefined : new PluginAppService({
    session: async (p, sessionId) => {
      const s = await sessions.get(p, sessionId);
      return { id: s.id, status: s.status, tenantId: s.tenantId, memberId: s.memberId, instanceId: s.instanceId };
    },
    instanceClass: (instanceId) => pool.instanceClassOf(instanceId),
    hostOf: async (tenantId, instanceId) => pool.personalLive(tenantId).find((r) => r.id === instanceId)?.host,
    currentArchives: async (tenantId, instanceId) => (await preparationStore?.latestOk(tenantId, instanceId))?.plugins.map((x) => ({ sha256: x.sha256, name: x.name })),
    catalog: (tenantId) => tx.inTenant(tenantId, () => marketRepo.catalog(tenantId)),
    drafts: (tenantId, instanceId) => tx.inTenant(tenantId, () => marketRepo.pluginAppDrafts(tenantId, instanceId)),
    archive: (tenantId, instanceId, sha256) => tx.inTenant(tenantId, () => marketRepo.pluginAppArchive(tenantId, instanceId, sha256)),
    visible: (tenantId, instanceId, sha256) => tx.inTenant(tenantId, () => marketRepo.pluginAppVisible(tenantId, instanceId, sha256)),
    ...(intakeHost === undefined
      ? {}
      : {
          readFile: async (archive: Buffer, pkg: { name: string; version: string }, path: string) => {
            const hostId = pickIntakeHost() ?? intakeHost.hosts()[0]?.hostId;
            if (hostId === undefined) throw new Error('no intake host');
            const job = `pa-${crypto.randomUUID()}`;
            try {
              return await intakeHost.readFile(hostId, { job, archive, package: pkg, path });
            } finally {
              await intakeHost.done(hostId, job).catch(() => undefined);
            }
          },
        }),
    ...(pluginAppHosts?.appHttp === undefined ? {} : { appHttp: (hostId: string, instanceId: string, r: Parameters<HttpPersonalHosts['appHttp']>[2]) => pluginAppHosts.appHttp!.call(personalHosts, hostId, instanceId, r) }),
    audit,
    settings: pluginSettings,
    // Spec 051 revision 2026-11-29: the instance's kernel version decides whether (and how) its settings are recorded.
    pluginSettingsOf: (tenantId, instanceId) => {
      const live = pool.personalLive(tenantId).find((r) => r.id === instanceId);
      const adapter = live === undefined ? undefined : kernels.resolve(live.kernelVersion, 'personal')?.adapter;
      return adapter?.capabilities.pluginSettings === true ? adapter.profilePreparation?.pluginSettings : undefined;
    },
    log,
  });
  // Spec 053: "修改此插件" — an installed version (the caller's personal instance's current generation, definer functions) as a
  // draft in a new authoring session; files read in the intake host's read-file sandbox (one at a time, retried while busy).
  const forkHosts = personalHosts as { workspaceSeed?: HttpPersonalHosts['workspaceSeed'] } | undefined;
  let forkReads: Promise<unknown> = Promise.resolve();
  const pluginFork = runtime.personal === undefined || intakeHost === undefined || forkHosts?.workspaceSeed === undefined ? undefined : new PluginForkService({
    audit,
    log,
    ports: {
      session: async (p, sessionId) => {
        const s = await sessions.get(p, sessionId);
        return { id: s.id, tenantId: s.tenantId, memberId: s.memberId, spaceId: s.spaceId, instanceId: s.instanceId, status: s.status, ...(s.kind === undefined ? {} : { kind: s.kind }) };
      },
      instanceClass: (instanceId) => pool.instanceClassOf(instanceId),
      currentArchives: async (tenantId, instanceId) => (await preparationStore?.latestOk(tenantId, instanceId))?.plugins.map((x) => ({ sha256: x.sha256, name: x.name })),
      catalog: (tenantId) => tx.inTenant(tenantId, () => marketRepo.catalog(tenantId)),
      files: (tenantId, instanceId, sha256) => tx.inTenant(tenantId, () => marketRepo.pluginForkFiles(tenantId, instanceId, sha256)),
      archive: (tenantId, instanceId, sha256) => tx.inTenant(tenantId, () => marketRepo.pluginAppArchive(tenantId, instanceId, sha256)),
      readFile: (archive, pkg, path) => {
        const run = async () => {
          for (let attempt = 0; ; attempt++) {
            const hostId = pickIntakeHost() ?? intakeHost.hosts()[0]?.hostId;
            if (hostId === undefined) throw new DomainError('unavailable', '入库检查暂不可用', { publicCode: 'intake-unavailable' });
            const job = `pf-${crypto.randomUUID()}`;
            try {
              return await intakeHost.readFile(hostId, { job, archive, package: pkg, path });
            } catch (error) {
              if (attempt >= 8 || !/busy/i.test(String((error as { message?: unknown })?.message ?? error) + String((error as { code?: unknown })?.code ?? ''))) throw error;
              await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
            } finally {
              await intakeHost.done(hostId, job).catch(() => undefined);
            }
          }
        };
        const next = forkReads.then(run, run);
        forkReads = next.catch(() => undefined);
        return next;
      },
      entryAuthor: async (tenantId, packageName) => {
        const e = await tx.inTenant(tenantId, () => marketRepo.entryByPackage(tenantId, packageName));
        return e === undefined ? undefined : { authorMemberId: e.authorMemberId };
      },
      createAuthoring: async (p, spaceId) => {
        const r = await sessions.createAuthoring(p, spaceId);
        const workingDirectory = sessions.authoringRoot(r.instanceId);
        if (workingDirectory === undefined) throw new DomainError('unavailable', '创作实例暂不可用，请稍后再试', { publicCode: 'authoring-unavailable' });
        return { sessionId: r.id, instanceId: r.instanceId, workingDirectory };
      },
      seed: async (tenantId, instanceId, target, files) => {
        const live = pool.personalLive(tenantId).find((r) => r.id === instanceId && r.instanceClass === 'authoring');
        if (live === undefined) throw new DomainError('unavailable', '创作实例未运行', { publicCode: 'authoring-unavailable' });
        await forkHosts.workspaceSeed!.call(personalHosts, live.host, instanceId, target, files);
      },
      appendEvent: (tenantId, sessionId, type, payload) => sessions.events.append(tenantId, sessionId, type, payload),
      deliver: (tenantId, sessionId, text) => sessions.deliver(tenantId, sessionId, text, 'approval'),
      sensitive: (text) => intakeWorker?.isSensitive(text) ?? true,
    },
  });
  // Spec 043: the authoring service (packing on the instance's host, scanning on an intake host, decision on the server).
  const authoringKernel = (kernelVersion: string) => kernels.resolve(kernelVersion, 'personal')?.adapter;
  const authoring = new AuthoringService({ hmac: envelope.hmac,
    ports: {
      createSession: async (p, spaceId) => {
        const r = await sessions.createAuthoring(p, spaceId);
        return { sessionId: r.id, instanceId: r.instanceId, purpose: r.purpose };
      },
      session: async (p, sessionId) => {
        const r = await sessionStore.get(p.tenantId, sessionId).catch(() => undefined);
        return r === undefined ? undefined : { id: r.id, tenantId: r.tenantId, memberId: r.memberId, spaceId: r.spaceId, instanceId: r.instanceId, kind: r.kind ?? 'standard', status: r.status };
      },
      recompose: (tenantId, memberId, spaceId, instanceId) => sessions.recomposeAuthoring(tenantId, memberId, spaceId, instanceId).catch((error: unknown) => log({ level: 'warn', event: 'authoring.recompose-failed', tenantId, instanceId, error: String(error).slice(0, 200) })),
      pack: async (tenantId, instanceId, dir) => {
        const live = pool.personalLive(tenantId).find((r) => r.id === instanceId && r.instanceClass === 'authoring');
        if (personalHosts?.authoringPack === undefined) return { ok: false, code: 'pack-failed', items: [] };
        // The draft lives in the authoring instance's workspace: an instance that is not running (e.g. rebuilt after a
        // redeploy, or an older session's instance) cannot pack it — said as such instead of a bare `pack-failed`.
        if (live === undefined) return { ok: false, code: 'pack-instance-unavailable', items: [] };
        return personalHosts.authoringPack(live.host, instanceId, dir, { files: authoringLimits.packMaxFiles, bytes: authoringLimits.packMaxBytes }, authoringLimits.packTimeoutMs);
      },
      scan: async (bytes, sha256) => {
        if (intakeWorker === undefined) throw new DomainError('unavailable', '入库检查暂不可用', { publicCode: 'intake-unavailable' });
        return intakeWorker.scanDraft(bytes, sha256);
      },
      collisions: async (tenantId, memberId, spaceId, instanceId, rootName) => {
        const live = pool.personalLive(tenantId).find((r) => r.id === instanceId);
        const kernelVersion = live?.kernelVersion ?? kernels.productionVersion();
        const adapter = authoringKernel(kernelVersion);
        const base = [...new Set(adapter?.profilePreparation?.baseRows('authoring').map((r) => r.bundle) ?? [])].map((name) => ({ name }));
        const set = (await authoringSet.resolve(tenantId, memberId, spaceId, live?.personal?.purpose as 'clinical' ?? 'clinical', instanceId)).set;
        const others = set.filter((r) => r.root.name.toLowerCase() !== rootName.toLowerCase()).flatMap((r) => r.packages.map((x) => ({ name: x.name, triple: { name: x.name, version: x.version, integrity: x.integrity } })));
        return [...base, ...others];
      },
      baseBundles: async (tenantId, instanceId) => {
        const kernelVersion = pool.personalLive(tenantId).find((r) => r.id === instanceId)?.kernelVersion ?? kernels.productionVersion();
        return [...new Set(authoringKernel(kernelVersion)?.profilePreparation?.baseRows('authoring').map((r) => r.bundle) ?? [])];
      },
      sensitive: (text) => intakeWorker?.isSensitive(text) ?? true,
      registeredRules: intakeWorker?.registeredRules() ?? new Set<string>(),
      // Spec 050 AC6: every configured kernel version with profile preparation judges kernel-scope packages of a draft.
      kernelPreps: kernels.versions().flatMap((v) => {
        const prep = kernels.resolve(v, 'personal')?.adapter.profilePreparation;
        return prep === undefined ? [] : [prep];
      }),
      consumeTrialRequest: (tenantId, sessionId, requestId, path) => kernelPermissions.consumeTrialRequest(tenantId, sessionId, requestId, path),
      principal: (tenantId, memberId) => tenancy.principal(tenantId, memberId),
      appendEvent: (tenantId, sessionId, type, payload) => sessions.events.append(tenantId, sessionId, type, payload),
      notifyAgent: (tenantId, sessionId, text) => sessions.deliver(tenantId, sessionId, text, 'approval'),
      indexPlugins: async (tenantId, instanceId) => {
        const live = pool.personalLive(tenantId).find((r) => r.id === instanceId && r.instanceClass === 'authoring');
        if (live === undefined || personalHosts?.indexPlugins === undefined) throw new DomainError('unavailable', '创作实例未运行', { publicCode: 'authoring-unavailable' });
        return personalHosts.indexPlugins(live.host, instanceId);
      },
      authoringInstance: (tenantId, memberId, spaceId) => sessions.authoringInstanceOf(tenantId, memberId, spaceId),
      preparing: (instanceId) => pool.preparationOf(instanceId) !== undefined,
      currentArchives: async (tenantId, instanceId) => {
        if (preparationStore === undefined || !pool.personalLive(tenantId).some((r) => r.id === instanceId)) return undefined;
        return (await preparationStore.latestOk(tenantId, instanceId))?.plugins.map((x) => x.sha256);
      },
      reset: (tenantId, memberId, spaceId, instanceId) => sessions.resetAuthoring(tenantId, memberId, spaceId, instanceId),
      instanceSpace: (tenantId, instanceId) => pool.personalLive(tenantId).find((r) => r.id === instanceId)?.personal?.spaceId,
      // Security review L8: the queries live in the repository (PgPersonalStore).
      orphanedInstances: async () => {
        const out: { tenantId: string; instanceId: string; memberId: string; reason: 'member-removed' | 'tenant-offboarded' }[] = [];
        if (personalStore === undefined) return out;
        for (const tenantId of await allTenantIds(db)) for (const r of await personalStore.orphanedAuthoring(tenantId)) out.push({ tenantId, instanceId: r.id, memberId: r.memberId, reason: r.reason });
        return out;
      },
      authoringInstances: async (tenantId, o) => ((await personalStore?.authoringInstances(tenantId, o)) ?? []).map((r) => ({ instanceId: r.id, memberId: r.memberId, spaceId: r.spaceId })),
      sessionsOn: async (tenantId, instanceId) => (await sessionStore.activeOnInstance(tenantId, instanceId)).map((r) => r.id),
      localToolsOff: async () => {
        const out: { tenantId: string; instanceId: string; memberId: string; idle: boolean }[] = [];
        if (personalStore === undefined) return out;
        for (const tenantId of await allTenantIds(db)) {
          for (const r of pool.personalLive(tenantId)) {
            if (r.instanceClass !== 'authoring' || r.personal === undefined || r.status !== 'ready') continue;
            if (await localToolsFor(tenantId, r.personal.spaceId)) continue;
            const state = await personalStore.idleState(tenantId, r.id).catch(() => undefined);
            out.push({ tenantId, instanceId: r.id, memberId: r.personal.memberId, idle: state !== undefined && !state.anyTurnActive });
          }
        }
        return out;
      },
      stopInstance: async (tenantId, instanceId) => {
        if (pool.personalLive(tenantId).some((r) => r.id === instanceId)) await pool.stopPersonal(tenantId, instanceId);
      },
      dropInstance: async (tenantId, instanceId) => {
        const row = (await personalStore?.list(tenantId))?.find((r) => r.id === instanceId);
        if (row === undefined || personalStore === undefined) return;
        if (pool.personalLive(tenantId).some((r) => r.id === instanceId)) await pool.stopPersonal(tenantId, instanceId);
        await pool.removePersonalData(tenantId, instanceId, row.hostId);
        await personalStore.markStopped(tenantId, instanceId, false);
        // Spec 049 security review M1: the workspace is gone with the data.
        await personalStore.clearWorkspaceReviewTaint(tenantId, instanceId, 'instance-dropped').catch((error: unknown) => log({ level: 'alert', event: 'authoring.taint-clear-failed', tenantId, instanceId, error: String(error).slice(0, 200) }));
      },
      // ── Spec 049: platform review trials ──
      platformReviewTarget: (p, versionId) => market.platformReviewTrialTarget(p, versionId),
      canEnterSpace: async (p, spaceId) => {
        try {
          await tenancy.assertCanEnterSpace(p, spaceId);
        } catch (error) {
          if (error instanceof DomainError && error.code === 'forbidden') throw new DomainError('forbidden', '你不能进入该空间', { publicCode: 'authoring-forbidden', cause: error });
          throw error;
        }
      },
      spaceKernelVersion: async (tenantId, spaceId) => (await tenancy.spacesOf(tenantId)).find((x) => x.id === spaceId)?.kernelVersion ?? kernels.productionVersion(),
      // "立即重启" (protective, the member's restart path): sessions are told (`authoring.closed`), the composition is
      // recomputed (the item has left) and the instance restarts now — the running turn ends with the kernel's shutdown.
      restartNow: async (tenantId, instanceId, reason) => {
        const live = pool.personalLive(tenantId).find((r) => r.id === instanceId && r.instanceClass === 'authoring');
        if (live?.personal === undefined) return false;
        for (const sid of (await sessionStore.activeOnInstance(tenantId, instanceId)).map((r) => r.id)) await sessions.events.append(tenantId, sid, 'authoring.closed', { reason, restarted: true }).catch(() => undefined);
        await sessions.recomposeAuthoring(tenantId, live.personal.memberId, live.personal.spaceId, instanceId);
        await pool.restartPersonal(tenantId, instanceId, 'composition');
        return true;
      },
      reviewMounted: () => platformMarketRepo.reviewMounted(),
    },
    drafts,
    market,
    audit,
    clock: { now: () => new Date() },
    config: { packsPerHour: authoringLimits.packsPerHour, scanConcurrency: authoringLimits.scanConcurrency, openSubmissionsMax: authoringLimits.openSubmissionsMax, resetsPerHour: authoringLimits.resetsPerHour, packTimeoutMs: authoringLimits.packTimeoutMs, draftsPerInstance: authoringLimits.draftsPerInstance, draftRetentionDays: authoringLimits.draftRetentionDays, limits: { files: authoringLimits.packMaxFiles, bytes: authoringLimits.packMaxBytes } },
    log,
  });
  // Spec 053 (prototype period, DSH-like): the agent's install_bundle starts the trial by itself.
  kernelPermissions.onTrialOffered = (t, requestId, path) => void authoring.autoTrial(t.tenantId, t.memberId, t.sessionId, requestId, path);
  // Spec 043 design 2.4 (security review L7): a member disabled or a space disabled drops the authoring instances at once
  // (authoring.closed); reconciliation stays the backstop.
  tenancy.onMembershipEnded(async (tenantId, ended) => {
    const n = 'memberId' in ended ? await authoring.onMembershipRemoved(tenantId, ended.memberId) : await authoring.onSpaceDisabled(tenantId, ended.spaceId);
    if (n > 0) log({ level: 'info', event: 'authoring.closed-on-membership', tenantId, count: n });
  });
  const checkFormats = async () => {
    const g = marketRt?.gatewayFormatsSha256;
    if (g === undefined) return;
    let remote: string | undefined;
    try {
      remote = g === true ? ((await (await fetch(new URL('/healthz', runtime.modelGatewayUrl), { signal: AbortSignal.timeout(5_000) })).json()) as { identifierFormatsSha256?: string }).identifierFormatsSha256 : await g();
    } catch {
      remote = undefined;
    }
    formatsMatch = remote === localFormats;
    if (!formatsMatch) log({ level: 'alert', event: 'market.identifier-formats-mismatch', reachable: remote !== undefined });
  };
  // Spec 044: data plugins (allowlist, sources, bindings, confirmation, roles, runner orchestration, evidence).
  const dataRt = runtime.data;
  const dataRepo = new PgDataPluginRepository(db);
  // Spec 056 P1: role names a data tool's role rule may name (repository; `member` plus every space member's roles).
  const tenantRoleNames = (tenantId: string) => dataRepo.tenantRoleNames(tenantId);
  const dataInstalls = async (tenantId: string): Promise<DataInstall[]> => {
    const [rows, catalog] = await tx.inTenant(tenantId, async () => [await installRepo.rows(tenantId), await marketRepo.catalog(tenantId)] as const);
    const out: DataInstall[] = [];
    for (const r of rows) {
      if (r.kind !== 'install' || (r.scope !== 'tenant' && r.scope !== 'space') || r.versionId === null || r.sha256 === null || r.entryId === null || r.source === null) continue;
      const v = catalog.find((c) => c.versionId === r.versionId && c.source === r.source);
      const decl = v?.dataDeclaration as dataPlugins.DataDeclaration | undefined;
      if (v === undefined || v.kind !== 'data' || decl === undefined || decl === null || !Array.isArray(decl.servers)) continue;
      out.push({ installId: r.id, scope: r.scope, spaceId: r.spaceId, source: r.source, entryId: r.entryId, versionId: r.versionId, archiveSha256: r.sha256, packageName: r.packageName, title: v.title, declaration: decl, versionState: v.state, installSuspended: v.installSuspended, version: v.version });
    }
    return out;
  };
  const dataPluginService = new DataPluginService({
    suite,
    repo: dataRepo,
    installs: dataInstalls,
    runners: dataRt?.runners ?? [],
    control: dataRt?.control ?? new HttpDataRunnerControl({ runners: dataRt?.runners ?? [], keys: dataRt?.keys ?? {}, tls: dataRt?.tls ?? { ca: '', cert: '', key: '' } }),
    supervisors: dataRt?.supervisors ?? new Map(),
    credentialExists: dataRt?.credentialExists ?? (async () => false),
    ...(dataRt?.credentialWrite === undefined ? {} : { credentialWrite: dataRt.credentialWrite }),
    ...(dataRt?.credentialRefs === undefined ? {} : { credentialRefs: dataRt.credentialRefs }),
    claimsKeys: dataRt?.claimsKeys ?? (async () => ({})),
    deploymentDenied: dataRt?.deploymentDenied ?? [],
    audit,
    tx,
    clock: dataRt?.clock ?? { now: () => new Date() },
    log,
    drainMinutes: dataRt?.drainMinutes ?? 30,
    // Spec 022 AC13: observed data tool metadata through the local supervisor (MODEL_GATEWAY_REVIEW_URL; production: required).
    ...(reviewUrlOf(process.env) === undefined ? {} : { metadataReview: metadataReviewer({ url: reviewUrlOf(process.env)!, signer: serviceTokenSignerFromPem(suite, SERVER_KID, runtime.serverSigningKeyPem, servicePublicPem(runtime.serverSigningKeyPem)) }) }),
    spaceRoleNames: async (tenantId, spaceId) => {
      const r = await db.withTenant(tenantId, (t) => t.query<{ exists: boolean; roles: string[] | null }>(
        'select exists (select 1 from spaces where id = $1) as exists, (select array_agg(distinct x) from space_members m, unnest(m.roles) x where m.space_id = $1) as roles', [spaceId]));
      return r.rows[0]?.exists === true ? [...new Set(['member', ...(r.rows[0]!.roles ?? [])])] : undefined;
    },
    tenantRoleNames,
    sessionOwner: async (tenantId, sessionId) => (await sessionStore.get(tenantId, sessionId).catch(() => undefined))?.memberId,
    // Spec 045: the console's space views (all spaces, disabled included; space disables by root package name).
    spaceDirectory: async (tenantId, limit, disablesLimit) => db.withTenant(tenantId, async (t) => ({
      spaces: (await t.query<{ id: string; name: string; status: 'active' | 'disabled' }>('select id, name, status from spaces order by name, id limit $1', [limit])).rows,
      disables: (await t.query<{ id: string; space_id: string; package_name: string }>("select id, space_id, package_name from plugin_installs where kind = 'disable' and scope = 'space' order by id limit $1", [disablesLimit])).rows.map((r) => ({ id: r.id, spaceId: r.space_id, packageName: r.package_name })),
    })),
    toolCall: async (tenantId, sessionId, toolCallId) => {
      let seq = 0;
      let found: { name: string; startedAt: Date; updatedAt: Date } | undefined;
      for (let page = 0; page < 40; page++) {
        const events = await sessions.events.after(tenantId, sessionId, seq, 500);
        for (const e of events) {
          seq = e.seq;
          if ((e.type !== 'tool.call' && e.type !== 'tool.update') || e.payload.toolCallId !== toolCallId) continue;
          const at = new Date(e.at);
          const name = typeof e.payload.toolName === 'string' ? e.payload.toolName : typeof e.payload.title === 'string' ? e.payload.title : undefined;
          if (found === undefined && e.type === 'tool.call' && name !== undefined) found = { name, startedAt: at, updatedAt: at };
          else if (found !== undefined) found.updatedAt = at;
        }
        if (events.length < 500) break;
      }
      return found;
    },
    adapter: (kernelVersion) => {
      const a = kernels.resolve(kernelVersion, 'personal')?.adapter;
      return a === undefined ? undefined : { mountedToolName: (m, t) => a.mountedToolName(m, t), toolOrigin: (n) => a.toolOrigin(n, 'personal') };
    },
  });
  revocation.register({ onRevoked: (sha) => dataPluginService.onRevoked(sha) });
  // me/plugins: a data plugin whose current version has no ready sandbox is `unavailable`.
  installs.dataUnavailable = async (tenantId) => {
    const [rt, di] = await Promise.all([tx.inTenant(tenantId, () => dataRepo.runtime(tenantId)), dataInstalls(tenantId)]);
    return new Set(di.filter((i) => {
      const rows = rt.filter((r) => r.installId === i.installId && r.archiveSha256 === i.archiveSha256);
      return rows.length === 0 || rows.some((r) => r.state !== 'ready');
    }).map((i) => i.installId));
  };
  const marketDeps = marketApi(market, {
    getMyPlugins: (c) => installs.myPlugins(c.principal, String(c.query.spaceId)),
    createMarketInstall: async (c) => {
      const r = await installs.create(c.principal, c.body as never, { dryRun: dry(c) });
      return dry(c) ? preview(r.impact) : { status: 201, body: r };
    },
    updateMarketInstall: async (c) => {
      const r = await installs.update(c.principal, c.params.installId!, (c.body as { versionId: string }).versionId, { dryRun: dry(c) });
      return dry(c) ? preview(r.impact) : r;
    },
    deleteMarketInstall: async (c) => {
      const r = await installs.remove(c.principal, c.params.installId!, { dryRun: dry(c) });
      return dry(c) ? preview(r.impact) : r;
    },
    createMarketDisable: async (c) => {
      const r = await installs.disable(c.principal, c.body as never, { dryRun: dry(c) });
      if (dry(c)) return preview(r.impact);
      return { status: r.created ? 201 : 200, body: { id: r.id, impact: r.impact } };
    },
    deleteMarketDisable: async (c) => {
      const r = await installs.enable(c.principal, c.params.disableId!, { dryRun: dry(c) });
      return dry(c) ? preview(r.impact) : { status: 204 };
    },
  }, installs);
  const auditKeys = auditKeyringFor(runtime);
  // Spec 022 AC1: the deployment's backends by name (MODEL_BACKENDS_FILE, shared with the gateway; malformed: refuse to start).
  const consoleService = new ConsoleService({ configs: new PgSpaceConfigStore(db), models: new PgModelCatalogStore(db), auditQuery: new PgAuditQueryStore(db), audit, tx, auditors: directory, auditAlgs: verifiersFor(suite).auditAlgs, ...(() => { const b = serverModelBackends(process.env, (f) => readFileSync(f, 'utf8')); return b === undefined ? {} : { backends: b }; })() });
  // Spec 054: tenant model providers (设置 › 模型 and the console's catalog page share it).
  const modelProviders = new ModelProviderService({
    store: modelProviderStore,
    members: memberProviderStore,
    catalog: modelCatalog,
    audit,
    tx,
    tenancy: { assertCanEnterSpace: (p, spaceId) => tenancy.assertCanEnterSpace(p, spaceId), spacesOf: async (tenantId) => (await tenancy.spacesOf(tenantId)).filter((x) => x.status === 'active').map((x) => ({ id: x.id, name: x.name })) },
    ...(runtime.modelProviderKeys === undefined ? {} : { keys: runtime.modelProviderKeys }),
    ...(reviewUrlOf(process.env) === undefined ? {} : { probe: providerProbeClient({ url: reviewUrlOf(process.env)!, signer: serviceTokenSignerFromPem(suite, SERVER_KID, runtime.serverSigningKeyPem, servicePublicPem(runtime.serverSigningKeyPem)) }) }),
    available: async (tenantId, spaceId) => {
      const prof = await profileFor(tenantId, spaceId);
      return { ids: prof.modelGateway.models.map((m) => m.id), spaceDefault: prof.modelGateway.defaultModel };
    },
    backends: executorBackends,
    // Security review M4: plain http / private addresses only with the explicit local opt-in (never on the remote demo).
    dev: process.env.GULING_DEPLOYMENT === 'compose-dev' && process.env.GULING_DEV_PROVIDER_PRIVATE === '1',
    log,
  });
  // Spec 024 AC6 / AC14: executor status on getSpaceConfig; catalog or route changes end running executors.
  consoleService.attachExecutors({
    status: executorStatus,
    modelChanged: async (tenantId, name) => executors?.modelChanged(tenantId, name).catch((error: unknown) => log({ level: 'alert', event: 'executor.route-change-failed', tenantId, error: String(error) })),
    spaceRouteChanged: async (tenantId, spaceId) => executors?.spaceRouteChanged(tenantId, spaceId).catch((error: unknown) => log({ level: 'alert', event: 'executor.route-change-failed', tenantId, error: String(error) })),
  });
  // Spec 056 package D: evaluation runs as the initiator through the session service; feedback and artifacts read turns
  // from the stored events (never trusting client content); evaluation sessions are hidden from session lists.
  const turnSource = sessionTurnSource(sessions);
  const evaluation = new EvaluationService({
    store: new PgEvaluationStore(db), audit, tx, sessions: sessionEvalPort(sessions),
    spaceOf: (t, s) => tenancyRepo.getSpace(t, s),
    canEnterSpace: (p, s) => tenancy.assertCanEnterSpace(p, s).then(() => true, () => false),
    log,
  });
  const feedback = new FeedbackService({ store: new PgFeedbackStore(db), turns: turnSource, audit, tx });
  const artifacts = new ArtifactService({ store: new PgArtifactStore(db), turns: turnSource, audit, tx });
  // Spec 057 P0-3: activity messages are sealed with the tenant column key; shares and summaries read turns from the stored
  // events; a summary is an ordinary turn in a new session of the secretary's own (no new model path).
  const activities = new ActivityService({
    store: activityStore, turns: turnSource, sessions, audit, tx,
    canEnter: (p, s) => tenancy.assertCanEnterSpace(p, s).then(() => true, () => false),
  });
  sessions.attachListFilter((t, m) => evaluation.hiddenSessions(t, m));
  const installsAdmin = new InstallsAdmin({ repo: new PgAdminInstallsRepository(db), market: marketRepo, tx });
  // Spec 056 package A: the console's governance overview — read-only compositions of the services above; the profile
  // summary comes from Guling's own configuration (profileFor, space config, instruction texts, the adapter's base rows),
  // never from DSH_HOME.
  const governance = new ConsoleGovernanceService({
    spaces: async (tenantId) => (await tenancy.spacesOf(tenantId)).map((x) => ({ id: x.id, name: x.name, status: x.status, ...(x.kernelVersion === undefined ? {} : { kernelVersion: x.kernelVersion }) })),
    spaceConfig: async (tenantId, spaceId) => (await spaceConfigs.read(tenantId, spaceId))?.raw,
    approvals: new PgApprovalOverviewStore(db),
    kernels: () => ({ production: kernels.productionVersion(), versions: kernels.versions() }),
    capabilities: (version) => kernels.resolve(version)?.adapter.capabilities,
    instances: async (tenantId) => [
      ...(await pool.list(tenantId)).filter((i) => i.instanceClass !== 'personal' && i.instanceClass !== 'authoring').map((i) => ({ kernelVersion: i.kernelVersion, status: i.status, personal: false, spaceId: null })),
      ...(personalStore === undefined ? [] : (await personalStore.list(tenantId)).map((i) => ({ kernelVersion: i.kernelVersion, status: i.status, personal: true, spaceId: i.spaceId }))),
    ],
    profile: async (tenantId, spaceId) => {
      const prof = await profileFor(tenantId, spaceId);
      return { models: prof.modelGateway.models.map((m) => m.id), defaultModel: prof.modelGateway.defaultModel };
    },
    instruction: (tenantId, scope, scopeId) => instructionStore.get(tenantId, scope, scopeId),
    baseRows: async (tenantId, spaceId) => {
      const space = (await tenancy.spacesOf(tenantId)).find((x) => x.id === spaceId);
      const adapter = kernels.resolve(space?.kernelVersion ?? kernels.productionVersion(), 'personal')?.adapter;
      if (space === undefined || adapter?.profilePreparation === undefined || !adapter.capabilities.personalComposition) return undefined;
      const policy = compositionPolicyFor(adapter.capabilities, await localToolsFor(tenantId, spaceId));
      return adapter.profilePreparation.baseRows(policy).map((r) => r.id);
    },
    installs: (p, f) => installsAdmin.list(p, f),
    dataPlugins: async (p, spaceId) => (await dataPluginService.forSpace(p, spaceId)) as never,
    connectors: (p, spaceId) => plugins.listPlugins(p, spaceId),
    roleNames: tenantRoleNames,
  });
  return {
    db,
    credentials,
    columnKeys,
    runnerPool,
    deps: {
      auth: new AuthService({
        identity: new LocalIdentityProvider(new PgLoginStore(db), undefined, { suite, log }),
        sessions: webSessions,
        tenants,
        members: tenancyRepo,
        audit,
        tx,
        log,
        passwordLoginDisabled: new Set(oidcConfig.providers.filter((p) => !p.passwordLogin).map((p) => p.tenantCode)),
      }),
      oidc: new OidcLoginService({ providers, keys: oidcKeys, tenants, members: overrides.ssoMembers?.(db) ?? new PgSsoMemberStore(db), sessions: webSessions, audit, tx, log, suite }),
      loginLimiter: new RateLimiter(),
      // Two requests per SSO login, many staff behind one hospital egress address: a larger, separate bucket.
      ssoLimiter: new RateLimiter(120, 2),
      webSessions,
      tenancy,
      sessions,
      presets,
      plugins,
      market: withReviewHooks(marketDeps, () => authoring.versionChanged()),
      authoring: { service: authoring, market, ...(pluginFork === undefined ? {} : { fork: pluginFork }) },
      approvals,
      dataPlugins: dataPluginService,
      installsAdmin,
      governance,
      // Spec 056 package B: the knowledge base (tenant RLS; audit failure refuses the write).
      knowledge: new knowledge.KnowledgeService({ store: new PgKnowledgeStore(db), audit, tx }),
      // Spec 056 package C: memory items (sensitive-content checks on write, confirm and render; audit failure refuses).
      evaluation,
      feedback,
      artifacts,
      activities,
      memory: new MemoryService({ store: memoryStore, audit, tx, hmac: envelope.hmac, spaceInTenant: async (tenantId, spaceId) => (await tenancy.spacesOf(tenantId)).some((s) => s.id === spaceId) }),
      ...(pluginApps === undefined ? {} : { pluginApps }),
      kernelPermissions,
      credentials,
      instructions: new InstructionService(instructionStore, { audit, tx, hmac: envelope.hmac, spaceInTenant: async (tenantId, spaceId) => (await tenancy.spacesOf(tenantId)).some((s) => s.id === spaceId) }),
      audit,
      console: consoleService,
      tenantShell: new TenantShellService({ store: new PgTenantShellStore(db), audit, tx }),
      modelProviders,
      agentSettings,
      ...(executors === undefined ? {} : { executors }),
      runtime: {
        pool,
        reconcileTenantRoutes,
        kernels: () => ({ production: kernels.productionVersion(), versions: kernels.versions() }),
        market: {
          checkFormats,
          intake: () => intakeWorker?.tick() ?? Promise.resolve(0),
          lapse: withLapseHook(() => market.lapseDecisions(), () => authoring.versionChanged()),
          sweep: () => revocation.sweep(),
          sweepIntervalMs: (marketRt?.revokeSweepS ?? 60) * 1000,
        },
        // Spec 044: orchestration every minute (sooner after a change), source refresh, intent / result reconciliation.
        data: {
          reconcile: () => dataPluginService.reconcile(),
          pending: () => dataPluginService.pending(),
          refresh: () => dataPluginService.refreshAll(),
          unmatched: () => dataPluginService.checkUnmatched(),
          refreshMinutes: dataRt?.refreshMinutes ?? 10,
          enabled: (dataRt?.runners.length ?? 0) > 0,
        },
        ...(personalStore === undefined
          ? {}
          : {
              personal: {
                store: personalStore,
                defaults: { tenantMax: runtime.personal!.tenantMaxDefault },
                clearTurnMarkers: () => new PgTurnMarkers(db).clearAll(),
                skillCacheMs: (runtime.personal!.skillIndexCacheS ?? 30) * 1000,
                ...(runtime.personal!.skillContentMaxBytes === undefined ? {} : { skillContentMaxBytes: runtime.personal!.skillContentMaxBytes }),
                lastPreparation: async (tenantId: string, instanceId: string) => {
                  const r = await preparationStore!.latest(tenantId, instanceId);
                  return r && { at: r.startedAt, outcome: r.outcome, failureCode: r.failureCode, durationMs: r.durationMs, rebuilt: r.rebuilt, rebuildReason: r.rebuildReason, quarantineDir: r.quarantine?.dir ?? null };
                },
                // Spec 040 AC7: a pending composition that drops a sticky-executable archive rebuilds the instance's homes.
                pendingRebuild: async (tenantId: string, instanceId: string) => {
                  const pending = pool.pendingAcquire(instanceId);
                  if (pending === undefined) return false;
                  const prev = await preparationStore!.latestOk(tenantId, instanceId);
                  return needsRebuild(prev, { plugins: (pending.plugins ?? []).map((r) => ({ sha256: r.sha256 })), kernelVersion: pending.kernelVersion }) !== undefined;
                },
                // Spec 040 AC2: members of the space whose effective set (any purpose) holds an executable archive now.
                executablePluginMembers: async (tenantId: string, spaceId: string) => {
                  if (fixtures === undefined) return 0;
                  const members = (await db.withTenant(tenantId, (t) => t.query<{ member_id: string }>('select member_id from space_members where space_id = $1', [spaceId]))).rows.map((r) => r.member_id);
                  const local = await localToolsFor(tenantId, spaceId);
                  let n = 0;
                  for (const m of members) {
                    let any = false;
                    for (const purpose of ['clinical', 'qc_audit', 'research'] as const) any ||= (await pluginSet.resolve(tenantId, m, spaceId, purpose)).some((r) => r.executableStatic || (local && r.hasSkills));
                    if (any) n++;
                  }
                  return n;
                },
                maintain: async () => {
                  // Spec 043 L8: authoring reconciliation (every 10 minutes inside; corrections only, failures alerted).
                  await authoring.reconcile().catch((error: unknown) => log({ level: 'alert', event: 'authoring.reconcile-failed', error: String(error).slice(0, 200) }));
                  // Design "审计": the idle-stop audit first; a failure keeps the instance running (and alerts).
                  await pool.stopIdlePersonal(async (tenantId, instanceId, event) => audit.record({ type: event, tenantId, actor: 'system', target: instanceId, after: { instanceId, class: 'personal', by: 'system' } }));
                  // REQ-SES-009: an instance whose last session row was deleted loses its data and its row.
                  for (const tenantId of await allTenantIds(db)) {
                    for (const o of await personalStore.withoutSessions(tenantId)) {
                      try {
                        await pool.removePersonalData(tenantId, o.id, o.hostId);
                        // Spec 043 AC12: an authoring instance's drafts and trial rows go with its data (authoring.closed).
                        if (o.instanceClass === 'authoring') await authoring.onRetentionExpired(tenantId, o.id);
                        await personalStore.remove(tenantId, o.id);
                      } catch (error) {
                        log({ level: 'warn', event: 'instance.retention-cleanup-failed', tenantId, instanceId: o.id, error: String(error).slice(0, 200) });
                      }
                    }
                  }
                },
              },
            }),
      },
      internalVerifier: serviceTokenSignerFromPem(suite, DATA_PLANE_KID, undefined, runtime.dataPlanePublicKeyPem),
      reveal: new DataPlaneRevealClient(runtime.dataPlaneInternalUrl, signer, suite.hash),
      access: { grants, breakGlass, todo, spaceConfig: async (tenantId, spaceId) => (await spaceConfigs.read(tenantId, spaceId))?.raw },
      crypto: {
        state: async () => {
          const p = await readPlatformSuite(db);
          if (p === undefined) throw new DomainError('unavailable', '密码套件记录缺失');
          return p;
        },
        algorithms: suite.algorithms,
        provider: suite.passwordScheme === 'pbkdf2-sm3' ? 'soft' : 'transit',
        softKek: suite.passwordScheme === 'pbkdf2-sm3' && process.env.GULING_ALLOW_SOFT_SM_KEK === '1',
      },
      archive: {
        console: new ArchiveConsoleService({ store: new PgArchiveStatusStore(db), keys: auditKeys, maxLagDays: runtime.audit?.maxLagDays ?? 3, auditAlgs: verifiersFor(suite).auditAlgs }),
        // Spec 018 AC8: 10 exports per member per hour.
        forensic: new ForensicService({ reader: new PgForensicReader(db), keys: auditKeys, seal: (plain, password) => sealPackage(plain, password, suite), audit, tx, limiter: new RateLimiter(10, 10 / 3600), suite }),
      },
    },
  };
}
