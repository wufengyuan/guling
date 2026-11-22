// Startup configuration and its guards (fail closed: a refused configuration stops the server).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { compileFormats, dataPlugins, DEFAULT_APPROVAL_TIMEOUTS, type ApprovalKind } from '@guling/core';
import { CheckpointKeyring, servicePublicPem, type CheckpointSigAlg } from '@guling/crypto';

/** One tenant's IdP (spec 016 AC8). The client secret is read from its file at startup. */
export interface OidcProviderConfig {
  tenantCode: string;
  issuer: string;
  /** Full `…/.well-known/openid-configuration` URL (back channel; defaults to the issuer's). */
  discoveryUrl: string;
  clientId: string;
  clientSecret: string;
  loginClaim: 'preferred_username' | 'email';
  redirectUri: string;
  /** False: the tenant's non-privileged members may not log in with a password (AC10). */
  passwordLogin: boolean;
}

export interface OidcConfig {
  providers: OidcProviderConfig[];
  /** Present when providers are configured: AES-256-GCM state cookie key and subject HMAC key (32 bytes each). */
  stateKey?: Buffer;
  subjectKey?: Buffer;
  /** GULING_ALLOW_INSECURE_OIDC=1: http issuers / callbacks (local stack without TLS); an explicit acknowledgement, like GULING_ALLOW_INSECURE_COOKIE. */
  allowInsecure: boolean;
}

export interface ServerConfig {
  cookieSecure: boolean;
  hosts: Record<string, string>;
  hostSecret: string;
  modelGatewayUrl: string;
  workspaceRoot: string;
  toolBusUrl: string;
  dataPlaneInternalUrl: string;
  serverSigningKeyPem: string;
  dataPlanePublicKeyPem: string;
  trustedProxies: string[];
  approvalTimeouts: Record<ApprovalKind, number>;
  oidc: OidcConfig;
  /** Audit checkpoint public keys (spec 018 AC4): SPKI PEM bundle; never equal to a service-token key. */
  auditPublicKeysPem: string;
  /** AUDIT_ARCHIVE_MAX_LAG_DAYS (1–30, default 3): "归档滞后" in the console. */
  auditMaxLagDays: number;
  /** ADR-0043 / spec 038 trial pool and spec 036 budget margin (validated at startup). */
  presets: { trialMaxInstances: number; trialIdleMinutes: number; trialSessionTtlHours: number; budgetMarginBytes: number };
  /** RUNTIME_LAUNCH_TIMEOUT_MS (5 s – 5 min, default 60 s): bound on one remote launch + connect (spec 038 design 8). */
  launchTimeoutMs: number;
  /** NONPROD_CRASH_COOLDOWN_MINUTES (1–120, default 5): a given-up trial route refuses new sessions this long. */
  nonprodCrashCooldownMinutes: number;
  /** The non-production runtime host (spec 038 design 8, ADR-0043); absent = trial sessions are 503 trial-unavailable. */
  nonprod?: NonprodHostConfig;
  /** Spec 024 AC21 / AC33: the tenant-pinned executor host (runtime-dsh-exec); absent = no executors (503). */
  executor?: ExecutorHostConfig;
  /** Connector plugins (spec 038 design 4); absent = plugin features answer 503 plugins-unavailable. */
  plugins?: PluginsConfig;
  /** Personal runtime hosts (spec 039 design 9); absent = interactive sessions answer 503 personal-unavailable. */
  personal?: PersonalHostsConfig;
  /** Spec 041: the plugin market (always configured; intake hosts optional). */
  market: MarketConfig;
  /** Spec 044: data plugin runners (absent = no runner). */
  data?: DataConfig;
}

export interface DataConfig {
  runners: dataPlugins.DataRunnerRef[];
  keys: Record<string, string>;
  supervisors: { runnerId: string; url: string; key: string }[];
  tls: { ca: string; cert: string; key: string };
  deploymentDenied: string[];
  devCarveout: boolean;
  refreshMinutes: number;
  drainMinutes: number;
}

/** Ids in DATA_RUNNERS (main reads their keys before validation); malformed input yields []. */
export function dataRunnerIds(env: Record<string, string | undefined>): string[] {
  try {
    return dataPlugins.parseDataRunners(env.DATA_RUNNERS).map((r) => r.runnerId);
  } catch {
    return [];
  }
}

/**
 * Spec 044 design 6: DATA_RUNNERS (`<runnerId>:<tenantId>@https://…`), control keys only from OpenBao
 * (`platform/server/data-runner/<id>`; one in the environment refuses to start), supervisors, the runners' mTLS files,
 * DATA_ALWAYS_DENY listed item by item, GULING_DEPLOYMENT and the development carve-out marker (security M6).
 */
export function dataConfigOf(env: Record<string, string | undefined>, secrets: ServerSecrets, readFile: Reader): DataConfig | undefined | string {
  if (Object.keys(env).some((k) => /^DATA_RUNNER.*_(CONTROL_)?KEY$/.test(k) && k !== 'DATA_RUNNER_KEY_FILE' || k.startsWith('DATA_RUNNER_CONTROL'))) return 'data runner control keys are only read from OpenBao (platform/server/data-runner/<id>)';
  const marker = env.GULING_DEV_DATA_CARVEOUT;
  if (marker !== undefined && marker !== '' && env.GULING_DEPLOYMENT !== 'compose-dev') return 'GULING_DEV_DATA_CARVEOUT is only allowed with GULING_DEPLOYMENT=compose-dev';
  if ((env.DATA_RUNNERS ?? '').trim() === '') return undefined;
  let gate: { devCarveout: boolean };
  let runners: dataPlugins.DataRunnerRef[];
  let deploymentDenied: string[];
  try {
    gate = dataPlugins.deploymentGate(env);
  } catch (error) {
    return (error as Error).message;
  }
  try {
    runners = dataPlugins.parseDataRunners(env.DATA_RUNNERS);
  } catch (error) {
    return (error as Error).message;
  }
  try {
    deploymentDenied = dataPlugins.parseDeniedList(env.DATA_ALWAYS_DENY);
  } catch {
    return 'DATA_ALWAYS_DENY must list CIDRs or addresses, comma-separated';
  }
  // Security review L4: the deployment ranges are required outside compose-dev and whenever the carve-out is set.
  if (deploymentDenied.length === 0 && (env.GULING_DEPLOYMENT !== 'compose-dev' || gate.devCarveout)) return 'DATA_ALWAYS_DENY must list the deployment service ranges (required outside compose-dev and with GULING_DEV_DATA_CARVEOUT)';
  const sups = list(env.DATA_RUNNER_SUPERVISORS).map((e) => /^([a-z0-9][a-z0-9-]{1,62})@(https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?)\/?$/.exec(e));
  const supervisors: DataConfig['supervisors'] = [];
  const keys: Record<string, string> = {};
  for (const r of runners) {
    const m = sups.find((x) => x?.[1] === r.runnerId);
    if (m === undefined || m === null) return `DATA_RUNNER_SUPERVISORS needs <runnerId>@<url> for ${r.runnerId}`;
    const key = secrets.dataRunnerKeys?.[r.runnerId] ?? '';
    if (key.length < 16) return `the control key of data runner ${r.runnerId} (OpenBao platform/server/data-runner/${r.runnerId}) is missing or shorter than 16 characters`;
    const sk = secrets.dataSupervisorKeys?.[r.runnerId] ?? '';
    if (sk.length < 16 || sk === key) return `the key of supervisor ${r.runnerId} (OpenBao platform/server/plugin-supervisor/${r.runnerId}) is missing, shorter than 16 characters or equal to the control key`;
    keys[r.runnerId] = key;
    supervisors.push({ runnerId: r.runnerId, url: m[2]!, key: sk });
  }
  if (sups.some((x) => x === null) || sups.length !== runners.length) return 'DATA_RUNNER_SUPERVISORS must name each data runner exactly once (<runnerId>@<url>)';
  const tls: Record<string, string> = {};
  for (const [k, name] of [['ca', 'DATA_RUNNER_CA_FILE'], ['cert', 'DATA_RUNNER_CERT_FILE'], ['key', 'DATA_RUNNER_KEY_FILE']] as const) {
    const f = env[name];
    if (f === undefined || f === '') return `${name} is required with DATA_RUNNERS`;
    try {
      tls[k] = readFile(f);
    } catch {
      return `${name} is not readable`;
    }
  }
  const minutes = { refreshMinutes: 10, drainMinutes: 30 };
  for (const [key, name, min, max] of [['refreshMinutes', 'DATA_SOURCE_REFRESH_MINUTES', 1, 1440], ['drainMinutes', 'DATA_SANDBOX_DRAIN_MINUTES', 1, 240]] as const) {
    const raw = env[name];
    if (raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) return `${name} must be an integer between ${min} and ${max}`;
    minutes[key] = n;
  }
  return { runners, keys, supervisors, tls: tls as DataConfig['tls'], deploymentDenied, devCarveout: gate.devCarveout, ...minutes };
}

