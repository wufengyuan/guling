// Template compiler (spec 027 design "模板编译"), pure: SQL only from regex-checked, quoted catalog identifiers, the
// template's fixed operators and order, and `$n` placeholders. No argument ever becomes SQL text.
import { createHash } from 'node:crypto';
import { rank, type AggregateTemplate, type Catalog, type Level, type RowsTemplate, type View } from './catalog.ts';
import { lakeFailure } from './errors.ts';

export interface Compiled {
  sql: string;
  values: unknown[];
}

const IDENT = /^[a-z][a-z0-9_]{0,62}$/;
export const SCHEMA = /^svc_[a-z0-9_]{1,40}$/;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** A quoted identifier, re-checked here (the catalog checked it at start). */
export function q(ident: string): string {
  if (!IDENT.test(ident)) throw new Error('identifier rejected');
  return `"${ident}"`;
}

function relation(schema: string, view: string): string {
  if (!SCHEMA.test(schema)) throw new Error('schema rejected');
  return `${q(schema)}.${q(view)}`;
}

const present = (v: unknown) => v !== undefined && v !== null && v !== '';

function monthIndex(v: unknown): number {
  const m = typeof v === 'string' ? MONTH.exec(v) : null;
  if (m === null) throw lakeFailure('lake-invalid');
  return Number(m[1]) * 12 + Number(m[2]) - 1;
}
const pad = (n: number) => String(n).padStart(2, '0');
const firstDay = (i: number) => `${Math.floor(i / 12)}-${pad((i % 12) + 1)}-01`;
const lastDay = (i: number) => {
  const y = Math.floor(i / 12);
  const m = i % 12;
  return `${y}-${pad(m + 1)}-${pad(new Date(Date.UTC(y, m + 1, 0)).getUTCDate())}`;
};

/** The months of a template's range (≤ 12, from ≤ to), or undefined when it has none. */
export function monthsOf(t: RowsTemplate | AggregateTemplate, args: Record<string, unknown>): string[] | undefined {
  const gte = t.filters.find((f) => f.op === 'gte' && t.params[f.param]?.kind === 'month');
  const lte = t.filters.find((f) => f.op === 'lte' && t.params[f.param]?.kind === 'month');
  if (gte === undefined || lte === undefined) return undefined;
  const from = monthIndex(args[gte.param]);
  const to = monthIndex(args[lte.param]);
  if (to < from) throw lakeFailure('lake-invalid');
  if (to - from >= 12) throw lakeFailure('lake-too-large');
  return Array.from({ length: to - from + 1 }, (_, i) => firstDay(from + i).slice(0, 7));
}

function where(t: RowsTemplate | AggregateTemplate, args: Record<string, unknown>, values: unknown[]): string[] {
  monthsOf(t, args);
  const out: string[] = [];
  for (const f of t.filters) {
    const v = args[f.param];
    if (!present(v)) continue;
    const p = t.params[f.param]!;
    if (p.kind === 'month') {
      values.push(f.op === 'gte' ? firstDay(monthIndex(v)) : lastDay(monthIndex(v)));
      out.push(`${q(f.column)} ${f.op === 'gte' ? '>=' : '<='} $${values.length}::date`);
    } else if (f.op === 'prefix') {
      values.push(String(v));
      out.push(`${q(f.column)} like $${values.length} || '%'`);
    } else {
      values.push(String(v));
      out.push(`${q(f.column)} = $${values.length}`);
    }
  }
  return out;
}

/** Spec 011 / 027: the synthetic care team of a member (first byte of SHA-256 mod 3; a registered non-cryptographic use). */
export function careTeam(tenantId: string, memberId: string): number {
  return createHash('sha256').update(`${tenantId}:${memberId}`).digest()[0]! % 3;
}

/** Whether a rows template's output column is projected at the visible level (identifiers only from L2). */
export function projected(view: View, column: string, visible: Level): boolean {
  const c = view.columns[column]!;
  return c.identifier !== undefined ? rank(visible) >= 2 : rank(c.level) <= rank(visible);
}

/** Output keys are camelCase; SQL aliases are their snake_case form (identifiers stay lower case). */
export function snake(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

export function compileRows(catalog: Catalog, name: string, schema: string, args: Record<string, unknown>, opts: { visible: Level; scope: { column: string; team: number } | null }): Compiled {
  const t = catalog.templates[name] as RowsTemplate;
  const view = catalog.views[t.view]!;
  const values: unknown[] = [];
  const proj = Object.entries(t.output).map(([k, o]) => (projected(view, o.column, opts.visible) ? `${q(o.column)} as ${q(snake(k))}` : `null as ${q(snake(k))}`));
  const conds = where(t, args, values);
  if (opts.scope !== null) {
    values.push(opts.scope.team);
    conds.push(`${q(opts.scope.column)} = $${values.length}`);
  }
  const order = t.orderBy.map((o) => {
    const [col, dir] = o.split(' ');
    return `${q(col!)}${dir === 'desc' ? ' desc' : ''}`;
  });
  const filter = conds.length > 0 ? ` where ${conds.join(' and ')}` : '';
  return { sql: `select ${proj.join(', ')} from ${relation(schema, t.view)}${filter} order by ${order.join(', ')} limit ${t.maxRows + 1}`, values };
}

export function compileAggregate(catalog: Catalog, name: string, schema: string, args: Record<string, unknown>): { cells: Compiled; population: Compiled; universe: Compiled } {
  const t = catalog.templates[name] as AggregateTemplate;
  const view = catalog.views[t.view]!;
  const unit = q(view.unit!);
  const from = relation(schema, t.view);
  const cellValues: unknown[] = [];
  const conds = where(t, args, cellValues);
  const dims = t.dims.map((d, i) => `${d.months !== undefined ? `to_char(${q(d.column)}, 'YYYY-MM')` : `${q(d.column)}::text`} as "d${i}"`);
  const metrics = Object.values(t.metrics).map((m, i) => {
    cellValues.push(m.topCode);
    return `avg(least(${q(m.column)}, $${cellValues.length}))::float8 as "m${i}"`;
  });
  const filter = conds.length > 0 ? ` where ${conds.join(' and ')}` : '';
  const groups = t.dims.map((_, i) => String(i + 1)).join(', ');
  const cells = { sql: `select ${[...dims, `count(distinct ${unit})::integer as "n"`, ...metrics].join(', ')} from ${from}${filter} group by ${groups}`, values: cellValues };
  const popValues: unknown[] = [];
  const popConds = where(t, args, popValues);
  const population = { sql: `select count(distinct ${unit})::integer as "n" from ${from}${popConds.length > 0 ? ` where ${popConds.join(' and ')}` : ''}`, values: popValues };
  // Security review L2: the complement's universe is the same month range with no other filter.
  const uniValues: unknown[] = [];
  const uniConds = where({ ...t, filters: t.filters.filter((f) => t.params[f.param]?.kind === 'month') }, args, uniValues);
  const universe = { sql: `select count(distinct ${unit})::integer as "n" from ${from}${uniConds.length > 0 ? ` where ${uniConds.join(' and ')}` : ''}`, values: uniValues };
  return { cells, population, universe };
}
