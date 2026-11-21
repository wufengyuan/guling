// Data declaration `guling-data.json` (spec 044 design 2.1, AC1): strict parsing, launch definition and environment rules,
// intake problems and the per-kernel-version intake decision against the MCP definitions the reference preparation
// recorded. Pure functions: no I/O, never evaluates anything. Problems carry key paths and rule names only (no values).
import type { McpServerDef } from '@guling/kernel-port';
import { DATA_LEVELS, toolMetaProblem, type DataLevel } from '../tool-policy.ts';

export type Purpose = 'clinical' | 'qc_audit' | 'research';
export const DATA_PURPOSES: readonly Purpose[] = ['clinical', 'qc_audit', 'research'];
export type ResultFormat = 'structured' | 'json-text' | 'text';
export type ScopeSupport = 'none' | 'claims';

export interface DataToolDecl {
  name: string;
  kind: 'read' | 'write';
  level: DataLevel;
  purposes: Purpose[];
  fieldLevels?: Record<string, DataLevel>;
  identifiers?: Record<string, string>;
  handleParams?: Record<string, string>;
  scopeSupport: ScopeSupport;
  ownerField?: string;
  resultFormat: ResultFormat;
}

export interface DataSourceDecl {
  name: string;
  protocol: 'postgresql' | 'https' | 'tls';
  host: string;
  port: number;
}

export interface DataServerDecl {
  row: string;
  serverName: string;
  transport: 'stdio' | 'http';
  /** Spec 046: present exactly when `transport` is `http` — the MCP endpoint on the data sandbox's own loopback. */
  http?: HttpEndpoint;
  launch: { runtime: 'node'; entry: string; args: string[]; cwd: string };
  env: Record<string, string>;
  sources: DataSourceDecl[];
  credentials: { source: string; env: string }[];
  tools: DataToolDecl[];
}

/** Spec 046 (spec decision 3): a port and a path only — no URL, scheme, host or header; the host is always the sandbox loopback. */
export interface HttpEndpoint {
  port: number;
  path: string;
}

export interface DataDeclaration {
  format: 1;
  servers: DataServerDecl[];
}

/** `data-transport-unsupported` is kept for history (spec 044 refusals); spec 046 no longer produces it. */
export type DeclarationRefusal = { code: 'data-declaration-invalid' | 'data-transport-unsupported'; problems: string[] };

export const DECLARATION_MAX_BYTES = 64 * 1024;
export const MAX_SERVERS = 4;
export const MAX_TOOLS = 64;
export const MAX_SOURCES = 8;
const ROW_ID = /^[A-Za-z0-9][A-Za-z0-9._@/:-]{0,127}$/;
export const SERVER_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
export const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const SOURCE_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const PATH_FIELD = /^(?:\[\]|[A-Za-z0-9_-]+(?:\[\])*)(?:\.[A-Za-z0-9_-]+(?:\[\])*)*$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ARGS = 32;
const MAX_ARG_BYTES = 256;
const MAX_ENV = 64;
const MAX_ENV_VALUE = 512;
const MAX_PATH_DEPTH = 16;
/** Control (C0 / C1), bidirectional controls and zero-width characters: never in a launch path. */
// eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
/** Spec 046 AC1: the endpoint's port range and path shape (one or more unreserved segments; no `.`/`..`, `%`, `?`, `#`, `\`, `:`, `@`, space or non-ASCII). */
export const HTTP_PORT_MIN = 1024;
export const HTTP_PORT_MAX = 65535;
export const HTTP_PATH_MAX_BYTES = 128;
const HTTP_PATH = /^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;

/**
 * Spec 046 AC1 / AC2: the problem of an HTTP endpoint (`{ port, path }` only), or undefined. The runner re-checks its sandbox
 * specs with this same function. The path regex already excludes every encoded, reserved and non-ASCII character, so there
 * is no decode-then-judge step.
 */