export interface PersonalHostsConfig {
  hosts: { hostId: string; kernelVersion: string; url: string; secret: string; supervisor: { url: string; key: string }; hostClass?: 'personal' | 'personal-nonprod' }[];
  startTimeoutMs: number;
  tenantMaxDefault: number;
  diskQuotaDefaultMiB: number;
  /** PERSONAL_ALLOW_DEV_FORM=1 (dev compose only, AC15): development-form hosts may be used. */
  allowDevForm: boolean;
  /** Spec 040: PERSONAL_PREPARE_TIMEOUT_MS (30–600 s, default 120 s). */
  prepareTimeoutMs: number;
  /** APPROVAL_TIMEOUT_KERNEL_PERMISSION_S (60–3600, default 600). */
  kernelPermissionTimeoutS: number;
  /** SKILL_INDEX_CACHE_S (5–300, default 30). */
  skillIndexCacheS: number;
  /** Spec 042 AC10: SKILL_CONTENT_MAX_BYTES (1 KiB–64 KiB). */
  skillContentMaxBytes: number;
  /**
   * Spec 040 AC20: the fixture plugin set, only with PLUGIN_FIXTURES_ENABLED=1 and PERSONAL_ALLOW_DEV_FORM=1 (development
   * form); configured otherwise → refuse to start.
   */
  pluginFixtures?: { assignmentsPath: string; manifestPath: string };
  /** Spec 043: authoring limits (AUTHORING_*; ranges in the design's configuration table). */
  authoring: AuthoringLimits;
}

/** Spec 043 design "配置" defaults. */
export const AUTHORING_DEFAULTS: AuthoringLimits = { packsPerHour: 30, scanConcurrency: 2, openSubmissionsMax: 5, resetsPerHour: 6, packTimeoutMs: 120_000, packMaxFiles: 5_000, packMaxBytes: 16 * 1024 * 1024, memberMax: 1, tenantMax: 2, draftsPerInstance: 10, draftRetentionDays: 30 };

export interface AuthoringLimits {
  packsPerHour: number;
  scanConcurrency: number;
  openSubmissionsMax: number;
  resetsPerHour: number;
  packTimeoutMs: number;
  packMaxFiles: number;
  packMaxBytes: number;
  memberMax: number;
  tenantMax: number;
  /** AUTHORING_DRAFTS_PER_INSTANCE (10, 1–50): older drafts outside the trial set are deleted. */
  draftsPerInstance: number;
  /** AUTHORING_DRAFT_RETENTION_DAYS (30, 1–180): unused drafts outside the trial set are deleted. */
  draftRetentionDays: number;
}

/** Spec 041 design "配置". */
export interface MarketConfig {
  /** RUNTIME_HOSTS_INTAKE (`<host id>=<version>@<url>,…`); secrets as personal hosts (OpenBao platform/server/runtime-host-p/<id>). */
  intakeHosts: { hostId: string; kernelVersion: string; url: string; secret: string }[];
  /** IDENTIFIER_FORMATS as a list (`none` = empty); the same source as the model gateway's. */
  identifierFormats: unknown[];
  /** MARKET_PATH_HMAC_KEY(_FILE), ≥ 32 bytes (development: generated per process when absent). */
  pathHmacKey: Buffer;
  archiveMaxBytes: number;
  intakeTimeoutMs: number;
  intakeConcurrency: number;
  vulndbMaxAgeDays: number;
  revokeSweepS: number;
  revokeDeadlineS: number;
  recycleJobs: number;
}

export interface PluginRunnerEntry {
  id: string;
  class: 'trial' | 'production';
  /** Control API base URL (:7171). */
  control: string;
  /** MCP endpoint (:8080/mcp), for the data plane. */
  mcp: string;
}

export interface PluginsConfig {
  runners: PluginRunnerEntry[];
  /** runnerId → supervisor base URL and key. */
  supervisors: { runnerId: string; url: string; key: string }[];
  /** runnerId → control key (OpenBao platform/server/plugin-runner/<id>). */
  controlKeys: Record<string, string>;
  /** PLUGIN_PRODUCTION_CLASS (default disabled until T001b, design 4). */
  productionClass: 'enabled' | 'disabled';
  /** PLUGIN_TRIAL_IDLE_MINUTES (1–120, default 5). */
  trialIdleMinutes: number;
  /** Host gate (any NODE_ENV): the install check verified userns-remap and Yama ptrace_scope = 1 (PLUGIN_HOST_PRECONDITIONS). */
  production: { hostVerified: boolean };
  /** GULING_ALLOW_DEV_PLUGIN_HOST=1: the local development form (R102), alerted at every start. */
  devHost: boolean;
}

export interface ExecutorHostConfig {
  /** kernel version → executor runtime-host base URL (a subset of the production versions, disjoint addresses). */
  hosts: Record<string, string>;
  /** OpenBao `platform/server/runtime-host-exec`, different from every other host secret. */
  hostSecret: string;
  /** `runtime-dsh-exec-sup` and its key (`platform/server/plugin-supervisor/runtime-dsh-exec`). */
  supervisor: { url: string; key: string };
  /** EXECUTOR_POOL_MAX_INSTANCES (1–16, default 2) and EXECUTOR_POOL_IDLE_MINUTES (1–120, default 10). */
  maxInstances: number;
  idleMinutes: number;
}

export interface NonprodHostConfig {
  /** kernel version → nonprod runtime-host base URL (a subset of the production versions). */
  hosts: Record<string, string>;
  /** RUNTIME_HOST_SECRET_NONPROD (OpenBao `platform/server/runtime-host-np`), different from the production secret. */
  hostSecret: string;
  /** The model gateway's kernel-np listener. */
  modelGatewayUrl: string;
  /** The data plane's kernel-np MCP listener (`…/mcp`). */
  toolBusUrl: string;
  /** `runtime-dsh-np-sup` (`GET /v1/verify`) and its own key (`platform/server/plugin-supervisor/runtime-dsh-np`). */
  supervisor: { url: string; key: string };
}

export type ConfigResult = { ok: true; config: ServerConfig } | { ok: false; error: string };

const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const refuse = (error: string): ConfigResult => ({ ok: false, error });

function plainHttpUrl(value: string, baseOnly = false): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false;
  return !baseOnly || url.pathname === '/';
}
const TENANT_CODE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const WELL_KNOWN = '/.well-known/openid-configuration';

const ProviderSchema = z.strictObject({
  tenantCode: z.string().regex(TENANT_CODE),
  issuer: z.string().min(1).max(255),
  discoveryUrl: z.string().min(1).max(2048).optional(),
  clientId: z.string().min(1).max(255),
  // Spec 019: `platform:server/oidc/<tenantCode>#clientSecret` (OpenBao); the file form remains for the file backend only.
  clientSecretFile: z.string().min(1).optional(),
  clientSecretRef: z.string().min(1).max(200).optional(),
  loginClaim: z.enum(['preferred_username', 'email']),
  redirectUri: z.string().min(1).max(2048),
  passwordLogin: z.literal(false).optional(),
});

/** http(s) URL without credentials, query or fragment; plain http only when explicitly allowed. */
function oidcUrl(value: string, allowInsecure: boolean): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined;
  if (url.protocol === 'https:' || (url.protocol === 'http:' && allowInsecure)) return url;
  return undefined;
}

type Reader = (path: string) => string;

const SECRET_REF = /^platform:(server\/oidc\/([a-z0-9][a-z0-9-]{1,62}))#(clientSecret)$/;

