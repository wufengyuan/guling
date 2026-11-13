#!/usr/bin/env node
// pnpm audit:verify [--tenant <code>] — recomputes every tenant's audit chain (spec 005 AC3).
import { readFileSync } from 'node:fs';
import { verifyAuditChain } from '@guling/core';
import { PgAuditReader } from './audit.ts';
import { localDbConfig } from './local.ts';
import { Database } from './pool.ts';

const args = process.argv.slice(2);
const only = args.includes('--tenant') ? args[args.indexOf('--tenant') + 1] : undefined;
if (args.includes('--tenant') && (only === undefined || only.startsWith('--'))) {
  console.error('用法：pnpm audit:verify [--tenant <租户代码>]');
  process.exit(2);
}
const REASONS = { gap: '序号缺失', 'prev-mismatch': '前序哈希不符', 'hash-mismatch': '哈希不符', 'unknown-alg': '未知算法' } as const;
const fromFile = process.env.DATABASE_URL_APP_FILE ? readFileSync(process.env.DATABASE_URL_APP_FILE, 'utf8').trim() : undefined;
const db = new Database(fromFile ? { appUrl: fromFile } : localDbConfig());
let broken = 0;
try {
  const tenants = (await db.withPlatform((tx) => tx.query<{ id: string; code: string }>('select id, code from tenants order by code'))).rows.filter((t) => only === undefined || t.code === only);
  if (only !== undefined && tenants.length === 0) {
    console.error(`未找到租户：${only}`);
    process.exitCode = 2;
  }
  const reader = new PgAuditReader(db);
  for (const t of tenants) {
    const result = verifyAuditChain(t.id, await reader.rows(t.id));
    if (result.ok) console.log(`✔ ${t.code}：${result.count} 条，链头 ${result.head}`);
    else {
      broken++;
      console.log(`✘ ${t.code}：第 ${result.seq} 条起不一致（${REASONS[result.reason]}）`);
    }
  }
  if (broken > 0) process.exitCode = 1;
} finally {
  await db.close();
}
