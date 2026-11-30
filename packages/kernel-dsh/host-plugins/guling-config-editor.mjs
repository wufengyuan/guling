// Guling's `configEditor` service for DSH plugins in personal and authoring sandboxes (spec 051 revision 2026-11-29).
//
// A DSH plugin saves its settings page through the Host `configEditor` service (`@deepseek-ai/dsh-config-editor`:
// `entries()`, `configuration()`, `edit(entry, change)`), which writes the profile's own patch file. In Guling the profile
// is read-only and rebuilt before every start, and Guling code never reads or writes DSH_HOME files (CLAUDE.md), so the
// personal / authoring layers disable DSH's `config-editor` row and load this provider instead. `edit` validates the next
// config, applies it to the running entry through the loader's own `Entry.update` (the same reconcile DSH's editor ends
// with; nothing is written to any file) and records it; Guling's server reads the record through the app tunnel
// (`GET /__guling/plugin-config`), stores it per member and plugin, and writes it into its own last patch layer at the
// next start. Kernel rows (`@deepseek-ai/*`), Guling's own rows and file-URL rows are refused, as DSH's editor would fail
// on the read-only profile.
//
// Model endpoints: a plugin row whose config has a `…baseURL` key talks to an OpenAI-compatible endpoint. Inside the sandbox
// the only model endpoint is Guling's gateway relay, so every such key is set to the gateway URL and its partner `…apiKey`
// to a `!!js` reference to the instance's gateway credential variable (the value never appears in any config, file or
// record). A key typed into the page is refused with a clear message; other secret-like values are refused too (Guling
// does not store them). Plain ESM with Node built-ins only (loaded by absolute file URL from the sandbox root).

export const name = 'guling-config-editor';
export const inject = ['webServer', 'loader'];

/** Exact loopback route through which Guling's server reads the saved settings (never reachable from a plugin frame). */
export const CONFIG_PATH = '/__guling/plugin-config';
/** Upper bound of one row's saved config (JSON text); a launch patch file is at most 64 KiB in total. */
export const MAX_CONFIG_BYTES = 16 * 1024;
export const KEY_REFUSED = '古灵内由模型网关提供模型，无需填写密钥';
export const SECRET_REFUSED = '古灵不保存口令类设置（如映射库口令），请留空';
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const ENDPOINT_KEY = /^(.*?)(base_url|baseurl)$/i;
// Credential rules (any depth, key names case-insensitive; the server applies the same rule before storing).
const API_KEY = /api[-_]?key$/i;
const SECRET_KEY = /(?:passphrase|password|passwd|secret|credential|authorization|bearer|private[-_]?key|access[-_]?key)$/i;
const TOKEN_KEY = /token$/i;
const SECRET_VALUE = /^\s*(?:(?:sk|ak|pk|rk)-[A-Za-z0-9_-]{16,}|Bearer\s+\S{8,})/i;
const FORBIDDEN_KEYS = new Set(['__jsExpr', '__proto__', 'constructor', 'prototype']);

/** The partner credential key of an endpoint key (`baseURL` → `apiKey`, `verifyBaseURL` → `verifyApiKey`, `base_url` → `api_key`). */
export function partnerKey(endpointKey) {
  const m = ENDPOINT_KEY.exec(endpointKey);
  if (m === null) return undefined;
  if (m[2].includes('_')) return `${m[1]}api_key`;
  return m[1] === '' ? 'apiKey' : `${m[1]}ApiKey`;
}

const EXPR = '__jsExpr';
const isExpr = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && typeof v[EXPR] === 'string';

/**
 * The model-endpoint keys of a top-level config: endpoint keys whose value is a string, and their partner keys. Empty for a
 * plugin without a model endpoint (its config is never touched).
 */
export function modelKeys(config) {
  const endpoints = Object.keys(config).filter((k) => ENDPOINT_KEY.test(k) && typeof config[k] === 'string');
  return { endpoints, keys: [...new Set(endpoints.map(partnerKey))] };
}