export function httpEndpointProblem(e: unknown): 'not-an-object' | 'unknown-key' | 'missing' | 'bad-port' | 'bad-path' | undefined {
  if (!isObj(e)) return 'not-an-object';
  if (Object.keys(e).some((k) => k !== 'port' && k !== 'path')) return 'unknown-key';
  if (!Object.hasOwn(e, 'port') || !Object.hasOwn(e, 'path')) return 'missing';
  if (!Number.isInteger(e.port) || (e.port as number) < HTTP_PORT_MIN || (e.port as number) > HTTP_PORT_MAX) return 'bad-port';
  if (!httpPathOk(e.path)) return 'bad-path';
  return undefined;
}

function httpPathOk(p: unknown): boolean {
  return typeof p === 'string' && Buffer.byteLength(p) <= HTTP_PATH_MAX_BYTES && HTTP_PATH.test(p) && !p.split('/').some((seg) => seg === '.' || seg === '..');
}

/** Spec 046 (security L9): the one URL an HTTP data row may carry — the declared endpoint on the sandbox loopback. */
export const httpEndpointUrl = (e: HttpEndpoint): string => `http://127.0.0.1:${e.port}${e.path}`;

const PLACEHOLDER = /\$\{source:([a-z][a-z0-9_-]{0,31}):(host|port)\}/g;

/** Variables a declaration may never set (design 2.1), besides the server's own credential variables. */
const PROTECTED_EXACT = new Set(['PATH', 'HOME', 'USER', 'SHELL', 'PWD', 'TMPDIR', 'TZ', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'SSL_CERT_FILE', 'SSL_CERT_DIR']);
const PROTECTED_PREFIX = ['NODE_', 'NPM_', 'PNPM_', 'LD_', 'DYLD_', 'GULING_'];
const PROXY = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY']);

export function isProtectedEnv(name: string, credentialEnvs: readonly string[] = []): boolean {
  const upper = name.toUpperCase();
  return PROTECTED_EXACT.has(name) || PROXY.has(upper) || PROTECTED_PREFIX.some((p) => upper.startsWith(p)) || credentialEnvs.includes(name);
}

/**
 * A path inside the root package (pure string operation): relative, no `..`, no empty segment, no unsafe characters,
 * depth ≤ 16. `.` segments are dropped; the root itself is `''`. undefined = rejected.
 */
export function normalizeInPackage(p: string): string | undefined {
  if (typeof p !== 'string' || p.length === 0 || p.length > 512 || p.startsWith('/') || p.includes('\\') || UNSAFE_CHARS.test(p)) return undefined;
  const parts: string[] = [];
  const segments = p.split('/');
  for (const [i, s] of segments.entries()) {
    if (s === '' ) {
      // Only a single trailing slash is tolerated ("dir/").
      if (i === segments.length - 1 && i > 0) continue;
      return undefined;
    }
    if (s === '.') continue;
    if (s === '..') return undefined;
    parts.push(s);
  }
  return parts.length > MAX_PATH_DEPTH ? undefined : parts.join('/');
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Every key of every object (recursively) is free of prototype keys. */
function prototypeKeys(v: unknown, path: string, out: string[], depth = 0): void {
  if (depth > 12) {
    out.push(`${path}:too-deep`);
    return;
  }
  if (Array.isArray(v)) v.forEach((x, i) => prototypeKeys(x, `${path}[${i}]`, out, depth + 1));
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) {
    if (FORBIDDEN_KEYS.has(k)) out.push(`${path}:prototype-key`);
    else prototypeKeys(x, `${path}.${k}`, out, depth + 1);
  }
}

class Collector {
  readonly problems: string[] = [];
  add(path: string, rule: string): void {
    if (this.problems.length < 50) this.problems.push(`${path}:${rule}`);
  }
  keys(v: Record<string, unknown>, path: string, allowed: readonly string[], required: readonly string[]): void {
    for (const k of Object.keys(v)) if (!allowed.includes(k)) this.add(`${path}.${k}`, 'unknown-key');
    for (const k of required) if (!Object.hasOwn(v, k)) this.add(`${path}.${k}`, 'missing');
  }
}

