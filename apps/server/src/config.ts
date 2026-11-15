// Startup configuration and its guards (fail closed: a refused configuration stops the server).
import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { DEFAULT_APPROVAL_TIMEOUTS, type ApprovalKind } from '@guling/core';
import { CheckpointKeyring } from '@guling/crypto';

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
  /** HMAC key for instance-bound model gateway credentials (spec 013): 32 bytes. */
  modelTokenKey: Buffer;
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
  clientSecretFile: z.string().min(1),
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

/** Spec 016 AC8: every refusal stops the server; discovery itself is deferred to first use. */
function validateOidc(env: Record<string, string | undefined>, cookieSecure: boolean, readFile: Reader): OidcConfig | string {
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
    let clientSecret: string;
    try {
      clientSecret = readFile(p.clientSecretFile).trim();
    } catch {
      return `${where}.clientSecretFile is not readable`;
    }
    if (clientSecret === '') return `${where}.clientSecretFile is empty`;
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
  for (const name of ['OIDC_STATE_KEY_FILE', 'OIDC_SUBJECT_KEY_FILE']) {
    const file = env[name];
    let value: string;
    try {
      if (file === undefined) throw new Error('missing');
      value = readFile(file).trim();
    } catch {
      return `${name} is required when OIDC_PROVIDERS is set (a readable file)`;
    }
    if (!/^[0-9a-f]{64}$/.test(value)) return `${name} must contain 64 lowercase hex characters (32 bytes)`;
    keys.push(Buffer.from(value, 'hex'));
  }
  if (keys[0]!.equals(keys[1]!)) return 'OIDC_STATE_KEY_FILE and OIDC_SUBJECT_KEY_FILE must hold different keys';
  return { providers, stateKey: keys[0]!, subjectKey: keys[1]!, allowInsecure };
}

const MIN_TIMEOUT = 60;
const MAX_TIMEOUT = 7 * 24 * 3600;

/** Pure: environment (plus already-read secrets) in, configuration or the reason for refusing out. */
export function validateConfig(
  env: Record<string, string | undefined>,
  secrets: { runtimeHostSecret?: string; serverSigningKey?: string; dataPlanePublicKey?: string; modelTokenKey?: string; auditPublicKeys?: string } = {},
  readFile: Reader = (path) => readFileSync(path, 'utf8'),
): ConfigResult {
  const production = env.NODE_ENV === 'production';
  const cookieSecure = env.COOKIE_SECURE !== 'false';
  if (!cookieSecure && production && env.GULING_ALLOW_INSECURE_COOKIE !== '1') {
    return refuse('COOKIE_SECURE=false is refused in production (set GULING_ALLOW_INSECURE_COOKIE=1 only for local HTTP development)');
  }
  // RUNTIME_HOSTS=0.2.2-rc.1=http://runtime-dsh:7070,0.2.2-rc.2=http://runtime-dsh-next:7070
  const hosts = Object.fromEntries(list(env.RUNTIME_HOSTS).map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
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
  // Instance-bound model credentials (spec 013, ADR-0020): the same key as the model gateway's.
  if (secrets.modelTokenKey === undefined || !/^[0-9a-f]{64}$/.test(secrets.modelTokenKey)) return refuse('MODEL_TOKEN_KEY(_FILE) is required: 64 lowercase hex characters (instance-bound model credentials, spec 013)');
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
  const oidc = validateOidc(env, cookieSecure, readFile);
  if (typeof oidc === 'string') return refuse(oidc);
  // Spec 018 AC4: the audit public keys only as a file; missing, empty, non-Ed25519, duplicate kid or equal to a
  // service-token public key stops the server.
  if (env.AUDIT_PUBLIC_KEYS !== undefined) return refuse('AUDIT_PUBLIC_KEYS is only accepted as a file (AUDIT_PUBLIC_KEYS_FILE)');
  if (secrets.auditPublicKeys === undefined || secrets.auditPublicKeys.trim() === '') return refuse('AUDIT_PUBLIC_KEYS_FILE is required: one or more Ed25519 SPKI PEM public keys (spec 018)');
  try {
    const serverPublic = createPublicKey(secrets.serverSigningKey).export({ type: 'spki', format: 'pem' }).toString();
    CheckpointKeyring.fromPemBundle(secrets.auditPublicKeys, [serverPublic, secrets.dataPlanePublicKey]);
  } catch (error) {
    return refuse(`AUDIT_PUBLIC_KEYS_FILE is refused: ${(error as Error).message}`);
  }
  const lag = env.AUDIT_ARCHIVE_MAX_LAG_DAYS === undefined ? 3 : Number(env.AUDIT_ARCHIVE_MAX_LAG_DAYS);
  if (!Number.isInteger(lag) || lag < 1 || lag > 30) return refuse('AUDIT_ARCHIVE_MAX_LAG_DAYS must be an integer between 1 and 30');
  return {
    ok: true,
    config: {
      cookieSecure,
      hosts,
      hostSecret,
      modelGatewayUrl,
      modelTokenKey: Buffer.from(secrets.modelTokenKey, 'hex'),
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
    },
  };
}
