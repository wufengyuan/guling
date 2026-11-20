import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';

export interface DbConfig {
  /** Connection string of the application role (guling_app, subject to RLS). */
  appUrl: string;
  /** Connection string of the owner role; used only for migrations and bootstrap. */
  ownerUrl?: string;
  maxConnections?: number;
  /**
   * Spec 019: the service role's current password, asked for every new connection (OpenBao static role, cached by the
   * secrets client). When set, any password in `appUrl` is ignored.
   */
  password?: () => Promise<string>;
  /** Called once when a new connection fails authentication (28P01, the password rotated): re-read, then retry once. */
  onAuthFailure?: () => Promise<unknown>;
}

/** A client bound to one transaction. Repositories accept only this, never a raw pool. */
export interface Tx {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

/** host / port / user / database of a `postgres://user@host:port/db` URL (no password: it comes from a function). */
function urlFields(url: string): { host: string; port: number; user: string; database: string } {
  const u = new URL(url);
  if (u.password !== '') throw new Error('a database URL with a password source must not carry a password');
  return { host: u.hostname, port: Number(u.port || 5432), user: decodeURIComponent(u.username), database: decodeURIComponent(u.pathname.slice(1)) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The open tenant transaction of the current async context (ADR-0016). */
interface Ambient {
  tenantId: string;
  /** Spec 043 AC8: the member context of an `inMember` transaction (`app.member_id`, `set local`). */
  memberId?: string;
  client: Tx;
  open: boolean;
  /** Joined calls run one at a time: savepoints on one connection cannot interleave. */
  tail: Promise<unknown>;
  /** True inside a joined call's callback: a nested database call there would wait on itself, so it is refused. */
  inJoin: boolean;
}

export class Database {
  readonly app: pg.Pool;
  readonly owner: pg.Pool | undefined;
  private readonly ambient = new AsyncLocalStorage<Ambient>();
  private readonly onAuthFailure: (() => Promise<unknown>) | undefined;

  /**
   * A dedicated application connection (session-level locks): goes through the same 28P01 re-read as transactions
   * (spec 019 security review L3). The caller releases it.
   */
  appClient(): Promise<pg.PoolClient> {
    return this.connect(this.app);
  }

  /** pool.connect(), retried once after a 28P01 when the password source can refresh (spec 019 AC8). */
  private async connect(pool: pg.Pool): Promise<pg.PoolClient> {
    try {
      return await pool.connect();
    } catch (error) {
      if ((error as { code?: string }).code !== '28P01' || pool !== this.app || this.onAuthFailure === undefined) throw error;
      await this.onAuthFailure();
      return pool.connect();
    }
  }

  constructor(config: DbConfig) {
    // Connections are recycled within an hour (spec 019): a rotated password never keeps an old session alive forever,
    // and rotation itself does not drop existing connections.
    const common = { max: config.maxConnections ?? 10, idleTimeoutMillis: 30_000, maxLifetimeSeconds: 3600 };
    // pg merges a parsed connection string over the config (an absent password would replace the function): with a
    // password source the URL is split into explicit fields instead.
    this.app = new pg.Pool(config.password ? { ...urlFields(config.appUrl), password: config.password, ...common } : { connectionString: config.appUrl, ...common });
    this.onAuthFailure = config.onAuthFailure;
    this.owner = config.ownerUrl ? new pg.Pool({ connectionString: config.ownerUrl, max: 2 }) : undefined;
  }

  private async transaction<T>(pool: pg.Pool, tenantId: string | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.connect(pool);
    try {
      // The audit chain trigger reads the chain head after taking its lock: it needs READ COMMITTED (ADR-0016).
      // Begin and the tenant setting travel in one round trip (spec 010 AC9); the tenant id was checked against
      // the UUID pattern by every caller, so inlining it cannot inject SQL.
      if (tenantId !== undefined && !UUID.test(tenantId)) throw new Error('invalid tenant id');
      await client.query(tenantId === undefined ? 'begin isolation level read committed' : `begin isolation level read committed; select set_config('app.tenant_id', '${tenantId}', true)`);
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Ambient tenant transaction (ADR-0016, implements core's `Transactor`): every `withTenant` / `withPlatform`
   * call inside `fn` for the same tenant joins this transaction in its own savepoint, so business changes and
   * their audit rows commit or roll back together. A call for another tenant inside `fn` is refused.
   */
  inTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    if (!UUID.test(tenantId)) return Promise.reject(new Error('invalid tenant id'));
    const current = this.ambient.getStore();
    if (current?.open) {
      if (current.tenantId !== tenantId) return Promise.reject(new Error('cross-tenant call inside a tenant transaction'));
      // A nested unit of work could swallow its own audit failure and still commit its business change with the
      // outer transaction: refuse instead (fail closed).
      return Promise.reject(new Error('nested tenant transaction'));
    }
    return this.transaction(this.app, tenantId, async (client) => {
      const ambient: Ambient = { tenantId, client, open: true, tail: Promise.resolve(), inJoin: false };
      try {
        return await this.ambient.run(ambient, fn);
      } finally {
        // Close first, then drain the queue before commit/rollback: a call that was queued but not awaited
        // (a rule violation) is refused below and never touches this connection after it is released.
        ambient.open = false;
        await ambient.tail.catch(() => undefined);
      }
    });
  }

  /**
   * Spec 043 AC8 (defence in depth, not a boundary against compromised application code): an ambient tenant transaction
   * that also sets `app.member_id` (`set local`, validated as a UUID first, gone at the end of the transaction), so the
   * member-scoped RLS of drafts, chunks and trial rows applies. `withTenant` inside joins it; a nested `inMember` (for any
   * member) or `inTenant` is refused.
   */
  inMember<T>(tenantId: string, memberId: string, fn: () => Promise<T>): Promise<T> {
    if (!UUID.test(tenantId)) return Promise.reject(new Error('invalid tenant id'));
    if (!UUID.test(memberId)) return Promise.reject(new Error('invalid member id'));
    const current = this.ambient.getStore();
    if (current?.open) {
      if (current.tenantId !== tenantId || current.memberId !== memberId) return Promise.reject(new Error('cross-member call inside a member transaction'));
      return Promise.reject(new Error('nested member transaction'));
    }
    return this.transaction(this.app, tenantId, async (client) => {
      await client.query("select set_config('app.member_id', $1, true)", [memberId]);
      const ambient: Ambient = { tenantId, memberId, client, open: true, tail: Promise.resolve(), inJoin: false };
      try {
        return await this.ambient.run(ambient, fn);
      } finally {
        ambient.open = false;
        await ambient.tail.catch(() => undefined);
      }
    });
  }

  /** Joins the open ambient transaction: serialised, each call in its own savepoint. */
  private join<T>(ambient: Ambient, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      if (!ambient.open) throw new Error('joined call after the tenant transaction ended (calls inside inTenant must be awaited)');
      await ambient.client.query('savepoint guling_join');
      try {
        const result = await this.ambient.run({ ...ambient, inJoin: true }, () => fn(ambient.client));
        await ambient.client.query('release savepoint guling_join');
        return result;
      } catch (error) {
        await ambient.client.query('rollback to savepoint guling_join').catch(() => undefined);
        await ambient.client.query('release savepoint guling_join').catch(() => undefined);
        throw error;
      }
    };
    if (ambient.inJoin) return Promise.reject(new Error('nested database call inside a joined call (repository callbacks must only run SQL)'));
    const next = ambient.tail.catch(() => undefined).then(run);
    ambient.tail = next;
    return next;
  }

  /**
   * A tenant transaction of its own on a separate connection, even inside an ambient tenant transaction (spec 020: DEK
   * creation and quota reservations commit independently of the business transaction that needs them).
   */
  isolatedTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (!UUID.test(tenantId)) return Promise.reject(new Error('invalid tenant id'));
    return this.transaction(this.app, tenantId, fn);
  }

  /** Runs `fn` in a transaction scoped to one tenant: RLS only exposes that tenant's rows. */
  withTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (!UUID.test(tenantId)) return Promise.reject(new Error('invalid tenant id'));
    const current = this.ambient.getStore();
    if (current?.open) {
      if (current.tenantId !== tenantId) return Promise.reject(new Error('cross-tenant call inside a tenant transaction'));
      return this.join(current, fn);
    }
    return this.transaction(this.app, tenantId, fn);
  }

  /**
   * Runs `fn` without tenant context: only platform-level tables and auth lookup functions are reachable. Inside an
   * ambient tenant transaction it joins that transaction (platform tables are not subject to RLS). Constraint:
   * platform queries touch only `tenants` and `auth_*` / `ops_*` functions — inside a tenant transaction a query on
   * an RLS table would see that tenant's rows.
   */
  withPlatform<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const current = this.ambient.getStore();
    if (current?.open) return this.join(current, fn);
    return this.transaction(this.app, undefined, fn);
  }

  /**
   * One read-only statement without tenant context and without a transaction (a single statement is atomic): for
   * hot auth lookups (security-definer functions). Never inside an ambient tenant transaction.
   */
  async platformQuery<R extends pg.QueryResultRow>(sql: string, params: unknown[]): Promise<pg.QueryResult<R>> {
    if (this.ambient.getStore()?.open) throw new Error('platformQuery inside a tenant transaction');
    const client = await this.connect(this.app);
    try {
      return await client.query<R>(sql, params);
    } finally {
      client.release();
    }
  }

  /**
   * One `REPEATABLE READ READ ONLY` transaction for a tenant (spec 018 AC8: a forensic package reads one consistent
   * snapshot). Never joins an ambient transaction.
   */
  async withTenantSnapshot<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (!UUID.test(tenantId)) throw new Error('invalid tenant id');
    if (this.ambient.getStore()?.open) throw new Error('snapshot inside a tenant transaction');
    const client = await this.connect(this.app);
    try {
      await client.query(`begin isolation level repeatable read read only; select set_config('app.tenant_id', '${tenantId}', true)`);
      const result = await fn(client);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Owner connection (migrations, bootstrap). Bypasses RLS: never use from request handling. */
  withOwner<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (this.owner === undefined) return Promise.reject(new Error('owner connection not configured'));
    return this.transaction(this.owner, undefined, fn);
  }

  async close(): Promise<void> {
    await this.app.end();
    await this.owner?.end();
  }
}
