// PostgreSQL access of the lake connector (spec 027 AC1, security review M6): every query runs in a `begin read only`
// transaction that first sets — and reads back — the statement timeout, read-only mode, search path and idle timeout;
// a mismatch (a pool or proxy dropping SET LOCAL) rolls back and refuses. Pools per (source × role), max 2, connect
// ≤ 2 s; the whole call ≤ 8 s; timeouts and connection errors destroy the connection. Database errors are never echoed.
import type { PoolConfig } from 'pg';
import type { LakeSource } from './bindings.ts';
import { lakeFailure } from './errors.ts';

export type Role = 'L1' | 'L2' | 'L3';
export interface Statement {
  sql: string;
  values: unknown[];
}
export type Row = Record<string, unknown>;

/** What the grant self-check reads as one role (spec 027 AC4); compared with the catalog in grants.ts. */
export interface GrantFacts {
  superuser: boolean;
  bypassRls: boolean;
  memberships: number;
  dbCreate: boolean;
  dbTemp: boolean;
  /** Catalog views with any of INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER. */
  writableViews: string[];
  schemaCreate: boolean;
  /** Schemas other than the source's, pg_catalog and information_schema with USAGE. */
  otherSchemas: string[];
  /** Installed among dblink, postgres_fdw, file_fdw. */
  extensions: string[];
  /** Every column of the catalog's views as the database has it. */
  columns: { view: string; column: string; select: boolean }[];
}

export interface LakeDriver {
  query(source: LakeSource, role: Role, statements: Statement[]): Promise<Row[][]>;
  grantFacts(source: LakeSource, role: Role, views: readonly string[]): Promise<GrantFacts>;
}

export interface ClientLike {
  query(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>;
  release(destroy?: boolean): void;
}
export interface PoolLike {
  connect(): Promise<ClientLike>;
}

export const SESSION_SETTINGS = ['set local statement_timeout = \'5s\'', 'set local idle_in_transaction_session_timeout = \'10s\'', 'set local transaction_read_only = on', 'set local search_path = pg_catalog'] as const;
const READ_BACK = "select current_setting('statement_timeout') as st, current_setting('transaction_read_only') as ro, current_setting('search_path') as sp, current_setting('idle_in_transaction_session_timeout') as it";
const EXPECTED = { st: '5s', ro: 'on', sp: 'pg_catalog', it: '10s' };
export const TOTAL_TIMEOUT_MS = 8_000;

class SettingsMismatch extends Error {}
class Timeout extends Error {}

/**
 * Pool options of one (source × role). Non-synthetic sources need TLS 1.3 with the host name checked — without it the
 * source is not enabled (this throws; the self-check then keeps the source disabled).
 */
export function poolConfig(source: LakeSource, user: string, password: string, readFile: (path: string) => string): PoolConfig {
  if (!source.synthetic && source.tls === null) throw new Error(`lake source ${source.name}: TLS is required`);
  return {
    host: source.host,
    port: source.port,
    database: source.database,
    user,
    password,
    max: 2,
    connectionTimeoutMillis: 2_000,
    idleTimeoutMillis: 30_000,
    application_name: 'guling-lake',
    ...(source.tls === null ? {} : { ssl: { ca: readFile(source.tls.caFile), servername: source.tls.servername, rejectUnauthorized: true, minVersion: 'TLSv1.3' as const } }),
  };
}

export class PgLakeDriver implements LakeDriver {
  private readonly pool: (source: LakeSource, role: Role) => PoolLike;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly timeoutMs: number;
  constructor(deps: { pool: (source: LakeSource, role: Role) => PoolLike; log?: (e: Record<string, unknown>) => void; timeoutMs?: number }) {
    this.pool = deps.pool;
    this.log = deps.log ?? (() => undefined);
    this.timeoutMs = deps.timeoutMs ?? TOTAL_TIMEOUT_MS;
  }

