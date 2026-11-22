// Isolation helpers for the real synthetic lake (`lake-synthetic` via dev-ports 127.0.0.1:${LAKE_PG_PORT:-15433}): the
// owner connection, and pools that act as a graded role (owner login + SET ROLE, so the role's own grants apply — the
// roles themselves may log in only from connector-lake's address). Synthetic data only.
import pg from 'pg';
import { localEnvValue } from '../../../../packages/db/src/local.ts';
import type { ClientLike, PoolLike, Role } from '../src/driver.ts';
import type { LakeSource } from '../src/bindings.ts';

export const ownerUrl = (): string => {
  const pw = process.env.LAKE_OWNER_PASSWORD ?? localEnvValue('LAKE_OWNER_PASSWORD') ?? '';
  const port = process.env.LAKE_PG_PORT ?? localEnvValue('LAKE_PG_PORT') ?? '15433';
  return `postgres://lake_owner:${encodeURIComponent(pw)}@127.0.0.1:${port}/lake`;
};

export const owner = new pg.Pool({ connectionString: ownerUrl(), max: 4 });
export const ownerQuery = async <R extends pg.QueryResultRow = Record<string, unknown>>(sql: string, values: unknown[] = []): Promise<R[]> => (await owner.query<R>(sql, values)).rows;

/** A client acting as `role` for the whole connection (SET ROLE; RESET on release). */
export function asRolePool(roleOf: (source: LakeSource, role: Role) => string, wrap: (c: ClientLike) => ClientLike = (c) => c): (source: LakeSource, role: Role) => PoolLike {
  return (source, role) => ({
    async connect(): Promise<ClientLike> {
      const c = await owner.connect();
      await c.query(`set role ${pg.Client.prototype.escapeIdentifier(roleOf(source, role))}`);
      return wrap({
        query: async (sql, values) => ({ rows: (await c.query(sql, values as unknown[])).rows }),
        release: (destroy) => {
          if (destroy) c.release(true);
          else void c.query('reset role').then(() => c.release(), () => c.release(true));
        },
      });
    },
  });
}

/** Runs `sql` as `role` in its own transaction (rolled back). */
export async function asRole(role: string, sql: string, values: unknown[] = []): Promise<unknown[]> {
  const c = await owner.connect();
  try {
    await c.query('begin');
    await c.query(`set local role ${pg.Client.prototype.escapeIdentifier(role)}`);
    return (await c.query(sql, values)).rows;
  } finally {
    await c.query('rollback').catch(() => undefined);
    c.release();
  }
}
