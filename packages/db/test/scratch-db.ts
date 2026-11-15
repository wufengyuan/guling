// Throw-away databases for the tests that need the backfill window (spec 020: migration 0019 applied, 0020 not yet):
// `guling_t<8 hex>` in the compose PostgreSQL, reachable only by the owner from dev-ports (pg_hba). The roles are
// cluster-wide; the scratch database gets the same extensions and migrations as `guling`, up to `to`. Dropped by `drop()`.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { Database, migrate, MIGRATIONS_DIR } from '../src/index.ts';
import { localDbConfig, type ServiceRole } from '../src/local.ts';

export interface ScratchDb {
  name: string;
  /** Owner connection (owner pool + app pool both as owner). */
  owner: Database;
  /** A service role (or guling_backfill) through the owner login with `role=…`: its grants and RLS apply. */
  as(role: ServiceRole | 'guling_backfill'): Database;
  migrateTo(version?: string, log?: (e: Record<string, unknown>) => void): Promise<string[]>;
  drop(): Promise<void>;
}

function withDb(url: string, name: string, role?: string): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  u.searchParams.delete('options');
  if (role !== undefined) u.searchParams.set('options', `-c role=${role}`);
  return u.toString();
}

export async function scratchDb(to = '0019'): Promise<ScratchDb> {
  const ownerUrl = localDbConfig().ownerUrl!;
  const name = `guling_t${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ownerUrl });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  const url = withDb(ownerUrl, name);
  const owner = new Database({ appUrl: url, ownerUrl: url, maxConnections: 2 });
  await owner.withOwner(async (tx) => {
    await tx.query('create extension if not exists vector');
    await tx.query('create extension if not exists pgcrypto');
  });
  const opened: Database[] = [owner];
  const s: ScratchDb = {
    name,
    owner,
    as(role) {
      const d = new Database({ appUrl: withDb(ownerUrl, name, role), maxConnections: 2 });
      opened.push(d);
      return d;
    },
    migrateTo: (version, log) => migrate(owner, MIGRATIONS_DIR, version, log),
    async drop() {
      await Promise.all(opened.map((d) => d.close().catch(() => undefined)));
      const c = new pg.Client({ connectionString: ownerUrl });
      await c.connect();
      try {
        await c.query(`drop database if exists ${name} with (force)`);
        // 0019 in a scratch database recreates the cluster-wide guling_backfill; drop it again when no database still
        // holds privileges for it (the main database after 0020). Another scratch database alive: kept (harmless, NOLOGIN).
        const main = await c.query("select 1 from pg_catalog.pg_proc where proname = 'backfill_audit'");
        if (main.rows.length === 0) await c.query('drop role if exists guling_backfill').catch(() => undefined);
      } finally {
        await c.end();
      }
    },
  };
  await s.migrateTo(to);
  return s;
}
