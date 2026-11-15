#!/usr/bin/env node
// pnpm audit:ack --tenant <code> (--checkpoint <seq> | --session <id> | --archive <seq> --objects-file <json>)
//   --code <reason> --ticket <ticket> — owner connection only (spec 018 AC2).
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { AckError, registerAck, type AckTarget } from './audit-ack.ts';
import { localDbConfig } from './local.ts';
import { Database } from './pool.ts';

const USAGE = '用法：pnpm audit:ack --tenant <租户代码> (--checkpoint <序号> | --session <会话标识> | --archive <序号> --objects-file <文件> | --dek <columns|handles>:<版本>) --code <原因码> --ticket <工单号>';
let values: Record<string, string | undefined>;
try {
  values = parseArgs({ options: { tenant: { type: 'string' }, checkpoint: { type: 'string' }, session: { type: 'string' }, archive: { type: 'string' }, 'objects-file': { type: 'string' }, dek: { type: 'string' }, code: { type: 'string' }, ticket: { type: 'string' } }, strict: true }).values;
} catch {
  console.error(USAGE);
  process.exit(2);
}
const targets = ['checkpoint', 'session', 'archive', 'dek'].filter((k) => values[k] !== undefined);
const seqOf = (v: string | undefined) => (v !== undefined && /^[1-9]\d{0,17}$/.test(v) ? Number(v) : undefined);
if (values.tenant === undefined || values.code === undefined || values.ticket === undefined || targets.length !== 1) {
  console.error(USAGE);
  process.exit(2);
}
let target: AckTarget;
if (values.checkpoint !== undefined) {
  const seq = seqOf(values.checkpoint);
  if (seq === undefined) {
    console.error(USAGE);
    process.exit(2);
  }
  target = { kind: 'chain', checkpointSeq: seq };
} else if (values.dek !== undefined) {
  const m = /^(columns|handles):([1-9]\d{0,8})$/.exec(values.dek);
  if (m === null) {
    console.error(USAGE);
    process.exit(2);
  }
  target = { kind: 'dek', purpose: m[1] as 'columns' | 'handles', version: Number(m[2]) };
} else if (values.session !== undefined) target = { kind: 'session', sessionId: values.session.toLowerCase() };
else {
  const seq = seqOf(values.archive);
  if (seq === undefined || values['objects-file'] === undefined) {
    console.error(`${USAGE}\n--archive 需要 --objects-file：JSON 数组 [{ "key": …, "versionId": … }]，取自 audit.archive-mismatch 告警`);
    process.exit(2);
  }
  target = { kind: 'archive', checkpointSeq: seq, objects: JSON.parse(readFileSync(values['objects-file'], 'utf8')) as { key: string; versionId: string }[] };
}
const ownerFile = process.env.DATABASE_URL_OWNER_FILE;
const ownerUrl = ownerFile !== undefined ? readFileSync(ownerFile, 'utf8').trim() : localDbConfig().ownerUrl;
if (ownerUrl === undefined) {
  console.error('需要所有者连接（DATABASE_URL_OWNER_FILE）');
  process.exit(2);
}
const db = new Database({ appUrl: ownerUrl, ownerUrl, maxConnections: 1 });
try {
  const r = await registerAck(db, { tenantCode: values.tenant, target, code: values.code, ticket: values.ticket });
  console.log(`已登记确认 #${r.seq}（${r.id}），哈希 ${r.hash}；同事务写入审计 audit.break-acked。`);
  console.log('注意：异常检查点仍在 WORM 中，跨越断点的取证包校验仍返回非零；下一检查点将在 acks 中带上本确认。');
} catch (error) {
  console.error(error instanceof AckError ? error.message : `登记失败：${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await db.close();
}