function parseTool(c: Collector, raw: unknown, path: string): DataToolDecl | undefined {
  if (!isObj(raw)) return void c.add(path, 'not-an-object');
  c.keys(raw, path, ['name', 'kind', 'level', 'purposes', 'fieldLevels', 'identifiers', 'handleParams', 'scopeSupport', 'ownerField', 'resultFormat'], ['name', 'kind', 'level', 'purposes', 'scopeSupport', 'resultFormat']);
  if (typeof raw.name !== 'string' || !TOOL_NAME.test(raw.name)) c.add(`${path}.name`, 'bad-name');
  const meta = toolMetaProblem({ kind: raw.kind, level: raw.level, fieldLevels: raw.fieldLevels, identifiers: raw.identifiers, handleParams: raw.handleParams });
  if (meta !== undefined) c.add(path, `tool-meta`);
  if (raw.fieldLevels !== undefined && isObj(raw.fieldLevels) && Object.keys(raw.fieldLevels).length > 64) c.add(`${path}.fieldLevels`, 'too-many');
  if (!Array.isArray(raw.purposes) || raw.purposes.length === 0 || raw.purposes.length > 3 || raw.purposes.some((p) => !(DATA_PURPOSES as readonly unknown[]).includes(p)) || new Set(raw.purposes).size !== raw.purposes.length) c.add(`${path}.purposes`, 'bad-purposes');
  if (raw.scopeSupport !== 'none' && raw.scopeSupport !== 'claims') c.add(`${path}.scopeSupport`, 'bad-value');
  if (raw.ownerField !== undefined && (typeof raw.ownerField !== 'string' || !PATH_FIELD.test(raw.ownerField) || raw.ownerField.length > 128)) c.add(`${path}.ownerField`, 'bad-path');
  if (raw.resultFormat !== 'structured' && raw.resultFormat !== 'json-text' && raw.resultFormat !== 'text') c.add(`${path}.resultFormat`, 'bad-value');
  // Security H1: text results only for ≤ L1 tools without identifiers, field levels or handle parameters.
  if (raw.resultFormat === 'text') {
    const rank = (DATA_LEVELS as readonly unknown[]).indexOf(raw.level);
    const declares = (m: unknown) => isObj(m) && Object.keys(m).length > 0;
    if (rank > 1 || declares(raw.identifiers) || declares(raw.fieldLevels) || declares(raw.handleParams)) c.add(`${path}.resultFormat`, 'text-not-allowed');
  }
  return raw as unknown as DataToolDecl;
}