/** The OpenBao references in OIDC_PROVIDERS (main reads them before validating); malformed input is left to validateConfig. */
export function oidcSecretRefs(env: Record<string, string | undefined>): { ref: string; path: string; field: string }[] {
  try {
    const raw = JSON.parse(env.OIDC_PROVIDERS ?? '[]') as { clientSecretRef?: unknown }[];
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((p) => {
      const m = typeof p?.clientSecretRef === 'string' ? SECRET_REF.exec(p.clientSecretRef) : null;
      return m ? [{ ref: p.clientSecretRef as string, path: m[1]!, field: m[3]! }] : [];
    });
  } catch {
    return [];
  }
}

/** Secrets the server reads from OpenBao (spec 019) or, with the file backend, from its files. */
export interface ServerSecrets {
  runtimeHostSecret?: string;
  /** `platform/server/runtime-host-np` (read only when RUNTIME_HOSTS_NONPROD is set). */
  runtimeHostSecretNonprod?: string;
  /** `platform/server/plugin-supervisor/runtime-dsh-np` (read only when RUNTIME_HOSTS_NONPROD is set). */
  nonprodSupervisorKey?: string;
  /** Spec 024: `platform/server/runtime-host-exec` and `platform/server/plugin-supervisor/runtime-dsh-exec`. */
  runtimeHostSecretExecutor?: string;
  executorSupervisorKey?: string;
  /** Spec 038: `platform/server/plugin-runner/<id>` and `platform/server/plugin-supervisor/<id>` per configured runner. */
  pluginRunnerKeys?: Record<string, string>;
  pluginSupervisorKeys?: Record<string, string>;
  serverSigningKey?: string;
  dataPlanePublicKey?: string;
  auditPublicKeys?: string;
  /** Spec 039: `platform/server/runtime-host-p/<host id>` and `platform/server/plugin-supervisor/<host id>`. */
  personalHostSecrets?: Record<string, string>;
  /** Spec 041: MARKET_PATH_HMAC_KEY from OpenBao (platform/server/market-path-hmac#key). */
  marketPathHmacKey?: string;
  personalSupervisorKeys?: Record<string, string>;
  /** OIDC state-cookie and subject HMAC keys (`platform/server/oidc-keys`), 64 hex each. */
  oidcStateKey?: string;
  oidcSubjectKey?: string;
  /** clientSecretRef → value, read by main before validation. */
  oidcClientSecrets?: Map<string, string>;
  /** Spec 044: `platform/server/data-runner/<id>` and `platform/server/plugin-supervisor/<id>` per data runner. */
  dataRunnerKeys?: Record<string, string>;
  dataSupervisorKeys?: Record<string, string>;
}

/** Spec 016 AC8: every refusal stops the server; discovery itself is deferred to first use. */
function validateOidc(env: Record<string, string | undefined>, cookieSecure: boolean, readFile: Reader, secrets: ServerSecrets): OidcConfig | string {
  const allowInsecure = env.GULING_ALLOW_INSECURE_OIDC === '1';
  // With secure cookies the deployment has TLS: the browser-facing issuer and callback stay https, and the flag only
  // relaxes the internal discovery / back-channel URL (review L2).
  const allowInsecureFront = allowInsecure && !cookieSecure;
  // Same pattern as GULING_ALLOW_INSECURE_COOKIE / GULING_ALLOW_SIM_MODEL: http is refused everywhere (production included)
  // unless this explicit acknowledgement is set; any value other than 1 is refused (a typo must not weaken anything).
  if (env.GULING_ALLOW_INSECURE_OIDC !== undefined && env.GULING_ALLOW_INSECURE_OIDC !== '1') return 'GULING_ALLOW_INSECURE_OIDC accepts only 1';
  for (const name of ['OIDC_STATE_KEY', 'OIDC_SUBJECT_KEY']) if (env[name] !== undefined) return `${name} is only accepted as a file (${name}_FILE)`;
  let raw: unknown = [];
  if (env.OIDC_PROVIDERS !== undefined && env.OIDC_PROVIDERS.trim() !== '') {
    try {
      raw = JSON.parse(env.OIDC_PROVIDERS);
    } catch {
      return 'OIDC_PROVIDERS must be a JSON array';
    }
  }
  const parsed = z.array(ProviderSchema).safeParse(raw);
  if (!parsed.success) return `OIDC_PROVIDERS is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`;
  const providers: OidcProviderConfig[] = [];
  const seen = { tenant: new Set<string>(), issuer: new Set<string>(), client: new Set<string>(), secret: new Set<string>() };
  for (const p of parsed.data) {
    const where = `OIDC_PROVIDERS[${p.tenantCode}]`;
    const issuer = oidcUrl(p.issuer, allowInsecureFront);
    if (issuer === undefined) return `${where}.issuer must be an https URL without credentials, query or fragment (http only with GULING_ALLOW_INSECURE_OIDC=1 and COOKIE_SECURE=false)`;
    const discoveryUrl = p.discoveryUrl ?? `${p.issuer.replace(/\/+$/, '')}${WELL_KNOWN}`;
    const discovery = oidcUrl(discoveryUrl, allowInsecure);
    if (discovery === undefined || !discovery.pathname.endsWith(WELL_KNOWN)) return `${where}.discoveryUrl must be the full https …${WELL_KNOWN} URL (http only with GULING_ALLOW_INSECURE_OIDC=1)`;
    const redirect = oidcUrl(p.redirectUri, allowInsecureFront);
    if (redirect === undefined || redirect.pathname !== `/api/auth/oidc/${p.tenantCode}/callback`) return `${where}.redirectUri must be <public origin>/api/auth/oidc/${p.tenantCode}/callback (https; http only with GULING_ALLOW_INSECURE_OIDC=1 and COOKIE_SECURE=false)`;
    if ((p.clientSecretFile === undefined) === (p.clientSecretRef === undefined)) return `${where}: exactly one of clientSecretRef (OpenBao) and clientSecretFile (file backend) is required`;
    let clientSecret: string;
    if (p.clientSecretRef !== undefined) {
      const m = SECRET_REF.exec(p.clientSecretRef);
      if (m === null || m[2] !== p.tenantCode) return `${where}.clientSecretRef must be platform:server/oidc/${p.tenantCode}#clientSecret`;
      const v = secrets.oidcClientSecrets?.get(p.clientSecretRef);
      if (v === undefined || v.trim() === '') return `${where}.clientSecretRef could not be read from OpenBao`;
      clientSecret = v.trim();
    } else {
      try {
        clientSecret = readFile(p.clientSecretFile!).trim();
      } catch {
        return `${where}.clientSecretFile is not readable`;
      }
      if (clientSecret === '') return `${where}.clientSecretFile is empty`;
    }
    const clientKey = `${p.issuer}\n${p.clientId}`;
    if (seen.tenant.has(p.tenantCode)) return `OIDC_PROVIDERS: tenant ${p.tenantCode} is configured twice`;
    if (seen.issuer.has(p.issuer)) return `OIDC_PROVIDERS: issuer of ${p.tenantCode} is shared with another tenant`;
    if (seen.client.has(clientKey)) return `OIDC_PROVIDERS: (issuer, clientId) of ${p.tenantCode} is shared with another tenant`;
    if (seen.secret.has(clientSecret)) return `OIDC_PROVIDERS: the client secret of ${p.tenantCode} is shared with another tenant`;
    seen.tenant.add(p.tenantCode);
    seen.issuer.add(p.issuer);
    seen.client.add(clientKey);
    seen.secret.add(clientSecret);
    providers.push({ tenantCode: p.tenantCode, issuer: p.issuer, discoveryUrl, clientId: p.clientId, clientSecret, loginClaim: p.loginClaim, redirectUri: p.redirectUri, passwordLogin: p.passwordLogin !== false });
  }
  if (providers.length === 0) return { providers, allowInsecure };
  const keys: Buffer[] = [];
  const fromStore = { OIDC_STATE_KEY_FILE: secrets.oidcStateKey, OIDC_SUBJECT_KEY_FILE: secrets.oidcSubjectKey };
  for (const name of ['OIDC_STATE_KEY_FILE', 'OIDC_SUBJECT_KEY_FILE'] as const) {
    const file = env[name];
    let value: string;
    try {
      if (fromStore[name] !== undefined) value = fromStore[name]!.trim();
      else if (file === undefined) throw new Error('missing');
      else value = readFile(file).trim();
    } catch {
      return `${name} is required when OIDC_PROVIDERS is set (OpenBao platform/server/oidc-keys, or a readable file with the file backend)`;
    }
    if (!/^[0-9a-f]{64}$/.test(value)) return `${name} must contain 64 lowercase hex characters (32 bytes)`;
    keys.push(Buffer.from(value, 'hex'));
  }
  if (keys[0]!.equals(keys[1]!)) return 'OIDC_STATE_KEY_FILE and OIDC_SUBJECT_KEY_FILE must hold different keys';
  return { providers, stateKey: keys[0]!, subjectKey: keys[1]!, allowInsecure };
}

