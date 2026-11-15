// pnpm stack:up on a volume from before step 4.3b (spec 020 AC9 / AC17, design "删除明文列与生产闸门"): after
// `migrate --to 0019`, if plaintext remains — only server and data-plane run (archiver stays stopped), the data-plane
// subcommand re-encrypts the handle mappings, the one-time identity backfills the business columns (locally with the
// covered-rows override and a ticket), the identity is revoked, server and data-plane stop; the caller then runs 0020.
import { finish, identityState, localCryptoDeps, plaintextCounts, prepare, runBackfill } from './crypto-cli.ts';
import { BaoError, ownerSql, type Paths, type Runner } from './openbao.ts';

export const LOCAL_TICKET = 'LOCAL-STACK-UP';

export class PendingBackfill extends Error {
  override name = 'PendingBackfill';
}

/** Total plaintext rows, or 0 when migration 0020 already removed the counting function. */
export function plaintextTotal(r: Runner): number {
  const has = ownerSql(r, "select count(*) from pg_proc where proname = 'ops_crypto_plaintext_counts';\n").trim();
  if (has === '0') return 0;
  return Number(ownerSql(r, 'select coalesce(sum(rows), 0) from ops_crypto_plaintext_counts();\n').trim());
}

export function upgradePlaintextVolume(r: Runner, p: Paths, compose: (args: string[]) => number, log: (l: string) => void = (l) => console.log(l)): void {
  if (plaintextTotal(r) === 0) return;
  log('检测到 4.3b 之前的明文数据：进入回填窗口（只启动 server 与 data-plane，archiver 保持停止）');
  if (compose(['up', '-d', '--wait', '--no-deps', 'sim-model', 'runtime-dsh', 'model-gateway', 'connector-synthetic', 'data-plane', 'server']) !== 0) throw new BaoError('回填窗口：server / data-plane 启动失败');
  // Handle mappings first (data-plane identity, M2); the server's maintenance has created the columns DEKs by now.
  if (compose(['exec', '-T', 'data-plane', 'node', 'src/backfill-handles.ts']) !== 0) throw new BaoError('句柄映射回填失败（data-plane 子命令）');
  const d = localCryptoDeps(r, p, log);
  prepare(d, { until: new Date(Date.now() + 6 * 3_600_000), ticket: LOCAL_TICKET });
  // A postgres container started with the pre-4.3b pg_hba.conf (bind mount of the old file) lacks the include line:
  // recreate it once so the window's line takes effect, then check again (fail closed otherwise).
  if (!identityState(d).hbaRule) {
    if (compose(['up', '-d', '--wait', '--force-recreate', '--no-deps', 'postgres']) !== 0 || !identityState(d).hbaRule) {
      finish(d, { abort: true, ticket: LOCAL_TICKET });
      throw new BaoError('pg_hba 未加载回填窗口行（postgres 需以 4.3b 的 pg_hba.conf 重建）');
    }
  }
  let code: number;
  try {
    code = runBackfill(r, d, { env: { NODE_ENV: 'development', GULING_ALLOW_COVERED_BACKFILL: '1' }, allowCovered: LOCAL_TICKET });
  } catch (error) {
    finish(d, { abort: true, ticket: LOCAL_TICKET });
    throw error;
  }
  if (code !== 0) {
    finish(d, { abort: true, ticket: LOCAL_TICKET });
    if (code === 3) {
      for (const c of plaintextCounts(d).filter((x) => x.rows > 0)) log(`  剩余明文 ${c.table}.${c.column}：${c.rows}`);
      throw new PendingBackfill('仍有未结束的待办或写操作（回填退出码 3）：系统保持回填窗口模式（server、data-plane 运行，archiver 停止）；处理或等待其结束后重新执行 pnpm stack:up');
    }
    throw new BaoError(`业务列回填失败（退出码 ${code}）`);
  }
  finish(d, { abort: false, ticket: LOCAL_TICKET });
  log('回填完成：已被 v1 叶子覆盖的会话在 audit:verify --deep 与清理前重算中仍报告差异（非生产数据卷，不能被清理；本地建议 stack:reset）');
  if (compose(['stop', 'server', 'data-plane']) !== 0) throw new BaoError('停止 server / data-plane 失败');
}
