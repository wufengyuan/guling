// Startup configuration and its guards (fail closed: a refused configuration stops the server).
import { DEFAULT_APPROVAL_TIMEOUTS, type ApprovalKind } from '@guling/core';

export interface ServerConfig {
  cookieSecure: boolean;
  hosts: Record<string, string>;
  hostSecret: string;
  modelGatewayUrl: string;
  modelIds: string[];
  workspaceRoot: string;
  toolBusUrl?: string;
  hitlUrl?: string;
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
export function validateConfig(env: Record<string, string | undefined>, secrets: { runtimeHostSecret?: string } = {}): ConfigResult {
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
  // The session credential travels to HITL_URL in every tool call: only a plain internal http(s) base URL.
  if (env.HITL_URL !== undefined && !plainHttpUrl(env.HITL_URL, true)) return refuse('HITL_URL must be a plain http(s) base URL without credentials, path, query or fragment');
  if (production) {
    // Until the model gateway (step 3.4) and the tool bus with its PEP (step 3.1) exist, production refuses the
    // stand-ins: the scripted model, and any tool server reachable without the PEP (fail closed, constitution 4).
    if (new URL(modelGatewayUrl).hostname === 'sim-model' && env.GULING_ALLOW_SIM_MODEL !== '1') {
      return refuse('MODEL_GATEWAY_URL points at sim-model, which is refused in production (set GULING_ALLOW_SIM_MODEL=1 only for the local compose stack)');
    }
    if (env.TOOL_BUS_URL) return refuse('TOOL_BUS_URL is refused in production until the tool bus with its PEP is in place (step 3.1)');
  }
  // Both provide the `guling` mount: never pick one silently (spec 004 AC8).
  if (env.TOOL_BUS_URL && env.HITL_URL) return refuse('TOOL_BUS_URL and HITL_URL both provide the guling tool mount; configure only one');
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
      modelIds: list(env.MODEL_IDS ?? 'sim-orchestrator,sim-executor'),
      workspaceRoot: env.WORKSPACE_ROOT ?? '/data/ws',
      ...(env.TOOL_BUS_URL ? { toolBusUrl: env.TOOL_BUS_URL } : {}),
      ...(env.HITL_URL ? { hitlUrl: env.HITL_URL } : {}),
      trustedProxies: list(env.TRUSTED_PROXIES),
      approvalTimeouts,
    },
  };
}
