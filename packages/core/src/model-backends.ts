// Model backends by name (spec 022 AC1 / AC2 / AC3, REQ-MOD-001 / REQ-MOD-002): one file, MODEL_BACKENDS_FILE, read by
// the server (names and egress only) and the model gateway (everything). Any non-conforming entry refuses to start.
// Whether a backend is outside the domain is a deployment fact (spec 013 AC4): `egress` is required, never inferred.

export type BackendKind = 'openai-compatible' | 'ollama' | 'sim';
export type BackendAuth = 'none' | 'tenant' | 'platform';
export interface ModelBackend {
  kind: BackendKind;
  url: string;
  egress: boolean;
  auth: BackendAuth;
  /** Only this CA is trusted for the backend's certificate (in-domain https backends; required for the supervisor in production). */
  caFile?: string;
  /** Spec 052: the backend's models accept image input (OpenAI `image_url` parts). Absent = text only. */
  imageInput?: boolean;
}
export type ModelBackends = Map<string, ModelBackend>;

export const BACKEND_NAME = /^[a-z][a-z0-9-]{1,31}$/;
export const MAX_BACKENDS = 16;
const KINDS = new Set<string>(['openai-compatible', 'ollama', 'sim']);
const AUTHS = new Set<string>(['none', 'tenant', 'platform']);
const KEYS = new Set(['kind', 'url', 'egress', 'auth', 'caFile', 'imageInput']);

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** MODEL_BACKENDS_FILE content (parsed JSON). Throws with the backend's name and the rule broken. */
/** `deployment`: GULING_DEPLOYMENT — only `compose-dev` (the local compose stack) relaxes the plain-http and sim rules. */
export interface BackendEnv {
  production: boolean;
  allowSim: boolean;
  deployment?: string;
}

export function parseModelBackends(raw: unknown, env: BackendEnv): ModelBackends {
  const dev = env.deployment === 'compose-dev';
  // Security review M1 (spec 022): GULING_ALLOW_SIM_MODEL=1 under NODE_ENV=production only on the local compose stack.
  if (env.production && env.allowSim && !dev) throw new Error('GULING_ALLOW_SIM_MODEL=1 is refused under NODE_ENV=production (only GULING_DEPLOYMENT=compose-dev)');
  if (!isObject(raw)) throw new Error('model backends: a JSON object { "<name>": { kind, url, egress, auth } }');
  const entries = Object.entries(raw);
  if (entries.length === 0 || entries.length > MAX_BACKENDS) throw new Error(`model backends: 1 to ${MAX_BACKENDS} backends`);
  const out: ModelBackends = new Map();
  for (const [name, b] of entries) {
    if (!BACKEND_NAME.test(name)) throw new Error(`model backend ${JSON.stringify(name.slice(0, 40))}: name must match ${BACKEND_NAME.source}`);
    // Spec 054: `tp-` names are tenant-added providers (always egress); the deployment file may not declare one.
    if (name.startsWith('tp-')) throw new Error(`model backend ${name}: the tp- prefix is reserved for tenant model providers`);
    if (name.startsWith('mp-')) throw new Error(`model backend ${name}: the mp- prefix is reserved for members' own model providers`);
    if (!isObject(b)) throw new Error(`model backend ${name}: must be an object`);
    for (const k of Object.keys(b)) if (!KEYS.has(k)) throw new Error(`model backend ${name}: unknown field ${k.slice(0, 40)}`);
    const { kind, url, egress, auth, caFile, imageInput } = b;
    if (imageInput !== undefined && typeof imageInput !== 'boolean') throw new Error(`model backend ${name}: imageInput must be true or false`);
    if (typeof kind !== 'string' || !KINDS.has(kind)) throw new Error(`model backend ${name}: kind must be openai-compatible, ollama or sim`);
    if (typeof egress !== 'boolean') throw new Error(`model backend ${name}: egress (true / false) is required`);
    if (typeof auth !== 'string' || !AUTHS.has(auth)) throw new Error(`model backend ${name}: auth must be none, tenant or platform`);
    if ((kind === 'ollama' || kind === 'sim') && egress) throw new Error(`model backend ${name}: ${kind} runs in the domain — declare egress: false (use openai-compatible for remote endpoints)`);
    if (kind === 'sim' && env.production && !env.allowSim) throw new Error(`model backend ${name}: the scripted model (sim) is refused in production (GULING_ALLOW_SIM_MODEL=1 only for the local compose stack)`);
    let u: URL;
    try {
      if (typeof url !== 'string') throw new Error();
      u = new URL(url);
    } catch {
      throw new Error(`model backend ${name}: url must be an http(s) URL`);
    }
    if (!['http:', 'https:'].includes(u.protocol) || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '' || (url as string).includes('?') || (url as string).includes('#')) throw new Error(`model backend ${name}: url must be a plain http(s) URL (no user info, query or fragment)`);
    // Security review M1: plain http on an egress or keyed backend only on the local compose stack, in every NODE_ENV.
    if (!dev && (egress || auth !== 'none') && u.protocol !== 'https:') throw new Error(`model backend ${name}: https is required for an egress backend or one with a key (plain http only with GULING_DEPLOYMENT=compose-dev)`);
    if (caFile !== undefined && (typeof caFile !== 'string' || !caFile.startsWith('/'))) throw new Error(`model backend ${name}: caFile must be an absolute path`);
    out.set(name, { kind: kind as BackendKind, url: url as string, egress, auth: auth as BackendAuth, ...(caFile === undefined ? {} : { caFile }), ...(imageInput === true ? { imageInput: true } : {}) });
  }
  return out;
}