/** RUNTIME_HOSTS syntax: `<version>=<url>,…`. */
const hostsOf = (v: string | undefined) => Object.fromEntries(list(v).map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));

const originOf = (value: string) => {
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
};

/**
 * Spec 038 design 8 startup checks (R94: a configuration error must not mix the classes): nonprod hosts are plain URLs
 * whose addresses are disjoint from the production hosts, their versions a subset of the production versions, the host
 * secret differs from the production one, the gateway and tool-bus addresses are the kernel-np listeners (different
 * from the production ones), and the host's supervisor is configured with a key of its own.
 */
function validateNonprod(env: Record<string, string | undefined>, hosts: Record<string, string>, hostSecret: string, production: { modelGatewayUrl: string; toolBusUrl: string }, secrets: ServerSecrets): NonprodHostConfig | undefined | string {
  const names = ['RUNTIME_HOST_SECRET_NONPROD', 'MODEL_GATEWAY_URL_NONPROD', 'TOOL_BUS_URL_NONPROD', 'RUNTIME_HOST_SUPERVISOR_NONPROD'];
  if (env.RUNTIME_HOST_SECRET_NONPROD !== undefined) return 'RUNTIME_HOST_SECRET_NONPROD is read from OpenBao (platform/server/runtime-host-np), not from the environment';
  if (env.RUNTIME_HOSTS_NONPROD === undefined || env.RUNTIME_HOSTS_NONPROD.trim() === '') {
    const stray = names.slice(1).find((n) => env[n] !== undefined);
    return stray === undefined ? undefined : `${stray} is set but RUNTIME_HOSTS_NONPROD is not`;
  }
  const np = hostsOf(env.RUNTIME_HOSTS_NONPROD);
  const productionOrigins = new Set(Object.values(hosts).map(originOf));
  for (const [version, url] of Object.entries(np)) {
    if (version === '' || !plainHttpUrl(url, true)) return `RUNTIME_HOSTS_NONPROD: ${version || '(empty version)'} needs a plain http(s) base URL`;
    if (!(version in hosts)) return `RUNTIME_HOSTS_NONPROD: version ${version} is not in RUNTIME_HOSTS (the nonprod versions must be a subset)`;
    if (productionOrigins.has(originOf(url))) return `RUNTIME_HOSTS_NONPROD: ${url} is also a production runtime host (the addresses must be disjoint)`;
  }
  // One nonprod host: its single supervisor (runtime-dsh-np-sup) observes exactly that container (R92).
  if (new Set(Object.values(np).map(originOf)).size !== 1) return 'RUNTIME_HOSTS_NONPROD must name exactly one runtime host (runtime-dsh-np-sup observes one container)';
  const npSecret = secrets.runtimeHostSecretNonprod ?? '';
  if (npSecret.length < 16) return 'RUNTIME_HOSTS_NONPROD is set but the nonprod host secret (OpenBao platform/server/runtime-host-np) is missing or shorter than 16 characters';
  if (npSecret === hostSecret) return 'the nonprod runtime host secret must differ from RUNTIME_HOST_SECRET';
  const modelGatewayUrl = env.MODEL_GATEWAY_URL_NONPROD;
  if (modelGatewayUrl === undefined || !plainHttpUrl(modelGatewayUrl)) return 'MODEL_GATEWAY_URL_NONPROD is required with RUNTIME_HOSTS_NONPROD: the gateway\'s kernel-np listener, a plain http(s) URL';
  if (originOf(modelGatewayUrl) === originOf(production.modelGatewayUrl)) return 'MODEL_GATEWAY_URL_NONPROD must be a different listener than MODEL_GATEWAY_URL';
  const toolBusUrl = env.TOOL_BUS_URL_NONPROD;
  if (toolBusUrl === undefined || !plainHttpUrl(toolBusUrl) || new URL(toolBusUrl).pathname !== '/mcp') return 'TOOL_BUS_URL_NONPROD is required with RUNTIME_HOSTS_NONPROD: http(s)://<host>[:port]/mcp (the data plane\'s kernel-np listener)';
  if (originOf(toolBusUrl) === originOf(production.toolBusUrl)) return 'TOOL_BUS_URL_NONPROD must be a different listener than TOOL_BUS_URL';
  const supervisorUrl = env.RUNTIME_HOST_SUPERVISOR_NONPROD;
  if (supervisorUrl === undefined || !plainHttpUrl(supervisorUrl, true)) return 'RUNTIME_HOST_SUPERVISOR_NONPROD is required with RUNTIME_HOSTS_NONPROD: the base URL of runtime-dsh-np-sup';
  const supervisorKey = secrets.nonprodSupervisorKey ?? '';
  if (supervisorKey.length < 16) return 'the supervisor key of runtime-dsh-np (OpenBao platform/server/plugin-supervisor/runtime-dsh-np) is missing or shorter than 16 characters';
  if (supervisorKey === hostSecret || supervisorKey === npSecret) return 'the supervisor key of runtime-dsh-np must differ from both runtime host secrets';
  if ([...productionOrigins, ...Object.values(np).map(originOf)].includes(originOf(supervisorUrl))) return 'RUNTIME_HOST_SUPERVISOR_NONPROD must not be a runtime host address';
  return { hosts: np, hostSecret: npSecret, modelGatewayUrl, toolBusUrl, supervisor: { url: supervisorUrl, key: supervisorKey } };
}

/**
 * Spec 024 AC21 / AC33 (review M3): the executor host — like the nonprod host (one container, tenant-pinned, its own
 * secret and supervisor), on the kernel network (production listeners). Any executor setting without RUNTIME_HOSTS_EXECUTOR
 * is a configuration error.
 */
function validateExecutor(env: Record<string, string | undefined>, hosts: Record<string, string>, otherSecrets: string[], secrets: ServerSecrets): ExecutorHostConfig | string | undefined {
  if (env.RUNTIME_HOST_SECRET_EXECUTOR !== undefined) return 'RUNTIME_HOST_SECRET_EXECUTOR is read from OpenBao (platform/server/runtime-host-exec), not from the environment';
  const names = ['RUNTIME_HOST_SUPERVISOR_EXECUTOR', 'EXECUTOR_POOL_MAX_INSTANCES', 'EXECUTOR_POOL_IDLE_MINUTES'];
  if (env.RUNTIME_HOSTS_EXECUTOR === undefined || env.RUNTIME_HOSTS_EXECUTOR.trim() === '') {
    const stray = names.find((n) => env[n] !== undefined);
    return stray === undefined ? undefined : `${stray} is set but RUNTIME_HOSTS_EXECUTOR is not`;
  }
  const ex = hostsOf(env.RUNTIME_HOSTS_EXECUTOR);
  const productionOrigins = new Set(Object.values(hosts).map(originOf));
  for (const [version, url] of Object.entries(ex)) {
    if (version === '' || !plainHttpUrl(url, true)) return `RUNTIME_HOSTS_EXECUTOR: ${version || '(empty version)'} needs a plain http(s) base URL`;
    if (!(version in hosts)) return `RUNTIME_HOSTS_EXECUTOR: version ${version} is not in RUNTIME_HOSTS (the executor versions must be a subset)`;
    if (productionOrigins.has(originOf(url))) return `RUNTIME_HOSTS_EXECUTOR: ${url} is also a production runtime host (the addresses must be disjoint)`;
  }
  if (new Set(Object.values(ex).map(originOf)).size !== 1) return 'RUNTIME_HOSTS_EXECUTOR must name exactly one runtime host (runtime-dsh-exec-sup observes one container)';
  const exSecret = secrets.runtimeHostSecretExecutor ?? '';
  if (exSecret.length < 16) return 'RUNTIME_HOSTS_EXECUTOR is set but the executor host secret (OpenBao platform/server/runtime-host-exec) is missing or shorter than 16 characters';
  if (otherSecrets.includes(exSecret)) return 'the executor runtime host secret must differ from every other runtime host secret';
  const supervisorUrl = env.RUNTIME_HOST_SUPERVISOR_EXECUTOR;
  if (supervisorUrl === undefined || !plainHttpUrl(supervisorUrl, true)) return 'RUNTIME_HOST_SUPERVISOR_EXECUTOR is required with RUNTIME_HOSTS_EXECUTOR: the base URL of runtime-dsh-exec-sup';
  if ([...productionOrigins, ...Object.values(ex).map(originOf)].includes(originOf(supervisorUrl))) return 'RUNTIME_HOST_SUPERVISOR_EXECUTOR must not be a runtime host address';
  const supervisorKey = secrets.executorSupervisorKey ?? '';
  if (supervisorKey.length < 16) return 'the supervisor key of runtime-dsh-exec (OpenBao platform/server/plugin-supervisor/runtime-dsh-exec) is missing or shorter than 16 characters';
  if (supervisorKey === exSecret || otherSecrets.includes(supervisorKey)) return 'the supervisor key of runtime-dsh-exec must differ from the runtime host secrets';
  const limits = { maxInstances: 2, idleMinutes: 10 };
  for (const [key, name, min, max] of [['maxInstances', 'EXECUTOR_POOL_MAX_INSTANCES', 1, 16], ['idleMinutes', 'EXECUTOR_POOL_IDLE_MINUTES', 1, 120]] as const) {
    const raw = env[name];
    if (raw === undefined) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) return `${name} must be an integer between ${min} and ${max}`;
    limits[key] = n;
  }
  return { hosts: ex, hostSecret: exSecret, supervisor: { url: supervisorUrl, key: supervisorKey }, ...limits };
}

