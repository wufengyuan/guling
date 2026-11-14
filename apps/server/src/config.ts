// Startup configuration and its guards (fail closed: a refused configuration stops the server).
import { DEFAULT_APPROVAL_TIMEOUTS, type ApprovalKind } from '@guling/core';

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
const MIN_TIMEOUT = 60;
const MAX_TIMEOUT = 7 * 24 * 3600;

/** Pure: environment (plus already-read secrets) in, configuration or the reason for refusing out. */
export function validateConfig(env: Record<string, string | undefined>, secrets: { runtimeHostSecret?: string; serverSigningKey?: string; dataPlanePublicKey?: string; modelTokenKey?: string } = {}): ConfigResult {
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
    },
  };
}
