// Parser for `dsh --dump-config` stdout (a documented command's output, not a file under DSH_HOME): the full row list
// (row id, owning bundle, enabled) for the profile consistency check (spec 040 AC5). Custom tags such as `!!js` stay
// opaque strings and are never evaluated; aliases are capped; anything unrecognised throws (the caller treats it as a hard
// verify failure).
import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { isAlias, isMap, isScalar, isSeq, parseDocument, type Document, type ScalarTag } from 'yaml';
import { KernelError, type CompositionPolicy, type KernelRow, type McpServerDef } from '@guling/kernel-port';

export const DUMP_MAX_BYTES = 1024 * 1024;
const MAX_ALIASES = 50;
const MAX_ROWS = 5000;
const ROW_ID = /^[A-Za-z0-9][A-Za-z0-9._@/:-]{0,127}$/;
const BUNDLE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const HEADER = /^# == (.+)$/;
/**
 * Spec 051: rows inserted by Guling's own last layer (`compilePatches`: `patches/NN-<kind>.json`, flattened to
 * `patches-NN-<kind>.json` in instance profiles) sit in a section headed by that patch file's absolute path, which differs
 * per run; they are attributed to one stable label.
 */
const OWN_LAYER = /^\/(?:[^/\n,]+\/)*patches[/-]\d{2}-(personal|authoring)\.json$/;
export const OWN_LAYER_BUNDLE = 'guling-layer';

/** `!!js <expr>` stays the literal source text, tagged so a row's static state and an expression never compare equal. */
const opaqueJs: ScalarTag = { tag: 'tag:yaml.org,2002:js', resolve: (source: string) => `!!js ${source}` };

const fail = (why: string): never => {
  throw new KernelError('invalid-profile', `dump-config: ${why}`);
};

/** Parsed rows with their YAML maps (shared by the row list, the row shapes and the MCP definitions). */
function parseRows(stdout: string): { row: KernelRow; map: import('yaml').YAMLMap; doc: Document }[] {
  if (Buffer.byteLength(stdout, 'utf8') > DUMP_MAX_BYTES) fail('output too large');
  // Owning bundle per offset, from the `# == <bundle>[, patched by <bundle>]` section headers DSH prints.
  const headers: { offset: number; bundle: string }[] = [];
  let offset = 0;
  for (const line of stdout.split('\n')) {
    const m = HEADER.exec(line);
    if (m) {
      const raw = m[1]!.split(', patched by ')[0]!.trim();
      const bundle = OWN_LAYER.test(raw) ? OWN_LAYER_BUNDLE : raw;
      if (!BUNDLE.test(bundle)) fail('unrecognised bundle header');
      headers.push({ offset, bundle });
    }
    offset += line.length + 1;
  }
  const doc = parseDocument(stdout, { customTags: [opaqueJs], uniqueKeys: true, prettyErrors: false, strict: true });
  if (doc.errors.length > 0) fail(`yaml error ${doc.errors[0]!.code}`);
  // Unknown tags are reported as warnings and keep their source string: opaque, never evaluated.
  if (doc.warnings.some((w) => w.code !== 'TAG_RESOLVE_FAILED')) fail(`yaml warning ${doc.warnings[0]!.code}`);
  // Resolving aliases is where an alias bomb would blow up; toJS enforces maxAliasCount.
  try {
    doc.toJS({ maxAliasCount: MAX_ALIASES });
  } catch {
    fail('alias limit');
  }
  const seq = doc.contents;
  if (!isSeq(seq)) fail('top level is not a list');
  const rows: { row: KernelRow; map: import('yaml').YAMLMap; doc: Document }[] = [];
  const seen = new Set<string>();
  for (const item of (seq as { items: unknown[] }).items) {
    if (!isMap(item)) fail('row is not a map');
    const map = item as import('yaml').YAMLMap;
    const id = map.get('id', true);
    if (!isScalar(id) || typeof id.value !== 'string' || !ROW_ID.test(id.value)) fail('row without a valid id');
    const rowId = (id as import('yaml').Scalar<string>).value;
    if (seen.has(rowId)) fail(`duplicate row ${rowId}`);
    seen.add(rowId);
    const start = map.range?.[0] ?? -1;
    const header = headers.filter((h) => h.offset <= start).at(-1);
    if (header === undefined) fail(`row ${rowId} outside any bundle section`);
    const disabled = map.get('disabled', true);
    let enabled = true;
    let condition: string | undefined;
    if (disabled !== undefined) {
      if (!isScalar(disabled)) fail(`row ${rowId}: disabled is not a scalar`);
      const v = (disabled as import('yaml').Scalar).value;
      if (v === true) enabled = false;
      else if (v === false) enabled = true;
      else if (typeof v === 'string') condition = v.startsWith('!!js ') ? v : `!!opaque ${v}`;
      else fail(`row ${rowId}: unrecognised disabled value`);
    }
    rows.push({ row: { id: rowId, bundle: header!.bundle, enabled, ...(condition !== undefined ? { condition } : {}) }, map, doc });
    if (rows.length > MAX_ROWS) fail('too many rows');
  }
  return rows;
}

