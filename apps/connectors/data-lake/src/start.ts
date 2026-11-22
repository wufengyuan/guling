// Assembly of the lake connector without process concerns (testable): catalog, bindings, pools whose passwords come
// from the secret store (read failure = that source stays disabled), the grant self-check and the tools.
import type { PoolConfig } from 'pg';
import { parseBindings, type LakeSource } from './bindings.ts';
import { HourlyBudget } from './budget.ts';
import { checkCatalog } from './catalog.ts';
import { PgLakeDriver, poolConfig, type ClientLike, type PoolLike, type Role } from './driver.ts';
import { SourceMonitor } from './grants.ts';
import { lakeTools } from './tools.ts';

export interface StartDeps {
  env: Record<string, string | undefined>;
  readFile(path: string): string;
  /** OpenBao KV `platform/connector-lake/sources/<source>` field `L1` / `L2` / `L3`. */
  passwords(source: string, role: Role): Promise<string>;
  newPool(config: PoolConfig): { connect(): Promise<ClientLike> };
  log(e: Record<string, unknown>): void;
}

export async function startLake(deps: StartDeps) {
  const { env } = deps;
  for (const k of ['LAKE_CATALOG_FILE', 'LAKE_SOURCES', 'LAKE_TENANTS']) if (env[k] === undefined || env[k] === '') throw new Error(`${k} is required`);
  // Passwords never come from the environment.
  for (const k of Object.keys(env)) if (/^LAKE_.*(PASSWORD|SECRET)/i.test(k)) throw new Error(`${k}: lake passwords come from OpenBao only`);
  const catalog = checkCatalog(JSON.parse(deps.readFile(env.LAKE_CATALOG_FILE!)));
  const bindings = parseBindings(env.LAKE_SOURCES!, env.LAKE_TENANTS!, env.LAKE_ALLOW_SYNTHETIC === '1');
  const pools = new Map<string, Promise<PoolLike>>();
  // A pool is created on first use; a password or TLS failure fails that call (and keeps the source disabled) and is
  // retried on the next one.
  const pool = (source: LakeSource, role: Role): PoolLike => ({
    async connect() {
      const key = `${source.name}|${role}`;
      let p = pools.get(key);
      if (p === undefined) {
        const user = source.roles[role];
        if (user === undefined) throw new Error('role not configured');
        p = deps.passwords(source.name, role).then((password) => deps.newPool(poolConfig(source, user, password, deps.readFile)));
        pools.set(key, p);
        p.catch(() => pools.delete(key));
      }
      return (await p).connect();
    },
  });
  const driver = new PgLakeDriver({ pool, log: deps.log });
  const monitor = new SourceMonitor({ catalog, driver, sources: [...bindings.sources.values()], log: deps.log });
  // Sources start disabled; the first check runs before the connector listens.
  await monitor.checkAll();
  monitor.start();
  const tools = lakeTools({ catalog, bindings, driver, monitor, budget: new HourlyBudget(), log: deps.log });
  return { tools, monitor, revision: catalog.revision, stop: () => monitor.stop() };
}