function parseServer(c: Collector, raw: unknown, path: string, rootFiles: ReadonlySet<string>): DataServerDecl | undefined {
  if (!isObj(raw)) return void c.add(path, 'not-an-object');
  // Spec 046: `http` is a key only of an HTTP server (unknown for stdio), and then required.
  const base = ['row', 'serverName', 'transport', 'launch', 'env', 'sources', 'credentials', 'tools'];
  const keys = raw.transport === 'http' ? [...base, 'http'] : base;
  c.keys(raw, path, keys, keys);
  if (raw.transport === 'http' && Object.hasOwn(raw, 'http')) {
    const e = raw.http;
    if (!isObj(e)) c.add(`${path}.http`, 'not-an-object');
    else {
      c.keys(e, `${path}.http`, ['port', 'path'], ['port', 'path']);
      if (Object.hasOwn(e, 'port') && (!Number.isInteger(e.port) || (e.port as number) < HTTP_PORT_MIN || (e.port as number) > HTTP_PORT_MAX)) c.add(`${path}.http.port`, 'bad-port');
      if (Object.hasOwn(e, 'path') && !httpPathOk(e.path)) c.add(`${path}.http.path`, 'bad-path');
    }
  }
  if (typeof raw.row !== 'string' || !ROW_ID.test(raw.row)) c.add(`${path}.row`, 'bad-row');
  if (typeof raw.serverName !== 'string' || !SERVER_NAME.test(raw.serverName) || raw.serverName.startsWith('guling')) c.add(`${path}.serverName`, 'bad-or-reserved');
  // launch
  const launch = raw.launch;
  if (!isObj(launch)) c.add(`${path}.launch`, 'not-an-object');
  else {
    c.keys(launch, `${path}.launch`, ['runtime', 'entry', 'args', 'cwd'], ['runtime', 'entry', 'args', 'cwd']);
    if (launch.runtime !== 'node') c.add(`${path}.launch.runtime`, 'runtime-not-node');
    const entry = typeof launch.entry === 'string' ? normalizeInPackage(launch.entry) : undefined;
    if (entry === undefined || entry === '') c.add(`${path}.launch.entry`, 'bad-path');
    else if (!rootFiles.has(entry)) c.add(`${path}.launch.entry`, 'not-a-root-file');
    else if (!/\.(?:js|mjs|cjs)$/.test(entry)) c.add(`${path}.launch.entry`, 'not-a-js-module');
    if (typeof launch.cwd !== 'string' || normalizeInPackage(launch.cwd) === undefined) c.add(`${path}.launch.cwd`, 'bad-path');
    if (!Array.isArray(launch.args) || launch.args.length > MAX_ARGS) c.add(`${path}.launch.args`, 'bad-args');
    else
      launch.args.forEach((a, i) => {
        if (typeof a !== 'string' || Buffer.byteLength(a) > MAX_ARG_BYTES || a.includes('\0') || UNSAFE_CHARS.test(a)) c.add(`${path}.launch.args[${i}]`, 'bad-arg');
        else if ((a.includes('/') || a.startsWith('.')) && normalizeInPackage(a) === undefined) c.add(`${path}.launch.args[${i}]`, 'bad-path');
      });
  }
  // sources
  const sourceNames = new Set<string>();
  if (!Array.isArray(raw.sources) || raw.sources.length > MAX_SOURCES) c.add(`${path}.sources`, 'bad-sources');
  else
    raw.sources.forEach((s, i) => {
      const p = `${path}.sources[${i}]`;
      if (!isObj(s)) return c.add(p, 'not-an-object');
      c.keys(s, p, ['name', 'protocol', 'host', 'port'], ['name', 'protocol', 'host', 'port']);
      if (typeof s.name !== 'string' || !SOURCE_NAME.test(s.name)) c.add(`${p}.name`, 'bad-name');
      else if (sourceNames.has(s.name)) c.add(`${p}.name`, 'duplicate');
      else sourceNames.add(s.name);
      if (s.protocol !== 'postgresql' && s.protocol !== 'https' && s.protocol !== 'tls') c.add(`${p}.protocol`, 'bad-value');
      if (typeof s.host !== 'string' || s.host.length > 253 || !HOST.test(s.host)) c.add(`${p}.host`, 'bad-host');
      if (!Number.isInteger(s.port) || (s.port as number) < 1 || (s.port as number) > 65535) c.add(`${p}.port`, 'bad-port');
    });
  // credentials
  const credEnvs: string[] = [];
  if (!Array.isArray(raw.credentials) || raw.credentials.length > MAX_SOURCES) c.add(`${path}.credentials`, 'bad-credentials');
  else
    raw.credentials.forEach((x, i) => {
      const p = `${path}.credentials[${i}]`;
      if (!isObj(x)) return c.add(p, 'not-an-object');
      c.keys(x, p, ['source', 'env'], ['source', 'env']);
      if (typeof x.source !== 'string' || !sourceNames.has(x.source)) c.add(`${p}.source`, 'unknown-source');
      if (typeof x.env !== 'string' || !ENV_NAME.test(x.env) || isProtectedEnv(x.env)) c.add(`${p}.env`, 'bad-or-protected');
      else if (credEnvs.includes(x.env)) c.add(`${p}.env`, 'duplicate');
      else credEnvs.push(x.env);
    });
  // env: literals with placeholders of this server's own sources only
  if (!isObj(raw.env) || Object.keys(raw.env).length > MAX_ENV) c.add(`${path}.env`, 'bad-env');
  else
    for (const [k, v] of Object.entries(raw.env)) {
      const p = `${path}.env.${ENV_NAME.test(k) ? k : '?'}`;
      if (!ENV_NAME.test(k)) c.add(p, 'bad-name');
      else if (isProtectedEnv(k, credEnvs)) c.add(p, 'protected');
      if (typeof v !== 'string' || Buffer.byteLength(v) > MAX_ENV_VALUE || v.includes('\0')) {
        c.add(p, 'bad-value');
        continue;
      }
      for (const m of v.matchAll(PLACEHOLDER)) if (!sourceNames.has(m[1]!)) c.add(p, 'placeholder-unknown-source');
      if (v.replace(PLACEHOLDER, '').includes('${')) c.add(p, 'bad-placeholder');
    }
  // tools
  const tools: DataToolDecl[] = [];
  if (!Array.isArray(raw.tools) || raw.tools.length === 0 || raw.tools.length > MAX_TOOLS) c.add(`${path}.tools`, 'bad-tools');
  else {
    const names = new Set<string>();
    raw.tools.forEach((t, i) => {
      const tool = parseTool(c, t, `${path}.tools[${i}]`);
      if (tool === undefined) return;
      if (names.has(tool.name)) c.add(`${path}.tools[${i}].name`, 'duplicate');
      names.add(tool.name);
      tools.push(tool);
    });
  }
  return raw as unknown as DataServerDecl;
}

