// Declarative view catalog of the lake connector (spec 027 AC4 / AC5, ADR-0032): one file that yields the tools'
// `_meta.guling`, the parameter checks, the SQL, the grid domains and the expected column grants. `checkCatalog`
// accepts exactly the shape below (extra keys refused) and deep-freezes it; anything invalid refuses to start.
import type { AggregateDecl } from '@guling/mcp-kit';
import type { PluginDataLevel as Level } from '@guling/mcp-kit/plugin';

export type { Level };
export type Category = 'reference' | 'organisation' | 'demographic' | 'encounter' | 'diagnosis' | 'lab' | 'medication' | 'identity' | 'special' | 'free_text' | 'pseudonym';

export interface Column {
  level: Level;
  category: Category;
  /** Entity type when the column holds a real identifier (the bus turns it into a `lake:<type>` handle). */
  identifier?: string;
  /** Quasi-identifier. */
  quasi?: boolean;
  /** Dimension domain. */
  values?: string[];
}

export interface View {
  subject: 'reference' | 'deidentified' | 'person';
  columns: Record<string, Column>;
  /** `deidentified`: the pseudonym column counted per person. */
  unit?: string;
  /** `person`: the column the `own` scope filters on (synthetic sources only). */
  scopeColumn?: string;
}

export type Param =
  | { kind: 'enum'; values: string[]; required: boolean }
  | { kind: 'month'; required: boolean }
  | { kind: 'codePrefix'; required: boolean }
  | { kind: 'handle'; entity: string; required: boolean };

export interface Filter {
  param: string;
  column: string;
  op: 'eq' | 'gte' | 'lte' | 'prefix';
}

export interface RowsTemplate {
  mode: 'rows';
  view: string;
  title: string;
  description: string;
  params: Record<string, Param>;
  filters: Filter[];
  output: Record<string, { column: string; maxChars?: number }>;
  /** Column names, each optionally followed by ` desc`. */
  orderBy: string[];
  maxRows: number;
}

export interface Dim {
  key: string;
  column: string;
  /** A month dimension: the pair of month parameters bounding it. */
  months?: [string, string];
}

export interface AggregateTemplate {
  mode: 'aggregate';
  view: string;
  title: string;
  description: string;
  params: Record<string, Param>;
  filters: Filter[];
  dims: Dim[];
  metrics: Record<string, { fn: 'avg'; column: string; topCode: number }>;
  minCell: number;
  base: number;
  maxCells: number;
}

export type Template = RowsTemplate | AggregateTemplate;

export interface Catalog {
  revision: string;
  views: Record<string, View>;
  templates: Record<string, Template>;
}

const LEVELS: readonly Level[] = ['L0', 'L1', 'L2', 'L3'];
export const rank = (l: Level): number => LEVELS.indexOf(l);
export const maxLevel = (a: Level, b: Level): Level => (rank(a) >= rank(b) ? a : b);
export const minLevel = (a: Level, b: Level): Level => (rank(a) <= rank(b) ? a : b);

/** Category floors (spec 027 AC4): a column's level is never below its category's floor. */
export const CATEGORY_FLOOR: Record<Category, Level> = {
  reference: 'L0', organisation: 'L1', demographic: 'L2', encounter: 'L2', diagnosis: 'L2', lab: 'L2', medication: 'L2',
  identity: 'L3', special: 'L3', free_text: 'L3', pseudonym: 'L1',
};
const PERSONAL: readonly Category[] = ['demographic', 'encounter', 'diagnosis', 'lab', 'medication'];

export const IDENT = /^[a-z][a-z0-9_]{0,62}$/;
const KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const PARAM = /^[a-z][a-z0-9_]{0,31}$/;
const ENTITY = /^[a-z][a-z0-9_]{0,30}$/;
const REVISION = /^[A-Za-z0-9._-]{1,32}$/;
const TEMPLATE = /^[a-z][a-z0-9_]{0,40}$/;
const ORDER = /^([a-z][a-z0-9_]{0,62})( desc)?$/;
/** Same list as core's IDENTIFYING_PARAM_WORDS (the connector may not import core; checked equal in catalog.test.ts). */
export const IDENTIFYING_WORDS: readonly string[] = ['patient', 'mrn', 'name', '姓名', 'bed', '床', 'visit', 'encounter', 'admission', '就诊', 'card', 'idcard', 'identity', 'phone', 'mobile', '身份证', '手机', '病历', '住院号'];
const RESERVED_TOOL = /^(guling|ask)/;