const RUNNER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Ids in PLUGIN_RUNNERS (main reads their keys before validation); malformed input yields [] and fails validation. */
export function pluginRunnerIds(env: Record<string, string | undefined>): string[] {
  try {
    const entries = JSON.parse(env.PLUGIN_RUNNERS ?? '[]') as { id?: unknown }[];
    return Array.isArray(entries) ? entries.map((r) => String(r.id)).filter((id) => RUNNER_ID.test(id)) : [];
  } catch {
    return [];
  }
}

/**
 * Spec 038 design 4 startup checks: ids unique, every address distinct, every runner has a supervisor, each key at
 * least 16 characters and all keys pairwise different; the supervisor gid is never 65534 (the sandbox gid, review L5).
 */
function validatePlugins(env: Record<string, string | undefined>, secrets: ServerSecrets): PluginsConfig | undefined | string {
  if (env.PLUGINS_ENABLED !== '1') {
    return env.PLUGIN_RUNNERS !== undefined && env.PLUGIN_RUNNERS.trim() !== '' ? 'PLUGIN_RUNNERS is set but PLUGINS_ENABLED is not 1' : undefined;
  }
  let runners: PluginRunnerEntry[];
  let sups: { runnerId: string; url: string }[];
  try {
    runners = JSON.parse(env.PLUGIN_RUNNERS ?? '') as PluginRunnerEntry[];
    sups = JSON.parse(env.PLUGIN_SUPERVISORS ?? '') as { runnerId: string; url: string }[];
  } catch {
    return 'PLUGIN_RUNNERS and PLUGIN_SUPERVISORS must be JSON arrays';
  }
  if (!Array.isArray(runners) || runners.length === 0 || !Array.isArray(sups)) return 'PLUGIN_RUNNERS must be a non-empty JSON array';
  const ids = new Set<string>();
  const addresses = new Set<string>();
  const address = (u: string) => {
    if (addresses.has(u)) return false;
    addresses.add(u);
    return true;
  };
  for (const r of runners) {
    if (typeof r.id !== 'string' || !RUNNER_ID.test(r.id) || ids.has(r.id)) return `PLUGIN_RUNNERS: invalid or duplicate id ${String(r.id)}`;
    ids.add(r.id);
    if (r.class !== 'trial' && r.class !== 'production') return `PLUGIN_RUNNERS: ${r.id} class must be trial or production`;
    if (typeof r.control !== 'string' || !plainHttpUrl(r.control, true)) return `PLUGIN_RUNNERS: ${r.id} control must be a plain http(s) base URL`;
    if (typeof r.mcp !== 'string' || !plainHttpUrl(r.mcp) || new URL(r.mcp).pathname !== '/mcp') return `PLUGIN_RUNNERS: ${r.id} mcp must be http(s)://<host>[:port]/mcp`;
    if (!address(r.control) || !address(r.mcp)) return `PLUGIN_RUNNERS: ${r.id} reuses an address`;
  }
  const supervisors: { runnerId: string; url: string; key: string }[] = [];
  for (const id of ids) {
    const matching = sups.filter((x) => x?.runnerId === id);
    if (matching.length !== 1) return `PLUGIN_SUPERVISORS: runner ${id} needs exactly one supervisor`;
    const url = String(matching[0]!.url);
    if (!plainHttpUrl(url, true) || !address(url)) return `PLUGIN_SUPERVISORS: ${id} needs its own plain http(s) base URL`;
    supervisors.push({ runnerId: id, url, key: secrets.pluginSupervisorKeys?.[id] ?? '' });
  }
  if (sups.length !== ids.size) return 'PLUGIN_SUPERVISORS names a runner that is not in PLUGIN_RUNNERS';
  const controlKeys: Record<string, string> = {};
  const seen = new Set<string>();
  for (const id of ids) {
    const control = secrets.pluginRunnerKeys?.[id] ?? '';
    const sup = supervisors.find((x) => x.runnerId === id)!.key;
    if (control.length < 16) return `the control key of plugin runner ${id} (OpenBao platform/server/plugin-runner/${id}) is missing or shorter than 16 characters`;
    if (sup.length < 16) return `the key of supervisor ${id} (OpenBao platform/server/plugin-supervisor/${id}) is missing or shorter than 16 characters`;
    for (const k of [control, sup]) {
      if (seen.has(k)) return 'plugin runner and supervisor keys must all be different';
      seen.add(k);
    }
    controlKeys[id] = control;
  }
  const productionClass = env.PLUGIN_PRODUCTION_CLASS ?? 'disabled';
  if (productionClass !== 'enabled' && productionClass !== 'disabled') return 'PLUGIN_PRODUCTION_CLASS must be enabled or disabled';
  const gid = env.PLUGIN_SUPERVISOR_GID;
  if (gid === undefined || !/^\d+$/.test(gid) || Number(gid) === 65534 || Number(gid) === 0) return 'PLUGIN_SUPERVISOR_GID must be the supervisors\' gid (not 0, not 65534: the sandbox gid)';
  const idle = Number(env.PLUGIN_TRIAL_IDLE_MINUTES ?? '5');
  if (!Number.isInteger(idle) || idle < 1 || idle > 120) return 'PLUGIN_TRIAL_IDLE_MINUTES must be an integer between 1 and 120';
  // Production form (AC14): the install check verified userns-remap and Yama ptrace_scope = 1 (PLUGIN_HOST_PRECONDITIONS=
  // verified); otherwise every plugin runner is unused, trial included. The local compose (Docker Desktop: no Yama, no
  // userns-remap, R102) runs with NODE_ENV=production too: GULING_ALLOW_DEV_PLUGIN_HOST=1 accepts that development form,
  // only with the production class disabled (synthetic data only; alerted at every start, like insecure OIDC).
  const devHost = env.GULING_ALLOW_DEV_PLUGIN_HOST === '1';
  if (devHost && productionClass === 'enabled') return 'GULING_ALLOW_DEV_PLUGIN_HOST=1 is refused with PLUGIN_PRODUCTION_CLASS=enabled';
  // Security review M1 (independent): the host gate applies whatever NODE_ENV says (an unset NODE_ENV must not skip it).
  const production = { hostVerified: env.PLUGIN_HOST_PRECONDITIONS === 'verified' || devHost };
  return { runners, supervisors, controlKeys, productionClass, trialIdleMinutes: idle, devHost, production };
}

/** `RUNTIME_HOSTS_PERSONAL` syntax: `<host id>=<version>@<url>,…`. */
export function personalHostsOf(v: string | undefined): { hostId: string; kernelVersion: string; url: string }[] {
  return list(v).map((entry) => {
    const eq = entry.indexOf('=');
    const at = entry.indexOf('@', eq);
    return { hostId: entry.slice(0, eq), kernelVersion: entry.slice(eq + 1, at), url: entry.slice(at + 1) };
  });
}

const HOST_ID = /^[a-z0-9][a-z0-9-]{2,62}$/;

