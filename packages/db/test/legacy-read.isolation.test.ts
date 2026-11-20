// Spec 020 AC6 / L14 (REQ-OPS-004) in a scratch database at migration 0019 (the backfill window, `legacy` mode):
// repositories read pre-4.3b plaintext rows and new ciphertext rows; when ciphertext is present it is decrypted or the
// read fails — never a fallback to the plaintext column; legacy plaintext in a write-once column is never overwritten;
// "at most one of plaintext and ciphertext" holds for new writes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ColumnCrypto, envelopeMode, MIGRATIONS_DIR, PgApprovalStore, PgBreakGlassStore, PgEventStore, PgSessionStore, PgToolWriteStore, type Database } from '../src/index.ts';
import { keyringFor, seedTenant, type Seed } from './envelope-fixtures.ts';
import { scratchDb, type ScratchDb } from './scratch-db.ts';

let x: ScratchDb;
let app: Database;
let cc: ColumnCrypto;
let A: Seed;
const asOwner = (sql: string, params: unknown[] = []) => x.owner.withOwner((tx) => tx.query(sql, params));

beforeAll(async () => {
  x = await scratchDb('0019');
  // The repositories read the spec 036 session columns (migration 0021, independent of 0020): apply it on top of the
  // backfill window so current code can run against a legacy-mode schema.
  await x.owner.withOwner((tx) => tx.query(readFileSync(join(MIGRATIONS_DIR, '0021_presets.sql'), 'utf8')));
  // … and the spec 038 session column (migration 0022, also independent of 0020).
  await x.owner.withOwner((tx) => tx.query(readFileSync(join(MIGRATIONS_DIR, '0022_plugins.sql'), 'utf8')));
  // … and the spec 040 kernel-permission columns of approvals (the approvals part of 0024, which as a whole needs 0023).
  await x.owner.withOwner((tx) => tx.query('alter table approvals add column kernel_tool_call_id text, add column kernel_input_sha256 bytea'));
  // … and the instance class the spec 042 session read joins (the column of 0023, whose other parts need 0020).
  await x.owner.withOwner((tx) => tx.query("alter table kernel_instances add column instance_class text not null default 'space'"));
  // … and the spec 043 session kind the session read selects (the column of 0027, which as a whole needs 0026).
  await x.owner.withOwner((tx) => tx.query("alter table sessions add column session_kind text not null default 'standard'"));
  app = x.as('guling_app');
  cc = new ColumnCrypto(keyringFor(app), app);
  A = await seedTenant(x.owner, 'legacy');
}, 120_000);
afterAll(async () => {
  await x?.drop();
});

/** A pre-4.3b session with a plaintext title and event (owner insert, as on an old volume). */
async function legacySession(title: string | null): Promise<string> {
  const id = randomUUID();
  await asOwner("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status, title) values ($1, $2, $3, $4, $5, 'clinical', 'active', $6)", [id, A.tenantId, A.spaceId, A.memberId, A.instanceId, title]);
  await asOwner("insert into session_events (tenant_id, session_id, seq, type, payload) values ($1, $2, 1, 'user.message', '{\"text\": \"合成旧消息\"}')", [A.tenantId, id]);
  return id;
}