class CatalogError extends Error {}
const fail = (message: string): never => {
  throw new CatalogError(message);
};
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function keysOnly(v: unknown, where: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!isObj(v)) return fail(`${where}: must be an object`);
  for (const k of Object.keys(v)) if (!required.includes(k) && !optional.includes(k)) fail(`${where}: unknown key ${k}`);
  for (const k of required) if (!Object.hasOwn(v, k)) fail(`${where}: missing ${k}`);
  return v;
}

const isLevel = (v: unknown): v is Level => (LEVELS as readonly unknown[]).includes(v);
const posInt = (v: unknown, max: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= max;

function checkColumn(name: string, raw: unknown, where: string, subject: unknown): Column {
  const c = keysOnly(raw, where, ['level', 'category'], ['identifier', 'quasi', 'values']);
  if (!IDENT.test(name)) fail(`${where}: bad column name`);
  if (!isLevel(c.level)) fail(`${where}: bad level`);
  if (!Object.hasOwn(CATEGORY_FLOOR, String(c.category))) fail(`${where}: bad category`);
  const level = c.level as Level;
  const category = c.category as Category;
  // Spec 027 AC4: in a deidentified view the personal categories hold values the lake team generalised (floor L1).
  const floor = subject === 'deidentified' && PERSONAL.includes(category) ? 'L1' : CATEGORY_FLOOR[category];
  if (rank(level) < rank(floor)) fail(`${where}: level ${level} below the floor of ${category}`);
  if (c.identifier !== undefined && (typeof c.identifier !== 'string' || !ENTITY.test(c.identifier))) fail(`${where}: bad identifier type`);
  if (c.quasi !== undefined && typeof c.quasi !== 'boolean') fail(`${where}: quasi must be boolean`);
  if (c.values !== undefined) {
    const v = c.values;
    if (!Array.isArray(v) || v.length < 1 || v.length > 64 || !v.every((x) => typeof x === 'string' && x.length >= 1 && x.length <= 32) || new Set(v).size !== v.length) fail(`${where}: values must be 1–64 distinct strings of ≤ 32 characters`);
  }
  return { level, category, ...(c.identifier === undefined ? {} : { identifier: c.identifier as string }), ...(c.quasi === true ? { quasi: true } : {}), ...(c.values === undefined ? {} : { values: [...(c.values as string[])] }) };
}

function checkView(name: string, raw: unknown): View {
  const where = `view ${name}`;
  if (!IDENT.test(name)) fail(`${where}: bad name`);
  const v = keysOnly(raw, where, ['subject', 'columns'], ['unit', 'scopeColumn']);
  if (!['reference', 'deidentified', 'person'].includes(String(v.subject))) fail(`${where}: bad subject`);
  if (!isObj(v.columns) || Object.keys(v.columns).length === 0) fail(`${where}: columns must be a non-empty object`);
  const columns = Object.fromEntries(Object.entries(v.columns as Record<string, unknown>).map(([k, c]) => [k, checkColumn(k, c, `${where}.${k}`, v.subject)]));
  const subject = v.subject as View['subject'];
  const cols = Object.values(columns);
  if (subject === 'reference') {
    if (!cols.every((c) => (c.category === 'reference' || c.category === 'organisation') && rank(c.level) <= 1 && c.identifier === undefined)) fail(`${where}: a reference view has only reference / organisation columns ≤ L1`);
  }
  if (subject === 'deidentified') {
    if (!cols.every((c) => rank(c.level) <= 1)) fail(`${where}: a deidentified view has only columns ≤ L1`);
    if (cols.some((c) => c.category === 'identity' || c.category === 'special' || c.category === 'free_text' || c.identifier !== undefined)) fail(`${where}: a deidentified view has no identity, special, free text or identifier columns`);
    const pseudonyms = Object.entries(columns).filter(([, c]) => c.category === 'pseudonym');
    if (pseudonyms.length !== 1 || v.unit !== pseudonyms[0]![0]) fail(`${where}: a deidentified view has exactly one pseudonym column, named as its unit`);
  } else if (v.unit !== undefined) fail(`${where}: unit only on deidentified views`);
  if (subject === 'person') {
    for (const [k, c] of Object.entries(columns)) if (c.identifier !== undefined && !(c.level === 'L3' && c.category === 'identity')) fail(`${where}.${k}: identifier columns of a person view are L3 identity`);
    if (cols.some((c) => c.category === 'pseudonym')) fail(`${where}: no pseudonym columns in a person view`);
  } else if (cols.some((c) => PERSONAL.includes(c.category) && subject === 'reference')) fail(`${where}: personal categories only in deidentified or person views`);
  if (v.scopeColumn !== undefined) {
    if (subject !== 'person' || typeof v.scopeColumn !== 'string' || !Object.hasOwn(columns, v.scopeColumn)) fail(`${where}: scopeColumn must name a column of a person view`);
  }
  return { subject, columns, ...(v.unit === undefined ? {} : { unit: v.unit as string }), ...(v.scopeColumn === undefined ? {} : { scopeColumn: v.scopeColumn as string }) };
}

function checkParam(name: string, raw: unknown, where: string): Param {
  if (!PARAM.test(name)) fail(`${where}: bad parameter name`);
  const p = isObj(raw) ? raw : fail(`${where}: must be an object`);
  if (typeof p.required !== 'boolean') fail(`${where}: required must be boolean`);
  const required = p.required as boolean;
  const identifying = IDENTIFYING_WORDS.some((w) => name.toLowerCase().replace(/[_\-.\s]/g, '').includes(w));
  switch (p.kind) {
    case 'enum': {
      keysOnly(p, where, ['kind', 'values', 'required']);
      const v = p.values;
      if (!Array.isArray(v) || v.length < 1 || v.length > 64 || !v.every((x) => typeof x === 'string' && x.length >= 1 && x.length <= 32) || new Set(v).size !== v.length) fail(`${where}: enum values must be 1–64 distinct strings of ≤ 32 characters`);
      if (identifying) fail(`${where}: a non-handle parameter must not look identifying`);
      return { kind: 'enum', values: [...(v as string[])], required };
    }
    case 'month':
    case 'codePrefix':
      keysOnly(p, where, ['kind', 'required']);
      if (identifying) fail(`${where}: a non-handle parameter must not look identifying`);
      return { kind: p.kind, required };
    case 'handle':
      keysOnly(p, where, ['kind', 'entity', 'required']);
      if (typeof p.entity !== 'string' || !ENTITY.test(p.entity)) fail(`${where}: bad entity`);
      return { kind: 'handle', entity: p.entity as string, required };
    default:
      return fail(`${where}: unknown parameter kind`);
  }
}

/** The level of the data a template serves (spec 027 AC4 M3): aggregate L1; reference rows the tool level; person rows L2. */
export function serviceLevel(t: Template, view: View): Level {
  if (t.mode === 'aggregate') return 'L1';
  if (view.subject === 'person') return 'L2';
  return toolLevel(t, view);
}

/** Highest output column level of a rows template (identifiers included); L1 for aggregates. */
export function toolLevel(t: Template, view: View): Level {
  if (t.mode === 'aggregate') return 'L1';
  return Object.values(t.output).reduce<Level>((m, o) => maxLevel(m, view.columns[o.column]!.level), 'L0');
}

function checkFilterColumn(t: Template, view: View, column: string, where: string, viaHandle: boolean): void {
  const c = view.columns[column] ?? fail(`${where}: unknown column ${column}`);
  if (c.category === 'special' || c.category === 'free_text') fail(`${where}: ${column} is ${c.category}`);
  if (c.identifier !== undefined) {
    if (!viaHandle) fail(`${where}: identifier column ${column} only through a handle parameter or as an order column`);
    return;
  }
  if (c.category === 'identity') fail(`${where}: non-identifier identity column ${column}`);
  if (rank(c.level) > rank(serviceLevel(t, view))) fail(`${where}: ${column} is above the service level`);
}

function checkTemplate(name: string, raw: unknown, views: Record<string, View>): Template {
  const where = `template ${name}`;
  if (!TEMPLATE.test(name) || RESERVED_TOOL.test(name)) fail(`${where}: bad name`);
  const t0 = isObj(raw) ? raw : fail(`${where}: must be an object`);
  const common = ['mode', 'view', 'title', 'description', 'params', 'filters'];
  const t = t0.mode === 'rows' ? keysOnly(t0, where, [...common, 'output', 'orderBy', 'maxRows']) : t0.mode === 'aggregate' ? keysOnly(t0, where, [...common, 'dims', 'metrics', 'minCell', 'base', 'maxCells']) : fail(`${where}: unknown mode`);
  const view = (typeof t.view === 'string' && Object.hasOwn(views, t.view) ? views[t.view] : undefined) ?? fail(`${where}: unknown view`);
  if (typeof t.title !== 'string' || t.title.length < 1 || t.title.length > 50) fail(`${where}: bad title`);
  if (typeof t.description !== 'string' || t.description.length < 1 || t.description.length > 400) fail(`${where}: bad description`);
  if (!isObj(t.params) || Object.keys(t.params).length > 8) fail(`${where}: params must be an object with ≤ 8 entries`);
  const params = Object.fromEntries(Object.entries(t.params as Record<string, unknown>).map(([k, p]) => [k, checkParam(k, p, `${where}.params.${k}`)]));
  if (!Array.isArray(t.filters) || t.filters.length > 8) fail(`${where}: filters must be ≤ 8`);
  const filters = (t.filters as unknown[]).map((f, i) => {
    const x = keysOnly(f, `${where}.filters[${i}]`, ['param', 'column', 'op']);
    if (!['eq', 'gte', 'lte', 'prefix'].includes(String(x.op))) fail(`${where}.filters[${i}]: bad op`);
    return { param: String(x.param), column: String(x.column), op: x.op as Filter['op'] };
  });
  const used = new Set<string>();
  for (const f of filters) {
    const p = params[f.param] ?? fail(`${where}: filter on unknown parameter ${f.param}`);
    if (used.has(f.param) && p.kind !== 'month') fail(`${where}: parameter ${f.param} filters twice`);
    used.add(f.param);
    if (f.op === 'prefix' && p.kind !== 'codePrefix') fail(`${where}: prefix only with codePrefix parameters`);
    if (p.kind === 'codePrefix' && f.op !== 'prefix') fail(`${where}: codePrefix parameters only with prefix`);
    if (p.kind === 'month' && f.op !== 'gte' && f.op !== 'lte') fail(`${where}: month parameters only with gte / lte`);
    if ((p.kind === 'enum' || p.kind === 'handle') && f.op !== 'eq') fail(`${where}: enum and handle parameters only with eq`);
    if (!Object.hasOwn(view.columns, f.column)) fail(`${where}.filters: unknown column ${f.column}`);
    if (p.kind === 'handle' && view.columns[f.column]!.identifier !== p.entity) fail(`${where}: handle parameter ${f.param} must filter its entity's identifier column`);
    if (p.kind === 'enum' && view.columns[f.column]!.values !== undefined && !p.values.every((v) => view.columns[f.column]!.values!.includes(v))) fail(`${where}: enum values of ${f.param} outside the column domain`);
  }
  for (const k of Object.keys(params)) if (!used.has(k)) fail(`${where}: parameter ${k} filters nothing`);
  // Month parameters build a range: exactly one gte and one lte on the same column.
  const months = filters.filter((f) => params[f.param]!.kind === 'month');
  if (months.length > 0) {
    const gte = months.filter((f) => f.op === 'gte');
    const lte = months.filter((f) => f.op === 'lte');
    if (months.length !== 2 || gte.length !== 1 || lte.length !== 1 || gte[0]!.column !== lte[0]!.column || !params[gte[0]!.param]!.required || !params[lte[0]!.param]!.required) fail(`${where}: month parameters form one required gte / lte pair`);
  }
  if (t.mode === 'rows') {
    // Re-run the service-level check with the full template (the level of rows templates depends on the output).
    if (!isObj(t.output) || Object.keys(t.output).length < 1 || Object.keys(t.output).length > 12) fail(`${where}: output must have 1–12 keys`);
    const output = Object.fromEntries(Object.entries(t.output as Record<string, unknown>).map(([k, o]) => {
      if (!KEY.test(k) || k === 'truncated') fail(`${where}: bad output key ${k}`);
      const x = keysOnly(o, `${where}.output.${k}`, ['column'], ['maxChars']);
      const c = (typeof x.column === 'string' ? view.columns[x.column] : undefined) ?? fail(`${where}.output.${k}: unknown column`);
      if (x.maxChars !== undefined && !posInt(x.maxChars, 300)) fail(`${where}.output.${k}: maxChars ≤ 300`);
      if (c.category === 'pseudonym' || x.column === view.scopeColumn) fail(`${where}.output.${k}: pseudonym and scope columns are never output`);
      if (view.subject === 'person' && rank(c.level) < 2) fail(`${where}.output.${k}: person view outputs are ≥ L2`);
      if (view.subject === 'deidentified') fail(`${where}: rows templates never read deidentified views`);
      return [k, { column: x.column as string, ...(x.maxChars === undefined ? {} : { maxChars: x.maxChars as number }) }];
    }));
    const quasi = Object.values(output).filter((o) => view.columns[o.column]!.quasi === true).length;
    if (view.subject === 'person' && quasi > 4) fail(`${where}: at most 4 quasi-identifiers in the output`);
    if (!posInt(t.maxRows, view.subject === 'person' ? 8 : 20)) fail(`${where}: maxRows ≤ ${view.subject === 'person' ? 8 : 20}`);
    if (!Array.isArray(t.orderBy) || t.orderBy.length < 1 || t.orderBy.length > 3) fail(`${where}: orderBy must have 1–3 columns`);
    const rows: RowsTemplate = { mode: 'rows', view: t.view as string, title: t.title as string, description: t.description as string, params, filters, output, orderBy: [...(t.orderBy as string[])], maxRows: t.maxRows as number };
    for (const f of filters) checkFilterColumn(rows, view, f.column, `${where}.filters`, params[f.param]!.kind === 'handle');
    for (const o of rows.orderBy) {
      const m = typeof o === 'string' ? ORDER.exec(o) : null;
      if (m === null) fail(`${where}: bad orderBy ${String(o)}`);
      checkFilterColumn(rows, view, m![1]!, `${where}.orderBy`, true);
    }
    if (Object.values(params).some((p) => p.kind === 'handle') && view.subject !== 'person') fail(`${where}: handle parameters only on person views`);
    return rows;
  }
  // Aggregate.
  if (view.subject !== 'deidentified') fail(`${where}: aggregate templates read deidentified views only`);
  if (Object.values(params).some((p) => p.kind === 'handle')) fail(`${where}: no handle parameters in aggregates`);
  if (!Array.isArray(t.dims) || t.dims.length < 1 || t.dims.length > 2) fail(`${where}: 1–2 dimensions`);
  const dims = (t.dims as unknown[]).map((d, i) => {
    const x = keysOnly(d, `${where}.dims[${i}]`, ['key', 'column'], ['months']);
    if (typeof x.key !== 'string' || !KEY.test(x.key)) fail(`${where}.dims[${i}]: bad key`);
    const c = (typeof x.column === 'string' ? view.columns[x.column] : undefined) ?? fail(`${where}.dims[${i}]: unknown column`);
    if (c.category === 'special' || c.category === 'pseudonym') fail(`${where}.dims[${i}]: not a dimension column`);
    if (x.months !== undefined) {
      const m = x.months;
      if (!Array.isArray(m) || m.length !== 2 || !m.every((p) => typeof p === 'string' && params[p]?.kind === 'month')) fail(`${where}.dims[${i}]: months must name the month parameters`);
      const pair = months.map((f) => f.param);
      if (!(m as string[]).every((p) => pair.includes(p)) || months.find((f) => f.op === 'gte')!.param !== (m as string[])[0] || months[0]!.column !== x.column) fail(`${where}.dims[${i}]: months must be [from, to] of the range on the same column`);
    } else if (c.values === undefined) fail(`${where}.dims[${i}]: a dimension needs a value domain or a month range`);
    return { key: x.key as string, column: x.column as string, ...(x.months === undefined ? {} : { months: [...(x.months as [string, string])] as [string, string] }) };
  });
  if (!isObj(t.metrics) || Object.keys(t.metrics).length > 4) fail(`${where}: metrics must be an object with ≤ 4 entries`);
  const metrics = Object.fromEntries(Object.entries(t.metrics as Record<string, unknown>).map(([k, m]) => {
    const x = keysOnly(m, `${where}.metrics.${k}`, ['fn', 'column', 'topCode']);
    if (!KEY.test(k)) fail(`${where}: bad metric key ${k}`);
    if (x.fn !== 'avg') fail(`${where}.metrics.${k}: only avg`);
    const c = (typeof x.column === 'string' ? view.columns[x.column] : undefined) ?? fail(`${where}.metrics.${k}: unknown column`);
    if (c.values !== undefined || c.category === 'pseudonym' || c.category === 'special') fail(`${where}.metrics.${k}: not a numeric column`);
    if (!posInt(x.topCode, 100_000)) fail(`${where}.metrics.${k}: topCode must be a positive integer`);
    return [k, { fn: 'avg' as const, column: x.column as string, topCode: x.topCode as number }];
  }));
  const keys = [...dims.map((d) => d.key), 'n', ...Object.keys(metrics)];
  if (new Set(keys).size !== keys.length) fail(`${where}: dimension, count (n) and metric keys must be distinct`);
  const quasi = new Set([...dims.map((d) => d.column), ...filters.map((f) => f.column)].filter((c) => view.columns[c]!.quasi === true));
  if (quasi.size > 3) fail(`${where}: at most 3 quasi-identifier columns over dimensions and filters`);
  if (!Number.isSafeInteger(t.minCell) || (t.minCell as number) < 10 || (t.minCell as number) > 1000) fail(`${where}: minCell ≥ 10`);
  if (!Number.isSafeInteger(t.base) || (t.base as number) < 5 || (t.base as number) > 100) fail(`${where}: base ≥ 5`);
  if ((t.minCell as number) % (t.base as number) !== 0) fail(`${where}: minCell must be a multiple of base`);
  const largest = dims.reduce((n, d) => n * (d.months !== undefined ? 12 : view.columns[d.column]!.values!.length), 1);
  if (!posInt(t.maxCells, 60) || largest > (t.maxCells as number)) fail(`${where}: the largest grid (${largest}) must be ≤ maxCells ≤ 60`);
  // Security review L4: in a deidentified view a personal-category column filters or groups only with a registered domain
  // (generalised values) or as the month column; never with a code prefix.
  const monthColumn = months[0]?.column;
  for (const col of [...filters.map((f) => f.column), ...dims.map((d) => d.column)]) {
    const c = view.columns[col]!;
    if (PERSONAL.includes(c.category) && c.values === undefined && col !== monthColumn) fail(`${where}: personal column ${col} is not generalised (no domain)`);
  }
  for (const f of filters) if (f.op === 'prefix' && PERSONAL.includes(view.columns[f.column]!.category)) fail(`${where}: no code prefix on the personal column ${f.column} (not generalised)`);
  const agg: AggregateTemplate = { mode: 'aggregate', view: t.view as string, title: t.title as string, description: t.description as string, params, filters, dims, metrics, minCell: t.minCell as number, base: t.base as number, maxCells: t.maxCells as number };
  for (const f of filters) checkFilterColumn(agg, view, f.column, `${where}.filters`, false);
  for (const d of dims) checkFilterColumn(agg, view, d.column, `${where}.dims`, false);
  return agg;
}

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object') {
    for (const x of Object.values(v)) deepFreeze(x);
    Object.freeze(v);
  }
  return v;
}

