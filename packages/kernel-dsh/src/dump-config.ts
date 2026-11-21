// Parser for `dsh --dump-config` stdout (a documented command's output, not a file under DSH_HOME): the full row list
// (row id, owning bundle, enabled) for the profile consistency check (spec 040 AC5). Custom tags such as `!!js` stay
// opaque strings and are never evaluated; aliases are capped; anything unrecognised throws (the caller treats it as a hard
// verify failure).
import { isMap, isScalar, isSeq, parseDocument, type ScalarTag } from 'yaml';
import { KernelError, type KernelRow, type McpServerDef } from '@guling/kernel-port';

export const DUMP_MAX_BYTES = 1024 * 1024;
const MAX_ALIASES = 50;
const MAX_ROWS = 5000;
const ROW_ID = /^[A-Za-z0-9][A-Za-z0-9._@/:-]{0,127}$/;
const BUNDLE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const HEADER = /^# == (.+)$/;

/** `!!js <expr>` stays the literal source text, tagged so a row's static state and an expression never compare equal. */
const opaqueJs: ScalarTag = { tag: 'tag:yaml.org,2002:js', resolve: (source: string) => `!!js ${source}` };

const fail = (why: string): never => {
  throw new KernelError('invalid-profile', `dump-config: ${why}`);
};

/** Parsed rows with their YAML maps (shared by the row list and the MCP definitions). */
function parseRows(stdout: string): { row: KernelRow; map: import('yaml').YAMLMap }[] {
  if (Buffer.byteLength(stdout, 'utf8') > DUMP_MAX_BYTES) fail('output too large');
  // Owning bundle per offset, from the `# == <bundle>[, patched by <bundle>]` section headers DSH prints.
  const headers: { offset: number; bundle: string }[] = [];
  let offset = 0;
  for (const line of stdout.split('\n')) {
    const m = HEADER.exec(line);
    if (m) {
      const bundle = m[1]!.split(', patched by ')[0]!.trim();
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
  const rows: { row: KernelRow; map: import('yaml').YAMLMap }[] = [];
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
    rows.push({ row: { id: rowId, bundle: header!.bundle, enabled, ...(condition !== undefined ? { condition } : {}) }, map });
    if (rows.length > MAX_ROWS) fail('too many rows');
  }
  return rows;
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
    const literal = (key: string): string | null => {
      if (!isMap(config)) return null;
      const v = (config as import('yaml').YAMLMap).get(key, true);
      return isScalar(v) && typeof v.value === 'string' && !v.value.startsWith('!!js ') && v.tag === undefined ? v.value : null;
    };
    const serverName = literal(shape.serverNameKey);
    const transport = literal(shape.transportKey);
    const mapped = transport !== null && Object.hasOwn(shape.transports, transport) ? shape.transports[transport]! : 'unknown';
    out.push({ rowId: row.id, bundle: row.bundle, serverName, transport: mapped, ...(mapped === 'http' ? { url: literal(shape.urlKey) } : {}) });
  }
  return out;
}
