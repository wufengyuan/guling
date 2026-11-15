import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';

export interface DbConfig {
  /** Connection string of the application role (guling_app, subject to RLS). */
  appUrl: string;
  /** Connection string of the owner role; used only for migrations and bootstrap. */
  ownerUrl?: string;
  maxConnections?: number;
}

/** A client bound to one transaction. Repositories accept only this, never a raw pool. */
export interface Tx {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The open tenant transaction of the current async context (ADR-0016). */
interface Ambient {
  tenantId: string;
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

  constructor(config: DbConfig) {
    this.app = new pg.Pool({ connectionString: config.appUrl, max: config.maxConnections ?? 10 });
    this.owner = config.ownerUrl ? new pg.Pool({ connectionString: config.ownerUrl, max: 2 }) : undefined;
  }

  private async transaction<T>(pool: pg.Pool, tenantId: string | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await pool.connect();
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
    return this.app.query<R>(sql, params);
  }

  /**
   * One `REPEATABLE READ READ ONLY` transaction for a tenant (spec 018 AC8: a forensic package reads one consistent
   * snapshot). Never joins an ambient transaction.
   */
  async withTenantSnapshot<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (!UUID.test(tenantId)) throw new Error('invalid tenant id');
    if (this.ambient.getStore()?.open) throw new Error('snapshot inside a tenant transaction');
    const client = await this.app.connect();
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