/**
 * Strict parse of a declaration (design 2.1). `rootFiles` = the root package's regular files (intake report). Transports are
 * `stdio` or `http` (spec 046: an HTTP server has its `{ port, path }` endpoint); any problem is `data-declaration-invalid`.
 */
export function parseDataDeclaration(raw: unknown, rootFiles: ReadonlySet<string>): DataDeclaration | DeclarationRefusal {
  const c = new Collector();
  const protoProblems: string[] = [];
  prototypeKeys(raw, '$', protoProblems);
  if (protoProblems.length > 0) return { code: 'data-declaration-invalid', problems: protoProblems.slice(0, 50) };
  if (!isObj(raw)) return { code: 'data-declaration-invalid', problems: ['$:not-an-object'] };
  try {
    if (Buffer.byteLength(JSON.stringify(raw)) > DECLARATION_MAX_BYTES) return { code: 'data-declaration-invalid', problems: ['$:too-large'] };
  } catch {
    return { code: 'data-declaration-invalid', problems: ['$:not-json'] };
  }
  c.keys(raw, '$', ['format', 'servers'], ['format', 'servers']);
  if (raw.format !== 1) c.add('$.format', 'unsupported');
  if (!Array.isArray(raw.servers) || raw.servers.length === 0 || raw.servers.length > MAX_SERVERS) {
    c.add('$.servers', 'bad-servers');
    return { code: 'data-declaration-invalid', problems: c.problems };
  }
  const servers = raw.servers.map((s, i) => {
    const p = `$.servers[${i}]`;
    if (isObj(s) && s.transport !== 'stdio' && s.transport !== 'http') c.add(`${p}.transport`, 'bad-value');
    return parseServer(c, s, p, rootFiles);
  });
  const names = servers.map((s) => s?.serverName);
  const rows = servers.map((s) => s?.row);
  if (new Set(names).size !== names.length) c.add('$.servers', 'duplicate-server-name');
  if (new Set(rows).size !== rows.length) c.add('$.servers', 'duplicate-row');
  if (c.problems.length > 0) return { code: 'data-declaration-invalid', problems: c.problems };
  return { format: 1, servers: servers as DataServerDecl[] };
}

