// pnpm stack:up on a volume from before step 4.3b (spec 020 AC9 / AC17): after `migrate --to 0019`, plaintext rows
// mean the volume never ran the 4.3b backfill. Step 4.3c removed the handle-mapping backfill (LegacyHandleOpener and the
// data-plane subcommand, spec 021 T001), so such a volume is refused: it must be upgraded with the 4.3b release first
// (whose `pnpm stack:up` runs the backfill and migration 0020), then with this one. Fail closed: nothing is started.
import { BaoError, ownerSql, type Paths, type Runner } from './openbao.ts';

export class PendingBackfill extends Error {
  override name = 'PendingBackfill';
}

/** Total plaintext rows, or 0 when migration 0020 already removed the counting function. */
export function plaintextTotal(r: Runner): number {
  const has = ownerSql(r, "select count(*) from pg_proc where proname = 'ops_crypto_plaintext_counts';\n").trim();
  if (has === '0') return 0;
  return Number(ownerSql(r, 'select coalesce(sum(rows), 0) from ops_crypto_plaintext_counts();\n').trim());
}

export function upgradePlaintextVolume(r: Runner, _p: Paths, _compose: (args: string[]) => number, log: (l: string) => void = (l) => console.log(l)): void {
  const rows = plaintextTotal(r);
  if (rows === 0) return;
  log(`检测到 4.3b 之前的明文数据（${rows} 行）`);
  throw new BaoError('数据卷早于步骤 4.3b：本版本已删除句柄映射回填（规格 021 T001），须先以 4.3b 版本执行 pnpm stack:up 完成回填与迁移 0020，再升级到本版本');
}
