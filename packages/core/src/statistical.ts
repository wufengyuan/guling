// Statistical connectors (spec 027, ADR-0032): the `_meta.guling.aggregate` declaration, the PEP's review of aggregate
// results (complete grid, key names, minimum cell, rounding base), the source-role bound and the instance-class allow
// list. Pure functions; the tool bus (tool-bus.ts) calls them.
/** Same values as tool-policy's DataLevel (repeated: tool-policy imports this module, no cycle). */
type DataLevel = 'L0' | 'L1' | 'L2' | 'L3';

/** One dimension of the cell grid: an enumerated domain (optionally collapsed by an `eq` parameter) or a month range. */
export type AggregateDim = { key: string; values: string[]; collapsedBy?: string } | { key: string; months: [string, string] };

export interface AggregateDecl {
  /** Field path of the cell array. */
  cells: string;
  /** Key of the person count in each cell. */
  count: string;
  grid: AggregateDim[];
  /** Keys of the metrics in each cell (null when the count is suppressed). */
  metrics?: string[];
  /** Field paths of totals (null or a count obeying the same rules). */
  totals?: string[];
  minCell: number;
  base: number;
}

export const REVISION = /^[A-Za-z0-9._-]{1,32}$/;
/** `_meta.guling.errorCode` of a connector result (`ToolFailure(message, code)`). */
export const CONNECTOR_ERROR_CODE = /^[a-z][a-z0-9-]{0,47}$/;
export const SOURCE_ROLES: readonly DataLevel[] = ['L1', 'L2', 'L3'];
/** The PEP never accepts a grid larger than this (the connector's own cap is lower, e.g. 60). */
export const MAX_GRID_CELLS = 500;
export const STATISTICAL_NONPROD_TEXT = '该实例不能访问数据湖';
export const AGGREGATE_REASON = '聚合结果未满足最小格要求';
/**
 * Security review M1: a statistical connector's error text never reaches the model — the bus maps the error code to its
 * own fixed text (the lake connector's codes, docs/04-api/mcp/guling-tools.md); unknown or missing codes are generic.
 */
export const STATISTICAL_ERROR_TEXT: Readonly<Record<string, string>> = {
  'lake-unbound': '本租户未接入数据湖',
  'lake-source-disabled': '数据湖数据源已停用',
  'lake-unavailable': '数据湖暂不可用',
  'lake-scope': '数据湖未配置本人负责范围',
  'lake-narrow': '查询范围过窄，结果不予返回',
  'lake-too-large': '结果过大，请缩小时间范围',
  'lake-budget': '数据湖查询过于频繁，请稍后再试',
  'lake-paused': '过窄查询次数过多，统计查询已暂停一小时',
  'lake-not-found': '未找到患者',
  'lake-invalid': '参数不正确',
};
export const STATISTICAL_ERROR_FALLBACK = '工具暂不可用';
export const statisticalErrorText = (code: string | undefined): string => (code !== undefined && Object.hasOwn(STATISTICAL_ERROR_TEXT, code) ? STATISTICAL_ERROR_TEXT[code]! : STATISTICAL_ERROR_FALLBACK);

const KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const PATH = /^[A-Za-z][A-Za-z0-9_]{0,31}(?:\.[A-Za-z][A-Za-z0-9_]{0,31}){0,3}$/;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DECL_KEYS = new Set(['cells', 'count', 'grid', 'metrics', 'totals', 'minCell', 'base']);
const rank = (l: unknown) => (['L0', 'L1', 'L2', 'L3'] as readonly unknown[]).indexOf(l);
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const intIn = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isSafeInteger(v) && v >= lo && v <= hi;