/** The checked, frozen catalog; throws (the connector refuses to start) on anything invalid. */
export function checkCatalog(raw: unknown): Catalog {
  const c = keysOnly(raw, 'catalog', ['revision', 'views', 'templates']);
  if (typeof c.revision !== 'string' || !REVISION.test(c.revision)) fail('catalog: bad revision');
  if (!isObj(c.views) || Object.keys(c.views).length === 0 || Object.keys(c.views).length > 32) fail('catalog: views must have 1–32 entries');
  const views = Object.fromEntries(Object.entries(c.views as Record<string, unknown>).map(([k, v]) => [k, checkView(k, v)]));
  if (!isObj(c.templates) || Object.keys(c.templates).length === 0 || Object.keys(c.templates).length > 32) fail('catalog: templates must have 1–32 entries');
  const templates = Object.fromEntries(Object.entries(c.templates as Record<string, unknown>).map(([k, t]) => [k, checkTemplate(k, t, views)]));
  return deepFreeze({ revision: c.revision as string, views, templates });
}

/** `_meta.guling` of a template's tool (spec 027 design "派生 _meta.guling"). */
export function toolMeta(catalog: Catalog, name: string): {
  kind: 'read'; level: Level; revision: string; fieldLevels?: Record<string, Level>; identifiers?: Record<string, string>; handleParams?: Record<string, string>; aggregate?: AggregateDecl;
} {
  const t = catalog.templates[name]!;
  const view = catalog.views[t.view]!;
  if (t.mode === 'aggregate') {
    const grid = t.dims.map((d) => {
      if (d.months !== undefined) return { key: d.key, months: [...d.months] as [string, string] };
      const collapsing = t.filters.find((f) => f.op === 'eq' && f.column === d.column);
      return { key: d.key, values: [...view.columns[d.column]!.values!], ...(collapsing === undefined ? {} : { collapsedBy: collapsing.param }) };
    });
    const metrics = Object.keys(t.metrics);
    return { kind: 'read', level: 'L1', revision: catalog.revision, aggregate: { cells: 'cells', count: 'n', grid, ...(metrics.length > 0 ? { metrics } : {}), totals: ['total'], minCell: t.minCell, base: t.base } };
  }
  const fieldLevels: Record<string, Level> = {};
  const identifiers: Record<string, string> = {};
  for (const [k, o] of Object.entries(t.output)) {
    const c = view.columns[o.column]!;
    if (c.identifier !== undefined) identifiers[`rows[].${k}`] = c.identifier;
    else fieldLevels[`rows[].${k}`] = c.level;
  }
  fieldLevels.truncated = view.subject === 'person' ? 'L2' : 'L0';
  const handleParams = Object.fromEntries(Object.entries(t.params).filter(([, p]) => p.kind === 'handle').map(([k, p]) => [k, (p as { entity: string }).entity]));
  return {
    kind: 'read',
    level: toolLevel(t, view),
    revision: catalog.revision,
    fieldLevels,
    ...(Object.keys(identifiers).length > 0 ? { identifiers } : {}),
    ...(Object.keys(handleParams).length > 0 ? { handleParams } : {}),
  };
}

/** Expected column grants of a view: `Ln` reads a column iff level ≤ Ln, or (n ≥ 2 and the column is an identifier). */
export function expectedGrants(view: View): Record<'L1' | 'L2' | 'L3', string[]> {
  const out: Record<'L1' | 'L2' | 'L3', string[]> = { L1: [], L2: [], L3: [] };
  for (const role of ['L1', 'L2', 'L3'] as const) {
    for (const [name, c] of Object.entries(view.columns)) if (rank(c.level) <= rank(role) || (rank(role) >= 2 && c.identifier !== undefined)) out[role].push(name);
  }
  return out;
}
