import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Database, Tx } from './pool.ts';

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

/**
 * Applies pending migrations in order (forward only), up to and including `to` when given (spec 020: `--to 0019`
 * before the backfill, then 0020). A changed applied migration is an error.
 */
export async function migrate(db: Database, dir = MIGRATIONS_DIR, to?: string, log: (e: Record<string, unknown>) => void = (e) => console.error(JSON.stringify(e))): Promise<string[]> {
  if (to !== undefined && !/^\d{4}$/.test(to)) throw new Error('migrate --to: expected a four-digit version');
  if (to !== undefined && !loadMigrations(dir).some((m) => m.version === to)) throw new Error(`migrate --to: unknown version ${to}`);
  const applied: string[] = [];
  // A migration's WARNING is an operator alert (e.g. 0020 leaving guling_backfill NOLOGIN because another database
  // still holds privileges for it); the pg client drops notices unless someone listens.
  const onNotice = (n: { severity?: string; message?: string }) => {
    if (n.severity === 'WARNING') log({ level: 'alert', event: 'migrate.warning', message: String(n.message ?? '').slice(0, 300) });
  };
  await db.withOwner(async (tx) => {
    const notices = tx as Partial<Pick<NodeJS.EventEmitter, 'on' | 'off'>>;
    notices.on?.('notice', onNotice);
    try {
      await apply(tx);
    } finally {
      notices.off?.('notice', onNotice);
    }
  });
  return applied;

  async function apply(tx: Tx): Promise<void> {
    await tx.query('create table if not exists schema_migrations (version text primary key, file text not null, checksum text not null, applied_at timestamptz not null default now())');
    await tx.query('lock table schema_migrations in exclusive mode');
    const { rows } = await tx.query<{ version: string; checksum: string }>('select version, checksum from schema_migrations');
    const done = new Map(rows.map((r) => [r.version, r.checksum]));
    for (const m of loadMigrations(dir)) {
      const previous = done.get(m.version);
      if (to !== undefined && m.version > to) break;
      if (previous !== undefined) {
        if (previous !== m.checksum) throw new Error(`migration ${m.file} was modified after being applied`);
        continue;
      }
      await tx.query(m.sql);
      await tx.query('insert into schema_migrations (version, file, checksum) values ($1, $2, $3)', [m.version, m.file, m.checksum]);
      applied.push(m.file);
    }
  }
}
