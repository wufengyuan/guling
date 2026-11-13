import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Database } from './pool.ts';

export const MIGRATIONS_DIR = resolve(import.meta.dirname, '../migrations');

export interface Migration {
  version: string;
  file: string;
  sql: string;
  checksum: string;
}

export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .toSorted()
    .map((file) => {
      const sql = readFileSync(join(dir, file), 'utf8');
      return { version: file.slice(0, 4), file, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    });
}

/** Hash over all migration files; the generated data dictionary records it (docs-gate compares). */
export function migrationsHash(dir = MIGRATIONS_DIR): string {
  const h = createHash('sha256');
  for (const m of loadMigrations(dir)) h.update(`${m.file}:${m.checksum}\n`);
  return h.digest('hex');
}

/** Applies pending migrations in order (forward only). A changed applied migration is an error. */
export async function migrate(db: Database, dir = MIGRATIONS_DIR): Promise<string[]> {
  const applied: string[] = [];
  await db.withOwner(async (tx) => {
    await tx.query('create table if not exists schema_migrations (version text primary key, file text not null, checksum text not null, applied_at timestamptz not null default now())');
    await tx.query('lock table schema_migrations in exclusive mode');
    const { rows } = await tx.query<{ version: string; checksum: string }>('select version, checksum from schema_migrations');
    const done = new Map(rows.map((r) => [r.version, r.checksum]));
    for (const m of loadMigrations(dir)) {
      const previous = done.get(m.version);
      if (previous !== undefined) {
        if (previous !== m.checksum) throw new Error(`migration ${m.file} was modified after being applied`);
        continue;
      }
      await tx.query(m.sql);
      await tx.query('insert into schema_migrations (version, file, checksum) values ($1, $2, $3)', [m.version, m.file, m.checksum]);
      applied.push(m.file);
    }
  });
  return applied;
}
