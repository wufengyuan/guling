#!/usr/bin/env node
// pnpm crypto:residue-drill seed | verify (spec 020 AC10, L3): local drill of the plaintext residue procedure.
//   seed   — on a volume from before step 4.3b: plaintext columns to STORAGE EXTERNAL (no compression), an incompressible
//            random sentinel (≥ 4 KiB) in a legacy session event, CHECKPOINT; positive control: the sentinel must be
//            found in $PGDATA/base, otherwise the drill is invalid (exit 2).
//   verify — after backfill and migration 0020: VACUUM FULL of the seven tables, CHECKPOINT, pg_switch_wal(); the
//            sentinel must appear 0 times in $PGDATA/base and not in pg_stats; occurrences in pg_wal are reported (residue
//            until the WAL is recycled / archived WAL expires).
// The sentinel is synthetic random data kept in .tmp/residue-sentinel (not a secret). Exit: 0 pass, 1 fail, 2 invalid.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT, stackRunner } from './compose.ts';
import { ownerSql, type Runner } from './openbao.ts';

const FILE = resolve(ROOT, '.tmp/residue-sentinel');
const TABLES = ['sessions', 'session_events', 'approvals', 'tool_writes', 'space_grants', 'break_glass', 'entity_handles'];
const PLAINTEXT: [string, string][] = [
  ['sessions', 'title'],
  ['session_events', 'payload'],
  ['approvals', 'title'],
  ['approvals', 'question'],
  ['approvals', 'options'],
  ['approvals', 'answer'],
  ['tool_writes', 'args'],
  ['tool_writes', 'result'],
  ['space_grants', 'reason'],
  ['break_glass', 'reason'],
  ['break_glass', 'review_note'],
];

/**
 * Occurrences of the sentinel in the files under `dir` inside the postgres container (byte search). TOAST splits a value
 * into ~2 KB chunks, so the search uses the first 96 characters (always inside the first chunk) as the needle.
 */
export function occurrences(r: Runner, dir: 'base' | 'pg_wal', sentinel: string): number {
  const needle = sentinel.slice(0, 96);
  if (!/^[A-Za-z0-9+/=-]{64,}$/.test(needle)) throw new Error('sentinel format');
  const res = r.exec('postgres', ['sh', '-c', `grep -roaF -- "$1" "$PGDATA/${dir}" 2>/dev/null | wc -l`, 'sh', needle]);
  return Number(res.stdout.trim());
}

/** Positive control rule: a search that never finds the seeded sentinel proves nothing (L3). */
export function drillVerdict(positive: number, afterBase: number): 'pass' | 'fail' | 'invalid' {
  if (positive < 1) return 'invalid';
  return afterBase === 0 ? 'pass' : 'fail';
}

function seed(r: Runner): number {
  for (const [t, c] of PLAINTEXT) ownerSql(r, `alter table ${t} alter column ${c} set storage external;\n`);
  // 6 KiB of base64 random bytes: incompressible, ASCII, ≥ 4 KiB.
  const sentinel = `RESIDUE-${randomBytes(4608).toString('base64')}`;
  const sid = ownerSql(r, "select id from sessions order by created_at limit 1;\n").trim();
  if (!/^[0-9a-f-]{36}$/.test(sid)) {
    console.error('没有会话：先经冒烟建立会话');
    return 2;
  }
  ownerSql(r, `insert into session_events (tenant_id, session_id, seq, type, payload) select tenant_id, id, (select coalesce(max(seq), 0) + 1 from session_events where session_id = '${sid}'), 'user.message', jsonb_build_object('text', '${sentinel}') from sessions where id = '${sid}';\ncheckpoint;\n`);
  mkdirSync(resolve(ROOT, '.tmp'), { recursive: true });
  writeFileSync(FILE, sentinel);
  const n = occurrences(r, 'base', sentinel);
  console.log(`阳性对照：$PGDATA/base 中哨兵出现 ${n} 次`);
  return n >= 1 ? 0 : 2;
}

function verify(r: Runner): number {
  const sentinel = readFileSync(FILE, 'utf8').trim();
  const before = occurrences(r, 'base', sentinel);
  ownerSql(r, `${TABLES.map((t) => `vacuum full ${t};`).join('\n')}\ncheckpoint;\nselect pg_switch_wal();\ncheckpoint;\n`);
  const base = occurrences(r, 'base', sentinel);
  const wal = occurrences(r, 'pg_wal', sentinel);
  const stats = Number(ownerSql(r, `select count(*) from pg_stats where schemaname = 'public' and (most_common_vals::text like '%${sentinel.slice(0, 64)}%' or histogram_bounds::text like '%${sentinel.slice(0, 64)}%');\n`).trim());
  const verdict = drillVerdict(1, base) === 'pass' && stats === 0 ? 'pass' : 'fail';
  console.log(`VACUUM FULL 前 base ${before} 次；之后 base ${base} 次，pg_wal ${wal} 次（待回收的残留），pg_stats ${stats} 处：${verdict === 'pass' ? '通过' : '不通过'}`);
  return verdict === 'pass' ? 0 : 1;
}

if (import.meta.main) {
  const r = stackRunner();
  const cmd = process.argv[2];
  process.exit(cmd === 'seed' ? seed(r) : cmd === 'verify' ? verify(r) : (console.error('用法：pnpm crypto:residue-drill seed | verify'), 2));
}