/**
 * GULING_DEV_DOMAIN_ONLY_EGRESS (prototype period, development only): `1` lets domain-only and authoring instances use an
 * egress catalog model (still through EgressGuard and review, audited `egress.domain-only-override`). Unset, empty or `0`:
 * off. `1` is refused unless GULING_DEPLOYMENT=compose-dev and GULING_DEV_BUILD=1; any other value is refused.
 */
export function parseDomainOnlyEgressOverride(env: Record<string, string | undefined>): boolean {
  const v = env.GULING_DEV_DOMAIN_ONLY_EGRESS;
  if (v === undefined || v === '' || v === '0') return false;
  if (v !== '1') throw new Error('GULING_DEV_DOMAIN_ONLY_EGRESS must be 1, 0 or unset');
  if (env.GULING_DEPLOYMENT !== 'compose-dev' || env.GULING_DEV_BUILD !== '1') throw new Error('GULING_DEV_DOMAIN_ONLY_EGRESS=1 is refused outside GULING_DEPLOYMENT=compose-dev with GULING_DEV_BUILD=1');
  return true;
}

/**
 * Spec 052: GULING_EGRESS_IMAGES — whether inline images may go to egress backends. Rules and the supervisor cannot read
 * images (nor text hidden in them), so until a reviewed mechanism exists (security review M1) `allow` exists only on the
 * compose stack (GULING_DEPLOYMENT=compose-dev, synthetic data only): there unset or `allow` allows and `deny` denies;
 * everywhere else unset or `deny` denies and `allow` refuses to start. Any other value refuses to start. Images to
 * in-domain backends are not affected.
 */
export function parseEgressImages(env: Record<string, string | undefined>): boolean {
  const v = env.GULING_EGRESS_IMAGES;
  const dev = env.GULING_DEPLOYMENT === 'compose-dev';
  if (v === undefined || v === '') return dev;
  if (v === 'deny') return false;
  if (v !== 'allow') throw new Error('GULING_EGRESS_IMAGES must be allow, deny or unset');
  if (!dev) throw new Error('GULING_EGRESS_IMAGES=allow is refused outside GULING_DEPLOYMENT=compose-dev (images cannot be inspected; synthetic data only)');
  return true;
}