  /** One read-only transaction with checked session settings; `run` gets the client. */
  private async inSession<T>(source: LakeSource, role: Role, run: (c: ClientLike) => Promise<T>): Promise<T> {
    let client: ClientLike | undefined;
    let timer: NodeJS.Timeout | undefined;
    let destroy = false;
    let settled = false;
    const work = (async () => {
      const c = await this.pool(source, role).connect();
      // The call already timed out while connecting: never use (or keep) this connection.
      if (settled) {
        c.release(true);
        throw new Timeout();
      }
      client = c;
      await client.query('begin read only');
      for (const s of SESSION_SETTINGS) await client.query(s);
      const got = (await client.query(READ_BACK)).rows[0] ?? {};
      if (got.st !== EXPECTED.st || got.ro !== EXPECTED.ro || got.sp !== EXPECTED.sp || got.it !== EXPECTED.it) throw new SettingsMismatch();
      const out = await run(client);
      await client.query('commit');
      return out;
    })();
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Timeout()), this.timeoutMs)))]);
    } catch (error) {
      destroy = true;
      if (error instanceof SettingsMismatch) this.log({ level: 'alert', event: 'lake.session-settings', source: source.name, role });
      else this.log({ level: 'warn', event: 'lake.query', source: source.name, role, outcome: error instanceof Timeout ? 'timeout' : 'error' });
      // Roll back when the connection is still usable; it is destroyed either way.
      if (client !== undefined && !(error instanceof Timeout)) await client.query('rollback').catch(() => undefined);
      work.catch(() => undefined);
      // `reason` lets the grant self-check tell a settings mismatch from a failed connection (never shown to callers).
      throw Object.assign(lakeFailure('lake-unavailable'), { reason: error instanceof SettingsMismatch ? 'session-settings' : 'connect' });
    } finally {
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (client !== undefined) client.release(destroy);
    }
  }

  async query(source: LakeSource, role: Role, statements: Statement[]): Promise<Row[][]> {
    return this.inSession(source, role, async (c) => {
      const out: Row[][] = [];
      for (const s of statements) out.push((await c.query(s.sql, s.values)).rows);
      return out;
    });
  }

  async grantFacts(source: LakeSource, role: Role, views: readonly string[]): Promise<GrantFacts> {
    return this.inSession(source, role, async (c) => {
      const self = (await c.query('select rolsuper, rolbypassrls from pg_catalog.pg_roles where rolname = current_user')).rows[0] ?? {};
      const members = (await c.query('select count(*)::integer as n from pg_catalog.pg_auth_members m join pg_catalog.pg_roles r on r.oid = m.member where r.rolname = current_user')).rows[0] ?? {};
      const db = (await c.query("select has_database_privilege(current_database(), 'CREATE') as c, has_database_privilege(current_database(), 'TEMP') as t")).rows[0] ?? {};
      const writable = (await c.query(
        "select v as view from unnest($2::text[]) v where has_table_privilege(pg_catalog.format('%I.%I', $1::text, v), 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')",
        [source.schema, views],
      ).catch(() => ({ rows: views.map((v) => ({ view: v })) }))).rows;
      const schemaCreate = (await c.query("select coalesce(has_schema_privilege($1::text, 'CREATE'), true) as c", [source.schema])).rows[0]?.c !== false;
      const others = (await c.query(
        "select nspname from pg_catalog.pg_namespace where nspname <> $1 and nspname not in ('pg_catalog', 'information_schema') and nspname not like 'pg_toast%' and nspname not like 'pg_temp_%' and has_schema_privilege(oid, 'USAGE')",
        [source.schema],
      )).rows;
      const ext = (await c.query("select extname from pg_catalog.pg_extension where extname in ('dblink', 'postgres_fdw', 'file_fdw')")).rows;
      const cols = (await c.query(
        "select c.relname as view, a.attname as column, has_column_privilege(c.oid, a.attnum, 'SELECT') as select from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace join pg_catalog.pg_attribute a on a.attrelid = c.oid where n.nspname = $1 and c.relname = any($2::text[]) and a.attnum > 0 and not a.attisdropped",
        [source.schema, views],
      )).rows;
      return {
        superuser: self.rolsuper !== false,
        bypassRls: self.rolbypassrls !== false,
        memberships: typeof members.n === 'number' ? members.n : 1,
        dbCreate: db.c !== false,
        dbTemp: db.t !== false,
        writableViews: writable.map((r) => String(r.view)),
        schemaCreate,
        otherSchemas: others.map((r) => String(r.nspname)),
        extensions: ext.map((r) => String(r.extname)),
        columns: cols.map((r) => ({ view: String(r.view), column: String(r.column), select: r.select === true })),
      };
    });
  }
}