/** Problem with an `aggregate` declaration, or undefined. `params`: top-level input parameter names (undefined = unknown). */
export function aggregateDeclProblem(agg: unknown, meta: { kind?: unknown; identifiers?: unknown; handleParams?: unknown }, params: readonly string[] | undefined): string | undefined {
  if (!isObject(agg)) return 'aggregate must be an object';
  for (const k of Object.keys(agg)) if (!DECL_KEYS.has(k)) return `aggregate: unknown key ${k}`;
  if (meta.kind !== 'read') return 'aggregate: only for read tools';
  const nonEmpty = (v: unknown) => isObject(v) && Object.keys(v).length > 0;
  if (nonEmpty(meta.identifiers) || nonEmpty(meta.handleParams)) return 'aggregate: not with identifiers or handleParams';
  if (typeof agg.cells !== 'string' || !PATH.test(agg.cells)) return 'aggregate: bad cells path';
  if (typeof agg.count !== 'string' || !KEY.test(agg.count)) return 'aggregate: bad count key';
  if (!Array.isArray(agg.grid) || agg.grid.length < 1 || agg.grid.length > 3) return 'aggregate: grid must have 1–3 dimensions';
  if (params === undefined) return 'aggregate: the input schema is needed to check parameter references';
  const keys: string[] = [agg.count];
  for (const d of agg.grid as unknown[]) {
    if (!isObject(d) || typeof d.key !== 'string' || !KEY.test(d.key)) return 'aggregate: bad grid dimension';
    keys.push(d.key);
    const hasValues = Object.hasOwn(d, 'values');
    const hasMonths = Object.hasOwn(d, 'months');
    if (hasValues === hasMonths) return 'aggregate: a grid dimension has either values or months';
    if (hasValues) {
      for (const k of Object.keys(d)) if (!['key', 'values', 'collapsedBy'].includes(k)) return `aggregate: unknown grid key ${k}`;
      const v = d.values;
      if (!Array.isArray(v) || v.length < 1 || v.length > 64 || !v.every((x) => typeof x === 'string' && x.length >= 1 && x.length <= 64) || new Set(v).size !== v.length) return 'aggregate: values must be 1–64 distinct strings';
      if (d.collapsedBy !== undefined && (typeof d.collapsedBy !== 'string' || !params.includes(d.collapsedBy))) return 'aggregate: collapsedBy names no input parameter';
    } else {
      for (const k of Object.keys(d)) if (!['key', 'months'].includes(k)) return `aggregate: unknown grid key ${k}`;
      const m = d.months;
      if (!Array.isArray(m) || m.length !== 2 || !m.every((p) => typeof p === 'string' && params.includes(p)) || m[0] === m[1]) return 'aggregate: months names no input parameter pair';
    }
  }
  if (agg.metrics !== undefined) {
    if (!Array.isArray(agg.metrics) || agg.metrics.length > 8 || !agg.metrics.every((m) => typeof m === 'string' && KEY.test(m))) return 'aggregate: metrics must be ≤ 8 keys';
    keys.push(...(agg.metrics as string[]));
  }
  if (new Set(keys).size !== keys.length) return 'aggregate: count, metric and dimension keys must be distinct';
  if (agg.totals !== undefined && (!Array.isArray(agg.totals) || agg.totals.length > 4 || !agg.totals.every((t) => typeof t === 'string' && PATH.test(t)))) return 'aggregate: totals must be ≤ 4 paths';
  if (!intIn(agg.minCell, 10, 1000)) return 'aggregate: minCell must be an integer 10–1000';
  if (!intIn(agg.base, 5, 100)) return 'aggregate: base must be an integer 5–100';
  if ((agg.minCell as number) % (agg.base as number) !== 0) return 'aggregate: minCell must be a multiple of base';
  return undefined;
}

/** Statistical connector intake (spec 027 AC8): L1 tools must aggregate; L0 tools only from the deployment's list. */
export function statisticalIntakeProblem(tool: string, meta: unknown, reg: { statistical?: boolean; l0Tools?: readonly string[] }): string | undefined {
  if (reg.statistical !== true || !isObject(meta)) return undefined;
  // Security re-review: statistical connectors are read-only (a write tool would bypass the aggregate review entirely).
  if (meta.kind !== 'read') return 'statistical-not-read';
  if (meta.level === 'L1' && meta.aggregate === undefined) return 'statistical-without-aggregate';
  if (meta.level === 'L0' && !(reg.l0Tools ?? []).includes(tool)) return 'statistical-l0-not-allowed';
  return undefined;
}

/**
 * Spec 027 AC17 (security revision M9): statistical connectors only in personal, production space and executor
 * instances. Anything missing or unknown is false; an unknown evaluation flag counts as an evaluation instance.
 */
export function statisticalAllowed(s: { instanceClass?: string | null; trial?: boolean; evaluation?: boolean }): boolean {
  if (s.instanceClass === 'personal' || s.instanceClass === 'executor') return true;
  return s.instanceClass === 'space' && s.trial === false && s.evaluation === false;
}

/** The source role a statistical connector reported must be L1–L3 and ≤ max(L1, the allowed level). */
export function sourceRoleProblem(sourceRole: unknown, level: DataLevel): string | undefined {
  if (!(SOURCE_ROLES as readonly unknown[]).includes(sourceRole)) return 'source-role-missing';
  return rank(sourceRole) > Math.max(1, rank(level)) ? 'source-role-above-level' : undefined;
}

const monthIndex = (v: unknown): number | undefined => {
  const m = typeof v === 'string' ? MONTH.exec(v) : null;
  return m === null ? undefined : Number(m[1]) * 12 + Number(m[2]) - 1;
};