/** DEFAULT_LOCAL: a configured in-domain backend (also the ADR-0045 reroute target). */
export function parseDefaultLocal(raw: unknown, backends: ModelBackends): { backend: string; model: string } {
  if (!isObject(raw) || typeof raw.backend !== 'string' || typeof raw.model !== 'string' || raw.model.length === 0 || raw.model.length > 128) throw new Error('DEFAULT_LOCAL must be { "backend", "model" }');
  const b = backends.get(raw.backend);
  if (b === undefined) throw new Error(`DEFAULT_LOCAL: backend ${raw.backend.slice(0, 40)} is not configured`);
  if (b.egress) throw new Error('DEFAULT_LOCAL: the backend must be egress: false');
  return { backend: raw.backend, model: raw.model };
}

export interface SupervisorConfig {
  backend: string;
  model: string;
  concurrency: number;
  callTimeoutMs: number;
}

/** SUPERVISOR (AC3): required; an in-domain backend; never sim in production; production https with its own CA. */
export function parseSupervisorConfig(raw: unknown, backends: ModelBackends, env: { production: boolean; deployment?: string }): SupervisorConfig {
  const dev = env.deployment === 'compose-dev';
  if (!isObject(raw)) throw new Error('SUPERVISOR is required: { "backend", "model", "concurrency"?, "callTimeoutMs"? }');
  for (const k of Object.keys(raw)) if (!['backend', 'model', 'concurrency', 'callTimeoutMs'].includes(k)) throw new Error(`SUPERVISOR: unknown field ${k.slice(0, 40)}`);
  const { backend, model, concurrency = 1, callTimeoutMs = 4000 } = raw;
  if (typeof backend !== 'string' || typeof model !== 'string' || model.length === 0 || model.length > 128) throw new Error('SUPERVISOR: backend and model are required');
  if (!Number.isInteger(concurrency) || (concurrency as number) < 1 || (concurrency as number) > 64) throw new Error('SUPERVISOR.concurrency must be an integer 1–64');
  if (!Number.isInteger(callTimeoutMs) || (callTimeoutMs as number) < 100 || (callTimeoutMs as number) > 120_000) throw new Error('SUPERVISOR.callTimeoutMs must be an integer 100–120000');
  const b = backends.get(backend);
  if (b === undefined) throw new Error(`SUPERVISOR: backend ${backend.slice(0, 40)} is not configured`);
  if (b.egress) throw new Error('SUPERVISOR: the backend must be egress: false');
  // Security review M1: the scripted supervisor only on the local compose stack, in every NODE_ENV; production needs https + caFile.
  if (!dev && b.kind === 'sim') throw new Error('SUPERVISOR: the scripted supervisor (sim) is refused outside GULING_DEPLOYMENT=compose-dev');
  if (env.production && !dev && (!b.url.startsWith('https:') || b.caFile === undefined)) throw new Error('SUPERVISOR: in production the backend must be https with caFile');
  return { backend, model, concurrency: concurrency as number, callTimeoutMs: callTimeoutMs as number };
}

/**
 * The server's view (spec 022 AC1): names and egress from MODEL_BACKENDS_FILE, validated like the gateway. Unset: undefined
 * (the spec 013 kind rule). Anything malformed throws (refuse to start).
 */
export function serverModelBackends(env: Record<string, string | undefined>, read: (path: string) => string): Map<string, { egress: boolean; auth: BackendAuth; imageInput?: boolean }> | undefined {
  const file = env.MODEL_BACKENDS_FILE;
  // Security review L6: required in production (the compose stack sets it too); development and tests may omit it.
  if (file === undefined || file === '') {
    if (env.NODE_ENV === 'production') throw new Error('MODEL_BACKENDS_FILE is required (spec 022)');
    return undefined;
  }
  if (!file.startsWith('/')) throw new Error('MODEL_BACKENDS_FILE must be an absolute path');
  const all = parseModelBackends(JSON.parse(read(file)) as unknown, { production: env.NODE_ENV === 'production', allowSim: env.GULING_ALLOW_SIM_MODEL === '1', ...(env.GULING_DEPLOYMENT === undefined ? {} : { deployment: env.GULING_DEPLOYMENT }) });
  return new Map([...all].map(([name, b]) => [name, { egress: b.egress, auth: b.auth, ...(b.imageInput === true ? { imageInput: true } : {}) }]));
}
