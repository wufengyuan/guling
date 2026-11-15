// Effective privileges of a role over the public schema (spec 019 AC9): column-level SELECT / INSERT / UPDATE, table-level
// DELETE / TRUNCATE / REFERENCES / TRIGGER, and EXECUTE on every SECURITY DEFINER function. Computed by the owner with
// has_*_privilege, so table grants, column grants and PUBLIC grants are all accounted for.
import type { Database } from '../src/index.ts';

export type ColumnSpec = '*' | readonly string[] | { except: readonly string[] };
export interface TableSpec {
  select?: ColumnSpec;
  insert?: ColumnSpec;
  update?: ColumnSpec;
  delete?: true;
}
export interface Matrix {
  tables: Record<string, TableSpec>;
  execute: readonly string[];
}

export async function columnsOf(db: Database): Promise<Map<string, string[]>> {
  const { rows } = await db.withOwner((tx) =>
    tx.query<{ t: string; c: string }>(
      `select c.relname as t, a.attname as c from pg_class c join pg_namespace n on n.oid = c.relnamespace
         join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
        where n.nspname = 'public' and c.relkind in ('r', 'p', 'v') order by c.relname, a.attnum`,
    ),
  );
  const out = new Map<string, string[]>();
  for (const r of rows) out.set(r.t, [...(out.get(r.t) ?? []), r.c]);
  return out;
}

/** Every privilege `role` effectively holds, as `select:table.column`, `delete:table`, `execute:function`. */
export async function effectivePrivileges(db: Database, role: string): Promise<Set<string>> {
  const out = new Set<string>();
  await db.withOwner(async (tx) => {
    const cols = await tx.query<{ t: string; c: string; s: boolean; i: boolean; u: boolean }>(
      `select c.relname as t, a.attname as c,
              has_column_privilege($1, c.oid, a.attnum, 'SELECT') as s,
              has_column_privilege($1, c.oid, a.attnum, 'INSERT') as i,
              has_column_privilege($1, c.oid, a.attnum, 'UPDATE') as u
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
         join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
        where n.nspname = 'public' and c.relkind in ('r', 'p', 'v')`,
      [role],
    );
    for (const r of cols.rows) {
      if (r.s) out.add(`select:${r.t}.${r.c}`);
      if (r.i) out.add(`insert:${r.t}.${r.c}`);
      if (r.u) out.add(`update:${r.t}.${r.c}`);
    }
    const tables = await tx.query<{ t: string; d: boolean; tr: boolean; rf: boolean; tg: boolean }>(
      `select c.relname as t, has_table_privilege($1, c.oid, 'DELETE') as d, has_table_privilege($1, c.oid, 'TRUNCATE') as tr,
              has_table_privilege($1, c.oid, 'REFERENCES') as rf, has_table_privilege($1, c.oid, 'TRIGGER') as tg
         from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('r', 'p', 'v')`,
      [role],
    );
    for (const r of tables.rows) {
      if (r.d) out.add(`delete:${r.t}`);
      if (r.tr) out.add(`truncate:${r.t}`);
      if (r.rf) out.add(`references:${r.t}`);
      if (r.tg) out.add(`trigger:${r.t}`);
    }
    const fns = await tx.query<{ f: string }>(
      `select p.proname as f from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prosecdef and has_function_privilege($1, p.oid, 'EXECUTE')`,
      [role],
    );
    for (const r of fns.rows) out.add(`execute:${r.f}`);
  });
  return out;
}

/** Plaintext columns migration 0020 drops (spec 020): a matrix may name them; absent afterwards, they are skipped. */
export const DROPPED_BY_0020 = new Set([
  'sessions.title',
  'session_events.payload',
  'approvals.title',
  'approvals.question',
  'approvals.options',
  'approvals.answer',
  'tool_writes.args',
  'tool_writes.result',
  'space_grants.reason',
  'break_glass.reason',
  'break_glass.review_note',
  'entity_handles.sealed',
]);

export function expand(matrix: Matrix, columns: Map<string, string[]>): Set<string> {
  const out = new Set<string>();
  const pick = (table: string, spec: ColumnSpec): string[] => {
    const all = columns.get(table);
    if (all === undefined) throw new Error(`unknown table ${table}`);
    const known = (c: string) => all.includes(c) || DROPPED_BY_0020.has(`${table}.${c}`);
    if (spec === '*') return all;
    if ('except' in spec) {
      for (const c of spec.except) if (!known(c)) throw new Error(`unknown column ${table}.${c}`);
      return all.filter((c) => !spec.except.includes(c));
    }
    for (const c of spec) if (!known(c)) throw new Error(`unknown column ${table}.${c}`);
    return spec.filter((c) => all.includes(c));
  };
  for (const [table, spec] of Object.entries(matrix.tables)) {
    for (const priv of ['select', 'insert', 'update'] as const) {
      const s = spec[priv];
      if (s !== undefined) for (const c of pick(table, s)) out.add(`${priv}:${table}.${c}`);
    }
    if (spec.delete) out.add(`delete:${table}`);
  }
  for (const f of matrix.execute) out.add(`execute:${f}`);
  return out;
}

export function diff(actual: Set<string>, expected: Set<string>): { extra: string[]; missing: string[] } {
  return { extra: [...actual].filter((p) => !expected.has(p)).toSorted(), missing: [...expected].filter((p) => !actual.has(p)).toSorted() };
}