export const isDeclarationRefusal = (v: DataDeclaration | DeclarationRefusal): v is DeclarationRefusal => 'code' in v;

/**
 * Intake problems of a data plugin's report (design 2.1): install scripts and kernel imports. A `kernel-import` hint in the
 * ROOT package's own `dsh.bundle.patch` file (`bundlePatches` of the report: same package and path) is a DSH patch naming the
 * kernel's own row plugins (every plugin's rows do), not code importing the kernel (kernel review L4); anywhere else it is.
 * Only YAML patch paths count (re-review: an author-controlled `dsh.bundle.patch` list must not exempt a code file).
 * Spec 050 AC9: whether a package is the kernel's own comes from the kernel port (`kernelScope`, composed by the caller from
 * every configured kernel's `kernelScopePackage`, a kernel without it counting every package — fail closed).
 */
export function dataIntakeProblems(report: { packages: readonly { name: string; hasInstallScript: boolean }[]; rootIndex: number; hints: readonly { kind: string; package?: number; path?: string }[]; bundlePatches?: readonly { package: number; path: string }[]; kernelScope: (name: string) => boolean }): string[] {
  const codes = new Set<string>();
  if (report.packages.some((p) => p.hasInstallScript)) codes.add('data-build-unsupported');
  const rootPatches = new Set((report.bundlePatches ?? []).filter((b) => b.package === report.rootIndex && /\.ya?ml$/i.test(b.path)).map((b) => b.path));
  const kernelImport = report.hints.some((h) => h.kind === 'kernel-import' && !(h.package === report.rootIndex && typeof h.path === 'string' && rootPatches.has(h.path)));
  if (kernelImport || report.packages.some((p) => report.kernelScope(p.name))) codes.add('data-kernel-import');
  return [...codes].toSorted();
}

/**
 * Per-kernel-version intake decision (design 2.1, kernel M2, security M2). A kernel version is admitted only when every
 * declared server is a row of the root package with that server name and the declared transport (spec 046: `stdio` ↔
 * `stdio`, `http` ↔ `http`, `unknown` never matches; an HTTP row's literal URL must equal the declared loopback endpoint
 * exactly, security L9), and no OTHER row of the whole archive has the same server name or an undeterminable (`null`) one.
 * Versions absent from `mcpServers` (no `mcpServersOf`) are never admitted.
 */
export function decideDataIntake(decl: DataDeclaration, mcpServers: Readonly<Record<string, readonly McpServerDef[]>>, rootName: string): { admitted: string[]; problems: string[] } {
  const admitted: string[] = [];
  const problems: string[] = [];
  const dataNames = new Set(decl.servers.map((s) => s.serverName));
  const declaredRows = new Set(decl.servers.map((s) => s.row));
  for (const [version, defs] of Object.entries(mcpServers).toSorted(([a], [b]) => a.localeCompare(b))) {
    let ok = true;
    for (const s of decl.servers) {
      const def = defs.find((d) => d.rowId === s.row);
      const urlOk = s.transport !== 'http' || (s.http !== undefined && typeof def?.url === 'string' && def.url === httpEndpointUrl(s.http));
      if (def === undefined || def.bundle !== rootName || def.serverName !== s.serverName || def.transport !== s.transport || !urlOk) {
        ok = false;
        problems.push(`${version}:row-mismatch:${s.row}`);
      }
    }
    for (const d of defs) {
      if (declaredRows.has(d.rowId) && d.bundle === rootName) continue;
      if (d.serverName === null || dataNames.has(d.serverName)) {
        ok = false;
        problems.push(`${version}:name-conflict:${d.rowId}`);
      }
    }
    if (ok) admitted.push(version);
  }
  return { admitted, problems: admitted.length === 0 ? (problems.length > 0 ? problems : ['no-kernel-version']) : problems };
}