/**
 * Spec 039 design 9 startup checks: every personal host has its own secret (no two equal, none equal to the production
 * or nonprod secret), its own supervisor, an address disjoint from the other runtime hosts, a kernel version of the
 * support matrix, and the host ids equal the manifest generated by tools/stack (N3).
 */
function validatePersonal(env: Record<string, string | undefined>, hosts: Record<string, string>, otherSecrets: string[], secrets: ServerSecrets, readFile: Reader): PersonalHostsConfig | undefined | string {
  if (env.PERSONAL_ALLOW_DEV_FORM !== undefined && env.PERSONAL_ALLOW_DEV_FORM !== '1') return 'PERSONAL_ALLOW_DEV_FORM accepts only 1';
  for (const k of Object.keys(env)) if (k.startsWith('RUNTIME_HOST_SECRET_PERSONAL_')) return `${k} is read from OpenBao (platform/server/runtime-host-p/<host id>), not from the environment`;
  // Spec 043 AC2: the non-production personal hosts (authoring instances only) share the rules; their class rides along.
  for (const k of Object.keys(env)) if (k.startsWith('RUNTIME_HOST_SECRET_AUTHORING_')) return `${k} is read from OpenBao (platform/server/runtime-host-pn/<host id>), not from the environment`;
  const entries = [...personalHostsOf(env.RUNTIME_HOSTS_PERSONAL).map((e) => ({ ...e, hostClass: 'personal' as const })), ...personalHostsOf(env.RUNTIME_HOSTS_AUTHORING).map((e) => ({ ...e, hostClass: 'personal-nonprod' as const }))];
  if (personalHostsOf(env.RUNTIME_HOSTS_PERSONAL).length === 0) return env.RUNTIME_HOST_SUPERVISOR_PERSONAL === undefined && env.RUNTIME_HOSTS_AUTHORING === undefined ? undefined : 'RUNTIME_HOST_SUPERVISOR_PERSONAL or RUNTIME_HOSTS_AUTHORING is set but RUNTIME_HOSTS_PERSONAL is not';
  const sups = Object.fromEntries([...list(env.RUNTIME_HOST_SUPERVISOR_PERSONAL), ...list(env.RUNTIME_HOST_SUPERVISOR_AUTHORING)].map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]));
  const others = new Set([...Object.values(hosts), ...Object.values(hostsOf(env.RUNTIME_HOSTS_NONPROD))].map(originOf));
  const seenIds = new Set<string>();
  const seenOrigins = new Set<string | undefined>();
  const seenSecrets = new Set<string>(otherSecrets.filter((s) => s !== ''));
  const out: PersonalHostsConfig['hosts'] = [];
  for (const e of entries) {
    if (!HOST_ID.test(e.hostId) || seenIds.has(e.hostId)) return `RUNTIME_HOSTS_PERSONAL: invalid or duplicate host id ${e.hostId}`;
    if (e.kernelVersion === '' || !plainHttpUrl(e.url, true)) return `RUNTIME_HOSTS_PERSONAL: ${e.hostId} needs <version>@<plain http(s) base URL>`;
    if (others.has(originOf(e.url)) || seenOrigins.has(originOf(e.url))) return `RUNTIME_HOSTS_PERSONAL: ${e.url} is also another runtime host (the addresses must be disjoint)`;
    const secret = secrets.personalHostSecrets?.[e.hostId] ?? '';
    if (secret.length < 16) return `personal host ${e.hostId}: its secret (OpenBao platform/server/runtime-host-p/${e.hostId}) is missing or shorter than 16 characters`;
    if (seenSecrets.has(secret)) return `personal host ${e.hostId}: every runtime host needs a secret of its own (a duplicate was configured)`;
    const supUrl = sups[e.hostId];
    const supKey = secrets.personalSupervisorKeys?.[e.hostId] ?? '';
    if (supUrl === undefined || !plainHttpUrl(supUrl, true) || supKey.length < 16) return `RUNTIME_HOST_SUPERVISOR_PERSONAL: ${e.hostId} needs its supervisor URL and key`;
    seenIds.add(e.hostId);
    seenOrigins.add(originOf(e.url));
    seenSecrets.add(secret);
    out.push({ ...e, secret, supervisor: { url: supUrl, key: supKey } });
  }
  if (Object.keys(sups).some((id) => !seenIds.has(id))) return 'RUNTIME_HOST_SUPERVISOR_PERSONAL names a host that is not in RUNTIME_HOSTS_PERSONAL';
  const manifestPath = env.PERSONAL_HOSTS_MANIFEST;
  if (manifestPath === undefined) return 'PERSONAL_HOSTS_MANIFEST is required with RUNTIME_HOSTS_PERSONAL';
  try {
    const manifest = JSON.parse(readFile(manifestPath)) as { v?: number; hosts?: { id?: string; placement?: boolean; class?: string }[] };
    // Hosts marked `placement: false` (the red-team host) are never placed on by the server.
    const ids = (manifest.hosts ?? []).filter((h) => h.placement !== false).map((h) => String(h.id)).toSorted();
    if (manifest.v !== 1 || ids.join(',') !== [...seenIds].toSorted().join(',')) return 'RUNTIME_HOSTS_PERSONAL does not match the personal host manifest';
    // Spec 043: each host's class in the manifest equals the variable it is configured in.
    for (const e of out) if (((manifest.hosts ?? []).find((h) => h.id === e.hostId)?.class ?? 'personal') !== e.hostClass) return `${e.hostId}: its class differs from the personal host manifest`;
  } catch {
    return 'PERSONAL_HOSTS_MANIFEST is unreadable';
  }
  const ranged = { startTimeoutMs: 30_000, tenantMaxDefault: 8, diskQuotaDefaultMiB: 2048, prepareTimeoutMs: 120_000, kernelPermissionTimeoutS: 600, skillIndexCacheS: 30, skillContentMaxBytes: 65536 };
  for (const [key, name, min, max] of [
    ['startTimeoutMs', 'PERSONAL_START_TIMEOUT_MS', 5_000, 120_000],
    ['tenantMaxDefault', 'PERSONAL_TENANT_MAX_DEFAULT', 1, 1000],
    ['diskQuotaDefaultMiB', 'PERSONAL_DISK_QUOTA_MIB_DEFAULT', 256, 65536],
    ['prepareTimeoutMs', 'PERSONAL_PREPARE_TIMEOUT_MS', 30_000, 600_000],
    ['kernelPermissionTimeoutS', 'APPROVAL_TIMEOUT_KERNEL_PERMISSION_S', 60, 3600],
    ['skillIndexCacheS', 'SKILL_INDEX_CACHE_S', 5, 300],
    // Spec 042: only lower than the 64 KiB default (security review info: a larger value refuses to start).
    ['skillContentMaxBytes', 'SKILL_CONTENT_MAX_BYTES', 1024, 65536],
  ] as const) {
    const raw = env[name];
    if (raw === undefined) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) return `${name} must be an integer between ${min} and ${max}`;
    ranged[key] = n;
  }
  const fixtures = pluginFixturesOf(env);
  if (typeof fixtures === 'string') return fixtures;
  // Design "配置" ranges; the root-package limits are spec 043 AC7's (≤ 5 000 files, ≤ 16 MiB; the launcher refuses more).
  const authoring: AuthoringLimits = { ...AUTHORING_DEFAULTS };
  for (const [key, name, min, max] of [
    ['packsPerHour', 'AUTHORING_PACKS_PER_HOUR', 1, 200],
    ['scanConcurrency', 'AUTHORING_SCAN_CONCURRENCY', 1, 4],
    ['openSubmissionsMax', 'AUTHORING_OPEN_SUBMISSIONS_MAX', 1, 20],
    ['resetsPerHour', 'AUTHORING_RESETS_PER_HOUR', 1, 30],
    ['packTimeoutMs', 'AUTHORING_PACK_TIMEOUT_MS', 30_000, 300_000],
    ['packMaxFiles', 'AUTHORING_PACK_MAX_FILES', 100, 5_000],
    ['packMaxBytes', 'AUTHORING_PACK_MAX_BYTES', 1024 * 1024, 16 * 1024 * 1024],
    ['memberMax', 'AUTHORING_MEMBER_MAX', 1, 3],
    ['tenantMax', 'AUTHORING_INSTANCES_MAX_DEFAULT', 0, 50],
    ['draftsPerInstance', 'AUTHORING_DRAFTS_PER_INSTANCE', 1, 50],
    ['draftRetentionDays', 'AUTHORING_DRAFT_RETENTION_DAYS', 1, 180],
  ] as const) {
    const raw = env[name];
    if (raw === undefined) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) return `${name} must be an integer between ${min} and ${max}`;
    authoring[key] = n;
  }
  return { hosts: out, ...ranged, authoring, allowDevForm: env.PERSONAL_ALLOW_DEV_FORM === '1', ...(fixtures === undefined ? {} : { pluginFixtures: fixtures }) };
}

