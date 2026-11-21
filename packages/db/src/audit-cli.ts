#!/usr/bin/env node
// pnpm audit:verify [--tenant <code>] [--deep [--archive-dir <dir>]] — recomputes every tenant's audit chain (spec 005
// AC3); --deep adds the checkpoint, leaf and session checks of spec 018 AC7. Exit code 1 on any inconsistency.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CheckpointKeyring, verifiersFor } from '@guling/crypto';
import { deepVerify, platformSuite, truncationHint, verifyChainStreaming } from './audit-deep.ts';
import { localDbConfig } from './local.ts';
import { Database } from './pool.ts';

const USAGE = '用法：pnpm audit:verify [--tenant <租户代码>] [--deep [--archive-dir <目录>]]';
let values: { tenant?: string; deep?: boolean; 'archive-dir'?: string };
try {
  values = parseArgs({ options: { tenant: { type: 'string' }, deep: { type: 'boolean' }, 'archive-dir': { type: 'string' } }, strict: true }).values;
} catch {
  console.error(USAGE);
  process.exit(2);
}
const REASONS = { gap: '序号缺失', 'prev-mismatch': '前序哈希不符', 'hash-mismatch': '哈希不符', 'unknown-alg': '未知算法', 'alg-switch-missing': '切换为 SM3 时缺少算法切换记录', 'alg-downgrade': 'SM3 之后出现 SHA-256 行（算法降级）' } as const;
const fromFile = process.env.DATABASE_URL_APP_FILE ? readFileSync(process.env.DATABASE_URL_APP_FILE, 'utf8').trim() : undefined;
const db = new Database(fromFile ? { appUrl: fromFile } : localDbConfig());

async function auditKeys(): Promise<CheckpointKeyring> {
  // Spec 019: `pnpm stack:up` exports the public bundle (Transit versions + legacy keys) to .generated/audit-public-keys.pem.
  const file = process.env.AUDIT_PUBLIC_KEYS_FILE ?? resolve(import.meta.dirname, '../../../deploy/compose/.generated/audit-public-keys.pem');
  if (!existsSync(file)) throw new Error('--deep 需要审计公钥（AUDIT_PUBLIC_KEYS_FILE）');
  // Spec 021 AC5: SM2 keys only when the platform record says sm.
  return CheckpointKeyring.fromPemBundle(readFileSync(file, 'utf8'), [], undefined, verifiersFor(await platformSuite(db)).checkpointSigAlgs);
}

const flag = (n: number) => (n > 0 ? `⚠ ${n}` : String(n));
let broken = 0;
try {
  const tenants = (await db.withPlatform((tx) => tx.query<{ id: string; code: string }>('select id, code from tenants order by code'))).rows.filter((t) => values.tenant === undefined || t.code === values.tenant);
  if (values.tenant !== undefined && tenants.length === 0) {
    console.error(`未找到租户：${values.tenant}`);
    process.exitCode = 2;
  }
  const keys = values.deep === true ? await auditKeys() : undefined;
  for (const t of tenants) {
    const chain = await verifyChainStreaming(db, t.id);
    if (chain.ok) console.log(`✔ ${t.code}：${chain.count} 条，链头 ${chain.head}`);
    else {
      broken++;
      console.log(`✘ ${t.code}：第 ${chain.failure!.seq} 条起不一致（${REASONS[chain.failure!.reason]}）`);
    }
    // Spec 2.8 deferral (delivered in 4.5): an empty chain or one not starting with tenant.created may have lost its head.
    if (truncationHint(chain)) console.log(`  ⚠ ${t.code}：链为空或第一条不是 tenant.created / tenant.bootstrapped，链首可能被截断（首个检查点之前的部分只能靠此提示）`);
    if (keys === undefined) continue;
    const deep = await deepVerify(db, t.id, keys, values['archive-dir']);
    for (const p of deep.problems) console.log(`  ✘ ${p}`);
    for (const n of deep.notes) console.log(`  · ${n}`);
    const h = deep.history;
    console.log(`  检查点 ${deep.checkpoints} 个、会话 ${deep.sessions} 个；累计历史：断点 ${flag(h?.breaks ?? 0)}、确认 ${flag(h?.acks ?? 0)}、最近确认所在检查点 ${h?.lastAckCheckpoint ?? '无'}`);
    for (const a of deep.acks) console.log(`  ⚠ 确认 #${a.seq}（${a.kind}）${a.checkpointSeq !== null ? `检查点 ${a.checkpointSeq}` : `会话 ${a.sessionId}`}，原因 ${a.code}，工单 ${a.ticket}`);
    if (!deep.archiveCompared) console.log('  未与归档副本比对（--archive-dir）');
    if (deep.problems.length > 0) broken++;
  }
  if (broken > 0) process.exitCode = 1;
} finally {
  await db.close();
}