/** The config with every model endpoint pointed at the gateway and its credential set to the instance variable. */
export function withGateway(config, gateway) {
  const { endpoints, keys } = modelKeys(config);
  if (endpoints.length === 0) return config;
  const out = { ...config };
  for (const k of endpoints) out[k] = gateway.baseUrl;
  for (const k of keys) out[k] = { [EXPR]: `process.env.${gateway.keyEnv}` };
  return out;
}

/** Whether `withGateway` would change the config (used before re-applying a running entry). */
export function needsGateway(config, gateway) {
  const { endpoints, keys } = modelKeys(config);
  return endpoints.some((k) => config[k] !== gateway.baseUrl) || keys.some((k) => !(isExpr(config[k]) && config[k][EXPR] === `process.env.${gateway.keyEnv}`));
}

/** JSON data only (no functions, symbols, non-finite numbers or class instances), bounded depth, no expression or prototype key. */
function plain(value, depth = 0) {
  if (depth > 16) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 10_000 && value.every((v) => plain(v, depth + 1));
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  return Object.entries(value).every(([k, v]) => !FORBIDDEN_KEYS.has(k) && plain(v, depth + 1));
}

const empty = (v) => v === '' || v === null || v === undefined || v === false;

/** The first credential found at any depth: `key` (an API key or a key-shaped value) or `secret`; undefined when none. */
export function credentialIn(value, depth = 0) {
  if (depth > 16) return undefined;
  if (typeof value === 'string') return SECRET_VALUE.test(value) ? 'key' : undefined;
  if (value === null || typeof value !== 'object') return undefined;
  for (const [k, v] of Array.isArray(value) ? value.map((x, i) => [String(i), x]) : Object.entries(value)) {
    if (!Array.isArray(value)) {
      if (API_KEY.test(k) && !empty(v)) return 'key';
      if (SECRET_KEY.test(k) && !empty(v)) return 'secret';
      if (TOKEN_KEY.test(k) && typeof v === 'string' && v !== '') return 'secret';
    }
    const inner = credentialIn(v, depth + 1);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

/**
 * The next config of an `edit`, checked: a typed API key (or a key-shaped value) is refused (the gateway provides models),
 * other secret-like values are refused (never stored), model endpoints are pointed at the gateway. Throws an Error whose
 * message the plugin shows on its page.
 */
export function checkedConfig(next, gateway) {
  if (next === null || typeof next !== 'object' || Array.isArray(next)) throw new Error('配置必须是对象');
  const { keys } = modelKeys(next);
  // The gateway credential references Guling itself wrote are the only expressions a config may carry.
  const rest = Object.fromEntries(Object.entries(next).filter(([k, v]) => !(keys.includes(k) && (isExpr(v) || empty(v)))));
  if (!plain(rest)) throw new Error('配置只能包含普通数据，不能包含表达式');
  const found = credentialIn(rest);
  if (found === 'key') throw new Error(KEY_REFUSED);
  if (found === 'secret') throw new Error(SECRET_REFUSED);
  if (Buffer.byteLength(JSON.stringify(rest)) > MAX_CONFIG_BYTES) throw new Error('配置过大（超过 16 KiB）');
  return withGateway(next, gateway);
}

/**
 * What Guling stores: no credential key, and each model endpoint key kept with an empty value (no address is stored; a
 * patch replaces the row's whole config, so the key must stay for the layer to point it at the gateway again).
 */
export function persistable(config) {
  const { endpoints, keys } = modelKeys(config);
  return Object.fromEntries(Object.entries(config).filter(([k]) => !keys.includes(k)).map(([k, v]) => [k, endpoints.includes(k) ? '' : v]));
}

/** A plugin's own row: never a kernel package, a file-URL module (Guling's shims) or a Guling layer row. */
export function pluginRow(entry) {
  const module = entry?.options?.name;
  const id = entry?.options?.id;
  return typeof module === 'string' && typeof id === 'string' && !module.startsWith('@deepseek-ai/') && !/^[a-z][a-z0-9+.-]*:/i.test(module) && !id.startsWith('guling-') && entry.options.group !== true;
}

export class GulingConfigEditor {
  constructor(ctx, gateway) {
    this.ctx = ctx;
    this.gateway = gateway;
    /** Row id → { id, name, config } of every row saved during this run (the server reads it; idempotent). */
    this.saved = new Map();
    ctx.reflect.provide('configEditor', this);
  }

  /** DSH's editor writes the profile patch; here there is no document (nothing is written). */
  get documentPath() {
    return '';
  }

  /** Active loader entries with unique ids (groups excluded), as DSH's editor lists them. */
  entries() {
    const all = [...(this.ctx.loader?.entries?.() ?? [])].filter((e) => e?.options?.group !== true && typeof e?.options?.id === 'string');
    const counts = new Map();
    for (const e of all) counts.set(e.options.id, (counts.get(e.options.id) ?? 0) + 1);
    return all.filter((e) => counts.get(e.options.id) === 1);
  }

  /** The current config of each entry (the profile layers are not read: inherited equals the current raw config). */
  configuration() {
    return this.entries().map((entry) => ({ entry, inherited: structuredClone(entry.options.config ?? {}), override: {} }));
  }

  async edit(entry, change) {
    const run = async () => {
      if (!this.entries().includes(entry) || entry.fiber === undefined) throw new Error('Configuration entry is no longer available');
      if (!pluginRow(entry)) throw new Error('古灵中只能保存插件自己的设置');
      const current = structuredClone(entry.options.config ?? {});
      const next = checkedConfig(change(current, structuredClone(current)), this.gateway);
      if (entry.fiber.state !== 2) throw new Error('Configuration plugin is no longer active');
      if (typeof entry.fiber.resolveConfig === 'function') entry.fiber.resolveConfig(next);
      await entry.update({ config: next });
      this.saved.set(entry.options.id, { id: entry.options.id, name: entry.options.name, config: persistable(next) });
    };
    const hmr = this.ctx.get?.('hmr');
    await (hmr?.runExclusive === undefined ? run() : hmr.runExclusive(run));
  }

  /**
   * Points the model endpoints of running plugin rows at the gateway (rows started from their bundle defaults, before any
   * save). Only rows that need it are re-applied, once.
   */
  async sweep() {
    for (const entry of this.entries()) {
      if (!pluginRow(entry) || entry.fiber?.state !== 2) continue;
      const config = entry.options.config ?? {};
      if (config === null || typeof config !== 'object' || Array.isArray(config) || !needsGateway(config, this.gateway)) continue;
      try {
        await entry.update({ config: withGateway(config, this.gateway) });
      } catch {
        // A plugin that fails on its new config shows the failure in its load status; the next sweep does not retry it.
      }
    }
  }
}

export function apply(ctx, config) {
  const gateway = { baseUrl: String(config?.modelBaseUrl ?? ''), keyEnv: String(config?.modelKeyEnv ?? '') };
  if (!/^http:\/\/127\.0\.0\.1:\d{2,5}\/v1$/.test(gateway.baseUrl) || !ENV_NAME.test(gateway.keyEnv)) throw new Error('guling-config-editor: model gateway not configured');
  const editor = new GulingConfigEditor(ctx, gateway);
  // Rows that become active after this provider (and those already active) are swept; a sweep re-applies a row at most
  // once because the re-applied config no longer needs it.
  let pending;
  const schedule = () => {
    if (pending !== undefined) return;
    pending = setTimeout(() => {
      pending = undefined;
      void editor.sweep();
    }, 50);
  };
  ctx.effect(() => {
    const off = ctx.on?.('internal/status', (fiber) => {
      if (fiber?.state === 2 && fiber.entry !== undefined) schedule();
    });
    schedule();
    return () => {
      if (typeof off === 'function') off();
      if (pending !== undefined) clearTimeout(pending);
    };
  }, 'guling-config-editor: gateway sweep');
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CONFIG_PATH,
    handler: (req, res) => {
      if (req.method !== 'GET') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
        return void res.end('method not allowed');
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ rows: [...editor.saved.values()] }));
    },
  }), 'guling-config-editor: saved settings route');
}