function at(value: unknown, path: string): unknown {
  let node = value;
  for (const k of path.split('.')) {
    if (!isObject(node) || !Object.hasOwn(node, k)) return undefined;
    node = node[k];
  }
  return node;
}

const bad = (problem: string) => ({ ok: false as const, problem });
/**
 * Security review H1: the result holds exactly the declared paths — at the top level only the first segments of `cells`
 * and `totals`, and at every intermediate level only the next segments (no side channel next to the grid).
 */
function shapeProblem(structured: unknown, d: AggregateDecl): string | undefined {
  const paths = [d.cells, ...(d.totals ?? [])].map((p) => p.split('.'));
  const walk = (node: unknown, depth: number, prefix: string[]): string | undefined => {
    const below = paths.filter((p) => p.length > depth && prefix.every((seg, i) => p[i] === seg));
    if (below.length === 0) return undefined;
    if (!isObject(node)) return 'shape';
    const allowed = new Set(below.map((p) => p[depth]!));
    if (Object.keys(node).some((k) => !allowed.has(k))) return 'extra-key';
    for (const k of allowed) {
      const deeper = below.filter((p) => p[depth] === k && p.length > depth + 1);
      if (deeper.length > 0) {
        const r = walk(node[k], depth + 1, [...prefix, k]);
        if (r !== undefined) return r;
      }
    }
    return undefined;
  };
  return walk(structured, 0, []);
}

const oneDecimal = (v: number) => Math.round(v * 10) / 10 === v;
const countOk = (n: unknown, d: AggregateDecl) => n === null || (typeof n === 'number' && Number.isSafeInteger(n) && n >= d.minCell && n % d.base === 0);

/**
 * PEP review of an aggregate result (spec 027 AC8), before redaction: the exact grid for these arguments, the cell keys,
 * counts null or ≥ minCell and a multiple of base, metrics null with a null count, totals likewise.
 */
export function checkAggregate(structured: unknown, d: AggregateDecl, args: Record<string, unknown>): { ok: true; cells: number; nullCells: number } | { ok: false; problem: string } {
  // Domains for these arguments.
  const domains: string[][] = [];
  for (const dim of d.grid) {
    if ('months' in dim) {
      const from = monthIndex(args[dim.months[0]]);
      const to = monthIndex(args[dim.months[1]]);
      if (from === undefined || to === undefined || to < from || to - from >= 12) return bad('month-range');
      domains.push(Array.from({ length: to - from + 1 }, (_, i) => `${Math.floor((from + i) / 12)}-${String(((from + i) % 12) + 1).padStart(2, '0')}`));
    } else {
      const p = dim.collapsedBy === undefined ? undefined : args[dim.collapsedBy];
      if (p !== undefined && p !== null && p !== '') {
        if (typeof p !== 'string' || !dim.values.includes(p)) return bad('collapsed-value');
        domains.push([p]);
      } else domains.push(dim.values);
    }
  }
  const shape = shapeProblem(structured, d);
  if (shape !== undefined) return bad(shape);
  const expected = domains.reduce((n, v) => n * v.length, 1);
  if (expected > MAX_GRID_CELLS) return bad('grid-too-large');
  const cells = at(structured, d.cells);
  if (!Array.isArray(cells) || cells.length !== expected) return bad('cell-count');
  const allowed = new Set([...d.grid.map((g) => g.key), d.count, ...(d.metrics ?? [])]);
  const seen = new Set<string>();
  let nullCells = 0;
  for (const cell of cells as unknown[]) {
    if (!isObject(cell)) return bad('cell-shape');
    const keys = Object.keys(cell);
    if (keys.length !== allowed.size || !keys.every((k) => allowed.has(k))) return bad('cell-keys');
    const combo: string[] = [];
    for (let i = 0; i < d.grid.length; i++) {
      const v = cell[d.grid[i]!.key];
      if (typeof v !== 'string' || !domains[i]!.includes(v)) return bad('dimension-value');
      combo.push(v);
    }
    const id = JSON.stringify(combo);
    if (seen.has(id)) return bad('duplicate-cell');
    seen.add(id);
    const n = cell[d.count];
    if (!countOk(n, d)) return bad('count');
    for (const m of d.metrics ?? []) {
      const v = cell[m];
      if (n === null ? v !== null : !(v === null || (typeof v === 'number' && Number.isFinite(v) && oneDecimal(v)))) return bad('metric');
    }
    if (n === null) nullCells++;
  }
  for (const t of d.totals ?? []) if (!countOk(at(structured, t), d)) return bad('total');
  return { ok: true, cells: cells.length, nullCells };
}