/** A literal, untagged string scalar's value; anything else (absent, non-string, `!!js`, any explicit tag) is `null`. */
function literalString(node: unknown): string | null {
  return isScalar(node) && typeof node.value === 'string' && !node.value.startsWith('!!js ') && node.tag === undefined ? node.value : null;
}

export function parseDumpConfig(stdout: string): KernelRow[] {
  return parseRows(stdout).map((r) => r.row);
}

/** The dialect-owned shape of an MCP client row (package name and config keys live only in `dialects/`). */
export interface McpRowShape {
  clientPackage: string;
  serverNameKey: string;
  transportKey: string;
  /** The kernel's transport spelling → the port enum (exact, case-sensitive); anything else is `unknown`. */
  transports: Readonly<Record<string, 'stdio' | 'http'>>;
  /** Spec 046 (security L9): the config key of an HTTP row's URL (only its literal string is taken). */
  urlKey: string;
}

/**
 * Spec 044 (kernel M2, T001 E1): the MCP server rows of a resolved configuration. Only literal scalars count: an `!!js`
 * (or any non-string) server name is `null`, an unrecognised or computed transport `unknown`. Never evaluated. Spec 046:
 * an `http` row also carries its literal URL (`null` when computed, absent or not a string); other rows carry none.
 */
export function parseMcpServers(stdout: string, shape: McpRowShape): McpServerDef[] {
  const out: McpServerDef[] = [];
  for (const { row, map } of parseRows(stdout)) {
    const name = map.get('name', true);
    if (!isScalar(name) || name.value !== shape.clientPackage) continue;
    const config = map.get('config', true);
    const literal = (key: string): string | null => (isMap(config) ? literalString((config as import('yaml').YAMLMap).get(key, true)) : null);
    const serverName = literal(shape.serverNameKey);
    const transport = literal(shape.transportKey);
    const mapped = transport !== null && Object.hasOwn(shape.transports, transport) ? shape.transports[transport]! : 'unknown';
    out.push({ rowId: row.id, bundle: row.bundle, serverName, transport: mapped, ...(mapped === 'http' ? { url: literal(shape.urlKey) } : {}) });
  }
  return out;
}

// ── Spec 050: row packages and shapes ─────────────────────────────────────────────────────────────────────────────────

/** Spec 050 AC1: what a row loads and how it is shaped (never evaluated). */
export interface RowShape {
  id: string;
  bundle: string;
  /** The literal, untagged `name` (module specifier, subpath kept); `null` when absent, computed or tagged. */
  pkg: string | null;
  /** Row-level keys, sorted. */
  keys: string[];
  /** SHA-256 of the canonical `config` node (keys sorted, tags and `!!js` source text included); `absent` without config. */
  configSha256: string;
  /** Security review L1: SHA-256 of the canonical row-level values other than `id`, `name`, `disabled` and `config` (e.g. `inject`). */
  otherSha256: string;
  /** Whether a mapping with an `id` or `name` key appears anywhere below the `config` node (possible group / include entries; for own-code rows `nestedEntries` decides step 4). */
  nested: boolean;
  /** Those mappings (empty when `nested` is false). */
  nestedEntries: NestedEntry[];
}

/** A mapping with an `id` or `name` key below a row's `config` node. */
export interface NestedEntry {
  id: boolean;
  /** The literal untagged `name` string; `null` when computed, tagged or not a string; absent when the mapping has no `name`. */
  name?: string | null;
}

const MAX_CANON_NODES = 200_000;