/** Spec 040 AC20: fixtures are development / test only; any partial or production configuration refuses to start. */
export function pluginFixturesOf(env: Record<string, string | undefined>): { assignmentsPath: string; manifestPath: string } | undefined | string {
  const configured = env.PLUGIN_FIXTURE_ASSIGNMENTS_FILE !== undefined || env.PLUGIN_FIXTURES_ENABLED !== undefined;
  if (!configured) return undefined;
  if (env.PLUGIN_FIXTURES_ENABLED !== '1') return 'PLUGIN_FIXTURES_ENABLED accepts only 1';
  // Implementation deviation (design revision record): the compose server runs with NODE_ENV=production; the development
  // form flag is the gate (production-form hosts additionally refuse a non-empty set, AC20). Any other NODE_ENV than
  // production / development / test is refused.
  if (env.NODE_ENV !== undefined && !['production', 'development', 'test'].includes(env.NODE_ENV)) return 'NODE_ENV must be production, development or test';
  if (env.PERSONAL_ALLOW_DEV_FORM !== '1') return 'the fixture plugin set needs PERSONAL_ALLOW_DEV_FORM=1 (development form only)';
  // Security review M2: a production build never carries fixtures. Under NODE_ENV=production a separate development-build
  // marker is required (set only by the development compose file; never in a production deployment).
  if (env.NODE_ENV === 'production' && env.GULING_DEV_BUILD !== '1') return 'the fixture plugin set needs GULING_DEV_BUILD=1 under NODE_ENV=production (development build only)';
  if (env.PLUGIN_FIXTURE_ASSIGNMENTS_FILE === undefined || env.PLUGIN_FIXTURE_MANIFEST === undefined) return 'PLUGIN_FIXTURE_ASSIGNMENTS_FILE and PLUGIN_FIXTURE_MANIFEST are required with PLUGIN_FIXTURES_ENABLED=1';
  return { assignmentsPath: env.PLUGIN_FIXTURE_ASSIGNMENTS_FILE, manifestPath: env.PLUGIN_FIXTURE_MANIFEST };
}

/**
 * Spec 041 configuration. Production (NODE_ENV=production without GULING_DEV_BUILD) refuses a missing IDENTIFIER_FORMATS
 * (AC25: `none` is the explicit empty set) and a missing MARKET_PATH_HMAC_KEY.
 */
export function marketConfigOf(env: Record<string, string | undefined>, secrets: ServerSecrets, readFile: Reader, random: () => Buffer = () => randomBytes(32)): MarketConfig | string {
  const production = env.NODE_ENV === 'production' && env.GULING_DEV_BUILD === undefined;
  let identifierFormats: unknown[] = [];
  const rawFormats = env.IDENTIFIER_FORMATS;
  if (rawFormats === undefined) {
    if (production) return 'IDENTIFIER_FORMATS is required in production (the same value as the model gateway; `none` for no registered formats)';
  } else if (rawFormats.trim() !== 'none') {
    try {
      identifierFormats = JSON.parse(rawFormats) as unknown[];
      compileFormats(identifierFormats);
    } catch {
      return 'IDENTIFIER_FORMATS must be `none` or a JSON list of registered identifier formats';
    }
  }
  let key: Buffer | undefined;
  if (env.MARKET_PATH_HMAC_KEY !== undefined) return 'MARKET_PATH_HMAC_KEY is only accepted as a file (MARKET_PATH_HMAC_KEY_FILE)';
  if (secrets.marketPathHmacKey !== undefined && secrets.marketPathHmacKey !== '') {
    key = Buffer.from(secrets.marketPathHmacKey, 'utf8');
    if (key.length < 32) return 'MARKET_PATH_HMAC_KEY (OpenBao platform/server/market-path-hmac) must hold at least 32 bytes';
  } else if (env.MARKET_PATH_HMAC_KEY_FILE !== undefined) {
    try {
      key = Buffer.from(readFile(env.MARKET_PATH_HMAC_KEY_FILE).trim(), 'utf8');
    } catch {
      return 'MARKET_PATH_HMAC_KEY_FILE is unreadable';
    }
    if (key.length < 32) return 'MARKET_PATH_HMAC_KEY_FILE must hold at least 32 bytes';
  } else if (production) return 'MARKET_PATH_HMAC_KEY is required in production (OpenBao platform/server/market-path-hmac or MARKET_PATH_HMAC_KEY_FILE)';
  const n: Record<string, number> = { archiveMaxBytes: 67_108_864, intakeTimeoutMs: 600_000, intakeConcurrency: 2, vulndbMaxAgeDays: 30, revokeSweepS: 60, revokeDeadlineS: 300, recycleJobs: 50 };
  for (const [k, name, min, max] of [
    ['archiveMaxBytes', 'MARKET_ARCHIVE_MAX_BYTES', 1024, 67_108_864],
    ['intakeTimeoutMs', 'MARKET_INTAKE_TIMEOUT_MS', 60_000, 1_800_000],
    ['intakeConcurrency', 'MARKET_INTAKE_CONCURRENCY', 1, 8],
    ['vulndbMaxAgeDays', 'MARKET_VULNDB_MAX_AGE_DAYS', 1, 90],
    ['revokeSweepS', 'MARKET_REVOKE_SWEEP_S', 5, 60],
    ['revokeDeadlineS', 'MARKET_REVOKE_DEADLINE_S', 10, 300],
    ['recycleJobs', 'INTAKE_HOST_RECYCLE_JOBS', 1, 500],
  ] as const) {
    const raw = env[name];
    if (raw === undefined) continue;
    const v = Number(raw);
    if (!Number.isInteger(v) || v < min || v > max) return `${name} must be an integer between ${min} and ${max}`;
    n[k] = v;
  }
  const intakeHosts = [];
  for (const h of personalHostsOf(env.RUNTIME_HOSTS_INTAKE)) {
    if (!HOST_ID.test(h.hostId) || !plainHttpUrl(h.url, true)) return `RUNTIME_HOSTS_INTAKE: invalid entry ${h.hostId}`;
    const secret = secrets.personalHostSecrets?.[h.hostId] ?? '';
    if (secret.length < 16) return `intake host ${h.hostId}: its secret (OpenBao platform/server/runtime-host-p/${h.hostId}) is missing or shorter than 16 characters`;
    intakeHosts.push({ ...h, url: h.url.replace(/\/+$/, ''), secret });
  }
  return { intakeHosts, identifierFormats, pathHmacKey: key ?? random(), ...(n as Omit<MarketConfig, 'intakeHosts' | 'identifierFormats' | 'pathHmacKey'>) };
}

const MIN_TIMEOUT = 60;
const MAX_TIMEOUT = 7 * 24 * 3600;

