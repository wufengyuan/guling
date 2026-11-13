// Static checks on SQL migrations (AC3 of spec 002): every column of every created table carries a
// `L<0-3> 加密:<是|否>` comment in the same migration.

const CONSTRAINT_START = /^(primary|unique|foreign|check|constraint|exclude)\b/i;

/** Columns declared in `create table` statements, as `table.column`. */
export function declaredColumns(sql: string): string[] {
  const out: string[] = [];
  for (const m of sql.matchAll(/create table\s+(?:if not exists\s+)?([a-z_][a-z0-9_]*)\s*\(([\s\S]*?)\n\);/gi)) {
    const table = m[1]!;
    for (const raw of m[2]!.split('\n')) {
      const line = raw.trim().replace(/,$/, '');
      if (line === '' || line.startsWith('--') || CONSTRAINT_START.test(line)) continue;
      const col = /^([a-z_][a-z0-9_]*)\s+/i.exec(line)?.[1];
      if (col) out.push(`${table}.${col}`);
    }
  }
  return out;
}

/** Column comments that follow the data-level convention, as `table.column`. */
export function classifiedColumns(sql: string): Set<string> {
  const out = new Set<string>();
  for (const m of sql.matchAll(/comment on column\s+([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\s+is\s+'(L[0-3] 加密:(?:是|否) [^']+)'/gi)) {
    out.add(`${m[1]}.${m[2]}`);
  }
  return out;
}

export function unclassifiedColumns(sql: string): string[] {
  const classified = classifiedColumns(sql);
  return declaredColumns(sql).filter((c) => !classified.has(c));
}