/** Canonical text of a YAML node: mappings by sorted key, scalars with their type and tag, aliases resolved (capped). */
function canonical(node: unknown, doc: Document, budget: { n: number }, depth = 0): string {
  if (++budget.n > MAX_CANON_NODES || depth > 64) fail('config too complex');
  if (isAlias(node)) return canonical(node.resolve(doc), doc, budget, depth + 1);
  if (isScalar(node)) return JSON.stringify([node.tag ?? null, typeof node.value, node.value === null ? null : String(node.value)]);
  if (isSeq(node)) return `[${node.items.map((i) => canonical(i, doc, budget, depth + 1)).join(',')}]`;
  if (isMap(node)) {
    const entries = node.items.map((pair) => {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string' || pair.key.tag !== undefined) fail('config key is not a plain string');
      return [(pair.key as import('yaml').Scalar<string>).value, canonical(pair.value, doc, budget, depth + 1)] as const;
    });
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(',')}}`;
  }
  if (node === null || node === undefined) return 'null';
  return fail('unrecognised config node');
}

/**
 * The mappings with an `id` or `name` key strictly below `node` (same node budget as `canonical`): whether each has an
 * `id`, and its `name` as a literal untagged string (`null` when computed, tagged or not a string; absent → undefined).
 * A matched mapping's own children are searched too.
 */
function nestedEntries(node: unknown, doc: Document, budget: { n: number }, depth = 0, out: NestedEntry[] = []): NestedEntry[] {
  if (++budget.n > MAX_CANON_NODES || depth > 64) fail('config too complex');
  if (isAlias(node)) return nestedEntries(node.resolve(doc), doc, budget, depth + 1, out);
  const below = (child: unknown) => {
    const target = isAlias(child) ? child.resolve(doc) : child;
    if (isMap(target) && (target.has('id') || target.has('name'))) out.push({ id: target.has('id'), ...(target.has('name') ? { name: literalString(target.get('name', true)) } : {}) });
    nestedEntries(child, doc, budget, depth + 1, out);
  };
  if (isSeq(node)) for (const item of node.items) below(item);
  else if (isMap(node)) for (const pair of node.items) below(pair.value);
  return out;
}

/** Security review L1: canonical text of a row's own values other than `id`, `name`, `disabled` and `config`. */
function otherValues(map: import('yaml').YAMLMap, doc: Document): string {
  const budget = { n: 0 };
  const entries = map.items
    .map((pair) => [String((pair.key as import('yaml').Scalar).value), pair.value] as const)
    .filter(([k]) => !['id', 'name', 'disabled', 'config'].includes(k))
    .map(([k, v]) => [k, canonical(v, doc, budget)] as const)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${v}`).join(',')}}`;
}

/** Spec 050 AC1: every row's package, row-level keys, config digest and nested-entry flag. */
export function parseRowShapes(stdout: string): RowShape[] {
  return parseRows(stdout).map(({ row, map, doc }) => {
    const keys = map.items.map((pair) => {
      if (!isScalar(pair.key) || typeof pair.key.value !== 'string' || pair.key.tag !== undefined) fail(`row ${row.id}: row key is not a plain string`);
      return (pair.key as import('yaml').Scalar<string>).value;
    });
    const config = map.get('config', true);
    const hasConfig = map.has('config');
    const entries = hasConfig ? nestedEntries(config, doc, { n: 0 }) : [];
    return {
      id: row.id,
      bundle: row.bundle,
      pkg: literalString(map.get('name', true)),
      keys: keys.toSorted(),
      configSha256: hasConfig ? createHash('sha256').update(canonical(config, doc, { n: 0 })).digest('hex') : 'absent',
      otherSha256: createHash('sha256').update(otherValues(map, doc)).digest('hex'),
      nested: entries.length > 0,
      nestedEntries: entries,
    };
  });
}

/** A pristine base row's shape (generated by `pnpm kernel:base-rows`; keys without `disabled`). */
export interface BaseRowShape {
  keys: readonly string[];
  configSha256: string;
  /** Security review L1: digest of the row-level values other than id / name / disabled / config (never exempted). */
  otherSha256: string;
}

/** Spec 050 AC2: the dialect's row-package rule (package names and generated values live only in `dialects/`). */
export interface RowPackageRule {
  /** The kernel's own package scope. */
  kernelScope: RegExp;
  /** Module specifiers a plugin row may load, matched exactly (no subpaths implied). */
  allowed: readonly string[];
  /** T001 E6: `--dump-config` does not expand group / include entries, so a row with nested entries is restricted. */
  nestedRestricted: boolean;
  /** Row-level keys allowed at all (generated from the base composition). */
  rowKeys: readonly string[];
  /** Rows whose config Guling's own last layer replaces as a whole, per policy (their config digest is not compared). */
  layerOwnedConfigRows: Readonly<Partial<Record<CompositionPolicy, readonly string[]>>>;
  /** Base row id → package (generated). */
  basePackages: Readonly<Record<string, string>>;
  /** Base row shapes per policy (generated). */
  baseRowShapes: Readonly<Partial<Record<CompositionPolicy, Readonly<Record<string, BaseRowShape>>>>>;
  /** Package names of the kernel's install tree (generated from the runtime lockfile); absent → every out-of-scope row is restricted. */
  kernelTreePackages?: ReadonlySet<string>;
}

/** A bare module specifier: package name, optional subpath segments that never start with a dot. */
const BARE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

/** The package name of a module specifier (scoped: the first two segments). */
export function packageOf(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

const withoutDisabled = (keys: readonly string[]) => keys.filter((k) => k !== 'disabled');
const sameKeys = (a: readonly string[], b: readonly string[]) => {
  const x = withoutDisabled(a).toSorted();
  const y = withoutDisabled(b).toSorted();
  return x.length === y.length && x.every((k, i) => k === y[i]);
};

/**
 * Spec 050 AC3 / design §4: whether one row is restricted (first matching step decides). Step 4 (spec 050 revision
 * 2026-11-28): a row loading the composition's own code may carry config mappings with a `name` key (e.g. a field-name
 * policy `{ name: pseudonym }`) when none of them has an `id` and every `name` is a literal bare specifier outside the
 * kernel scope, the kernel's install tree and the Node built-ins — the own code could load those itself. Rows of allowed
 * kernel packages, of any other package, or with an `id`, a computed name or a kernel / path / built-in name stay restricted.
 */
export function rowRestricted(r: RowShape, rule: RowPackageRule, policy: CompositionPolicy, ownPackages: ReadonlySet<string>): boolean {
  const shapes = rule.baseRowShapes[policy];
  if (shapes === undefined) fail(`no base row shapes for ${policy}`);
  const P = r.pkg;
  if (P === null) return true; // 1
  if (r.keys.some((k) => !rule.rowKeys.includes(k))) return true; // 2
  const base = Object.hasOwn(shapes!, r.id) ? shapes![r.id]! : undefined;
  if (base !== undefined && Object.hasOwn(rule.basePackages, r.id) && P === rule.basePackages[r.id] && sameKeys(r.keys, base.keys) && r.otherSha256 === base.otherSha256) {
    if ((rule.layerOwnedConfigRows[policy] ?? []).includes(r.id) || r.configSha256 === base.configSha256) return false; // 3
  }
  if (rule.nestedRestricted && r.nested && !(ownPackageRow(P, rule, ownPackages) && r.nestedEntries.every((e) => !e.id && typeof e.name === 'string' && !foreignSpecifier(e.name, rule)))) return true; // 4
  if (rule.allowed.includes(P)) return false; // 5
  if (foreignSpecifier(P, rule)) return true; // 6, 7, 8
  return !ownPackages.has(packageOf(P)); // 9, 10
}

/**
 * Steps 6–8: a kernel-scope package, a package of the kernel's install tree (every package without the list), a path /
 * URL / non-bare specifier or a Node built-in.
 */
export function foreignSpecifier(P: string, rule: Pick<RowPackageRule, 'kernelScope' | 'kernelTreePackages'>): boolean {
  if (rule.kernelScope.test(P)) return true;
  if (rule.kernelTreePackages === undefined || rule.kernelTreePackages.has(packageOf(P))) return true;
  return !BARE.test(P) || isBuiltin(packageOf(P));
}

/** Whether a row loads the composition's own code (steps 5–10 would pass it through step 9 only). */
function ownPackageRow(P: string, rule: RowPackageRule, ownPackages: ReadonlySet<string>): boolean {
  return !rule.allowed.includes(P) && !foreignSpecifier(P, rule) && ownPackages.has(packageOf(P));
}

/** Spec 050 AC3: the restricted rows' ids (sorted). Throws `invalid-profile` on output it cannot parse. */
export function restrictedRows(stdout: string, rule: RowPackageRule, policy: CompositionPolicy, ownPackages: ReadonlySet<string>): string[] {
  return parseRowShapes(stdout)
    .filter((r) => rowRestricted(r, rule, policy, ownPackages))
    .map((r) => r.id)
    .toSorted();
}