/** Pure: environment (plus already-read secrets) in, configuration or the reason for refusing out. */
export function validateConfig(
  env: Record<string, string | undefined>,
  secrets: ServerSecrets = {},
  readFile: Reader = (path) => readFileSync(path, 'utf8'),
  /** Checkpoint key algorithms the suite allows (`verifiersFor(suite).checkpointSigAlgs`; default intl {Ed25519}). */
  auditSigAlgs: ReadonlySet<CheckpointSigAlg> = new Set<CheckpointSigAlg>(['Ed25519']),
): ConfigResult {
  const production = env.NODE_ENV === 'production';
  const cookieSecure = env.COOKIE_SECURE !== 'false';
  if (!cookieSecure && production && env.GULING_ALLOW_INSECURE_COOKIE !== '1') {
    return refuse('COOKIE_SECURE=false is refused in production (set GULING_ALLOW_INSECURE_COOKIE=1 only for local HTTP development)');
  }
  // RUNTIME_HOSTS=0.2.2-rc.1=http://runtime-dsh:7070,0.2.2-rc.2=http://runtime-dsh-next:7070
  const hosts = hostsOf(env.RUNTIME_HOSTS);
  const hostSecret = secrets.runtimeHostSecret ?? '';
  if (Object.keys(hosts).length > 0 && hostSecret.length < 16) return refuse('RUNTIME_HOSTS is set but RUNTIME_HOST_SECRET(_FILE) is missing or shorter than 16 characters');
  const modelGatewayUrl = env.MODEL_GATEWAY_URL ?? 'http://sim-model:18900/v1';
  if (!plainHttpUrl(modelGatewayUrl)) return refuse('MODEL_GATEWAY_URL must be a plain http(s) URL');
  // The server-hosted tool service of spec 004 is gone (spec 010): a leftover setting is a configuration error.
  if (env.HITL_URL !== undefined) return refuse('HITL_URL is no longer supported: the guling tool mount is served by the data plane (set TOOL_BUS_URL)');
  // The session credential travels to TOOL_BUS_URL in every tool call: a plain http(s) URL whose path is /mcp.
  const toolBusUrl = env.TOOL_BUS_URL;
  if (toolBusUrl === undefined || !plainHttpUrl(toolBusUrl) || new URL(toolBusUrl).pathname !== '/mcp') return refuse('TOOL_BUS_URL is required: http(s)://<host>[:port]/mcp without credentials, query or fragment');
  const dataPlaneInternalUrl = env.DATA_PLANE_INTERNAL_URL;
  if (dataPlaneInternalUrl === undefined || !plainHttpUrl(dataPlaneInternalUrl, true)) return refuse('DATA_PLANE_INTERNAL_URL is required: a plain http(s) base URL');
  if (secrets.serverSigningKey === undefined || secrets.dataPlanePublicKey === undefined) return refuse('SERVER_SIGNING_KEY(_FILE) and DATA_PLANE_PUBLIC_KEY(_FILE) are required (internal service tokens, spec 010)');
  // Spec 019 AC6: instance credentials are Transit-signed (glm3_); the HMAC key is retired.
  if (env.MODEL_TOKEN_KEY !== undefined || env.MODEL_TOKEN_KEY_FILE !== undefined) return refuse('MODEL_TOKEN_KEY is retired: instance model credentials are signed by OpenBao Transit (spec 019)');
  if (production) {
    // Production refuses pointing the kernels straight at the scripted model (fail closed, constitution 4).
    if (new URL(modelGatewayUrl).hostname === 'sim-model' && env.GULING_ALLOW_SIM_MODEL !== '1') {
      return refuse('MODEL_GATEWAY_URL points at sim-model, which is refused in production (set GULING_ALLOW_SIM_MODEL=1 only for the local compose stack)');
    }
  }
  const approvalTimeouts = { ...DEFAULT_APPROVAL_TIMEOUTS };
  for (const [kind, name] of [
    ['question', 'APPROVAL_TIMEOUT_QUESTION'],
    ['write', 'APPROVAL_TIMEOUT_WRITE'],
  ] as const) {
    const raw = env[name];
    if (raw === undefined) continue;
    const seconds = Number(raw);
    if (!Number.isInteger(seconds) || seconds < MIN_TIMEOUT || seconds > MAX_TIMEOUT) return refuse(`${name} must be an integer between ${MIN_TIMEOUT} and ${MAX_TIMEOUT} seconds`);
    approvalTimeouts[kind] = seconds;
  }
  const oidc = validateOidc(env, cookieSecure, readFile, secrets);
  if (typeof oidc === 'string') return refuse(oidc);
  // Spec 018 AC4: the audit public keys only as a file; missing, empty, non-Ed25519, duplicate kid or equal to a
  // service-token public key stops the server.
  if (env.AUDIT_PUBLIC_KEYS !== undefined) return refuse('AUDIT_PUBLIC_KEYS is only accepted as a file (AUDIT_PUBLIC_KEYS_FILE)');
  if (secrets.auditPublicKeys === undefined || secrets.auditPublicKeys.trim() === '') return refuse('audit public keys are required: Transit guling-audit-checkpoint + legacy bundle (spec 018 / 019)');
  try {
    const serverPublic = servicePublicPem(secrets.serverSigningKey);
    CheckpointKeyring.fromPemBundle(secrets.auditPublicKeys, [serverPublic, secrets.dataPlanePublicKey], undefined, auditSigAlgs);
  } catch (error) {
    return refuse(`audit public keys are refused: ${(error as Error).message}`);
  }
  const lag = env.AUDIT_ARCHIVE_MAX_LAG_DAYS === undefined ? 3 : Number(env.AUDIT_ARCHIVE_MAX_LAG_DAYS);
  if (!Number.isInteger(lag) || lag < 1 || lag > 30) return refuse('AUDIT_ARCHIVE_MAX_LAG_DAYS must be an integer between 1 and 30');
  const nonprod = validateNonprod(env, hosts, hostSecret, { modelGatewayUrl, toolBusUrl }, secrets);
  if (typeof nonprod === 'string') return refuse(nonprod);
  const executor = validateExecutor(env, hosts, [hostSecret, nonprod?.hostSecret ?? '', secrets.nonprodSupervisorKey ?? ''].filter((x) => x !== ''), secrets);
  if (typeof executor === 'string') return refuse(executor);
  // ADR-0043 trial pool and the spec 036 instruction budget margin (1,024–16,384). Trial instances run only on the
  // non-production runtime host (spec 038 design 6 and 8): with RUNTIME_HOSTS_NONPROD, TRIAL_MAX_INSTANCES defaults to
  // 2; without it the default stays 0 and, whatever the value, trial sessions are 503 trial-unavailable (the pool never
  // falls back to a production host — fail closed, spec 036 security review M2).
  const presets = { trialMaxInstances: nonprod === undefined ? 0 : 2, trialIdleMinutes: 5, trialSessionTtlHours: 24, budgetMarginBytes: 4096 };
  for (const [key, name, min, max] of [
    ['trialMaxInstances', 'TRIAL_MAX_INSTANCES', 0, 16],
    ['trialIdleMinutes', 'TRIAL_IDLE_MINUTES', 1, 120],
    ['trialSessionTtlHours', 'TRIAL_SESSION_TTL_HOURS', 1, 168],
    ['budgetMarginBytes', 'PRESET_BUDGET_MARGIN_BYTES', 1024, 16384],
  ] as const) {
    const raw = env[name];
    if (raw === undefined) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) return refuse(`${name} must be an integer between ${min} and ${max}`);
    presets[key] = n;
  }
  const plugins = validatePlugins(env, secrets);
  if (typeof plugins === 'string') return refuse(plugins);
  const personal = validatePersonal(env, hosts, [hostSecret, nonprod?.hostSecret ?? ''], secrets, readFile);
  if (typeof personal === 'string') return refuse(personal);
  const market = marketConfigOf(env, secrets, readFile);
  if (typeof market === 'string') return refuse(market);
  const data = dataConfigOf(env, secrets, readFile);
  if (typeof data === 'string') return refuse(data);
  const timing = { launchTimeoutMs: 60_000, nonprodCrashCooldownMinutes: 5 };
  for (const [key, name, min, max] of [
    ['launchTimeoutMs', 'RUNTIME_LAUNCH_TIMEOUT_MS', 5_000, 300_000],
    ['nonprodCrashCooldownMinutes', 'NONPROD_CRASH_COOLDOWN_MINUTES', 1, 120],
  ] as const) {
    const raw = env[name];
    if (raw === undefined) continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) return refuse(`${name} must be an integer between ${min} and ${max}`);
    timing[key] = n;
  }
  return {
    ok: true,
    config: {
      cookieSecure,
      hosts,
      hostSecret,
      modelGatewayUrl,
      workspaceRoot: env.WORKSPACE_ROOT ?? '/data/ws',
      toolBusUrl,
      dataPlaneInternalUrl,
      serverSigningKeyPem: secrets.serverSigningKey,
      dataPlanePublicKeyPem: secrets.dataPlanePublicKey,
      trustedProxies: list(env.TRUSTED_PROXIES),
      approvalTimeouts,
      oidc,
      auditPublicKeysPem: secrets.auditPublicKeys,
      auditMaxLagDays: lag,
      presets,
      ...timing,
      ...(nonprod === undefined ? {} : { nonprod }),
      ...(executor === undefined ? {} : { executor }),
      ...(plugins === undefined ? {} : { plugins }),
      ...(personal === undefined ? {} : { personal }),
      ...(data === undefined ? {} : { data }),
      market,
    },
  };
}