describe('REQ-OPS-004 回填窗口内的读取（规格 020 AC6、L14）', () => {
  it('legacy mode is detected; plaintext rows read as they are, new rows only as ciphertext', async () => {
    expect(await envelopeMode(app)).toBe('legacy');
    const sid = await legacySession('合成旧标题');
    const events = new PgEventStore(app, cc);
    await events.append(A.tenantId, sid, 'message.delta', { text: '合成新消息' });
    expect((await events.after(A.tenantId, sid, 0, 10)).map((e) => e.payload.text)).toEqual(['合成旧消息', '合成新消息']);
    const rows = (await asOwner('select seq, payload is null as p, payload_enc is null as e from session_events where session_id = $1 order by seq', [sid])).rows;
    expect(rows).toEqual([{ seq: '1', p: false, e: true }, { seq: '2', p: true, e: false }]);
    expect((await new PgSessionStore(app, cc).get(A.tenantId, sid))!.title).toBe('合成旧标题');
  });

  it('L14: with both columns set (pair constraint dropped by the owner), a bad ciphertext fails the read instead of returning the plaintext', async () => {
    const sid = await legacySession(null);
    const sessions = new PgSessionStore(app, cc);
    await sessions.setTitle(A.tenantId, sid, '合成新标题');
    await asOwner('alter table sessions drop constraint sessions_title_pair');
    try {
      await asOwner("update sessions set title = '合成明文（不得被读出）', title_enc = set_byte(title_enc, 40, get_byte(title_enc, 40) # 1) where id = $1", [sid]);
      await expect(sessions.get(A.tenantId, sid)).rejects.toMatchObject({ publicCode: 'crypto-integrity' });
    } finally {
      await asOwner('update sessions set title = null where id = $1', [sid]);
      await asOwner('alter table sessions add constraint sessions_title_pair check (title is null or title_enc is null) not valid');
    }
  });

  it('pair constraints: plaintext and ciphertext together are refused for new writes', async () => {
    const sid = await legacySession('合成旧标题');
    await expect(asOwner("update sessions set title_enc = decode(repeat('01', 40), 'hex') where id = $1", [sid])).rejects.toMatchObject({ code: '23514' });
    await expect(asOwner("update session_events set payload_enc = decode(repeat('01', 40), 'hex') where session_id = $1", [sid])).rejects.toThrow(/session_events_payload_pair|append-only/);
  });

  it('M7: a legacy plaintext value in a write-once column is never overwritten (title, answer, result, review note)', async () => {
    const sid = await legacySession('合成旧标题');
    const sessions = new PgSessionStore(app, cc);
    await sessions.setTitle(A.tenantId, sid, '合成新标题');
    expect((await sessions.get(A.tenantId, sid))!.title).toBe('合成旧标题');
    // A legacy answered to-do (plaintext answer), reset to pending by the owner: no new answer.
    const ap = randomUUID();
    await asOwner("insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title, question, options, status, answer, decided_by, expires_at, decided_at) values ($1, $2, $3, $4, $5, 'write', '合成旧待办', '合成旧问题？', '[]', 'answered', '合成旧答复', $5, now() + interval '1 hour', now())", [ap, A.tenantId, sid, A.spaceId, A.memberId]);
    await asOwner("update approvals set status = 'pending', decided_by = null where id = $1", [ap]).catch(() => undefined);
    const approvals = new PgApprovalStore(app, cc);
    expect(await approvals.resolve(A.tenantId, ap, 'answered', A.memberId, '合成新答复')).toBeUndefined();
    expect((await approvals.get(A.tenantId, ap))!.answer).toBe('合成旧答复');
    // A legacy write with a plaintext result.
    await asOwner("insert into tool_writes (tenant_id, approval_id, connector, tool, args, status, result) values ($1, $2, 'his', 'note_add', '{\"text\": \"合成旧参数\"}', 'executing', '合成旧结果')", [A.tenantId, ap]);
    const writes = new PgToolWriteStore(app, cc);
    expect(await writes.transition(A.tenantId, ap, ['executing'], 'executed', '合成新结果')).toBe(true);
    expect(await writes.get(A.tenantId, ap)).toMatchObject({ status: 'executed', result: '合成旧结果', args: { text: '合成旧参数' } });
    // A legacy break-glass record with a plaintext review note, reset to pending.
    const bg = randomUUID();
    await asOwner("insert into break_glass (id, tenant_id, session_id, space_id, member_id, reason, minutes, expires_at, started_at, ended_at, end_reason, review_status, review_note) values ($1, $2, $3, $4, $5, '合成旧紧急访问理由，仅供测试', 10, now(), now() - interval '10 minutes', now(), 'user', 'pending', '合成旧说明')", [bg, A.tenantId, sid, A.spaceId, A.memberId]);
    const store = new PgBreakGlassStore(app, cc);
    expect(await store.review(A.tenantId, bg, A.auditorId, 'appropriate', '合成新说明')).toBe(false);
    expect((await store.get(A.tenantId, bg))!).toMatchObject({ reason: '合成旧紧急访问理由，仅供测试', reviewNote: '合成旧说明' });
  });
});
