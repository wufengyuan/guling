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

export class Database {
  readonly app: pg.Pool;
  readonly owner: pg.Pool | undefined;

  constructor(config: DbConfig) {
    this.app = new pg.Pool({ connectionString: config.appUrl, max: config.maxConnections ?? 10 });
    this.owner = config.ownerUrl ? new pg.Pool({ connectionString: config.ownerUrl, max: 2 }) : undefined;
  }

  private async transaction<T>(pool: pg.Pool, setup: (c: pg.PoolClient) => Promise<void>, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await setup(client);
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

  /** Runs `fn` in a transaction scoped to one tenant: RLS only exposes that tenant's rows. */
  withTenant<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (!UUID.test(tenantId)) return Promise.reject(new Error('invalid tenant id'));
    return this.transaction(this.app, async (c) => void (await c.query("select set_config('app.tenant_id', $1, true)", [tenantId])), fn);
  }

  /** Runs `fn` without tenant context: only platform-level tables and auth lookup functions are reachable. */
  withPlatform<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.transaction(this.app, async () => undefined, fn);
  }

  /** Owner connection (migrations, bootstrap). Bypasses RLS: never use from request handling. */
  withOwner<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    if (this.owner === undefined) return Promise.reject(new Error('owner connection not configured'));
    return this.transaction(this.owner, async () => undefined, fn);
  }

  async close(): Promise<void> {
    await this.app.end();
    await this.owner?.end();
  }
}
