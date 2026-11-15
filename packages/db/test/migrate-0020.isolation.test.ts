// Spec 020 AC9 (REQ-OPS-004) in scratch databases at migration 0019: 0020 refuses while plaintext remains (listing the
// counts, nothing changed); with no plaintext it drops the plaintext columns, the backfill functions and guling_backfill,
// makes the eight required ciphertext columns NOT NULL, restores the session_events guard and rebuilds "answered".
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { seedTenant } from './envelope-fixtures.ts';
import { scratchDb, type ScratchDb } from './scratch-db.ts';

const opened: ScratchDb[] = [];
afterAll(async () => {
  for (const x of opened) await x.drop();
}, 60_000);
const open = async () => {
  const x = await scratchDb('0019');
  opened.push(x);
  return x;
};
const q = (x: ScratchDb, sql: string, params: unknown[] = []) => x.owner.withOwner((tx) => tx.query(sql, params));

describe('REQ-OPS-004 迁移 0020（规格 020 AC9）', () => {
  it('plaintext left: 0020 fails as a whole and names the counts; the database stays at 0019', async () => {
    const x = await open();
    const s = await seedTenant(x.owner, 'm20');
    await q(x, "insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, title) values ($1, $2, $3, $4, $5, 'clinical', '合成旧标题')", [randomUUID(), s.tenantId, s.spaceId, s.memberId, s.instanceId]);
    await expect(x.migrateTo()).rejects.toThrow(/plaintext rows remain \(sessions\.title=1\)/);
    expect((await q(x, "select max(version) as v from schema_migrations")).rows[0]!.v).toBe('0019');
    expect((await q(x, "select 1 from pg_attribute where attrelid = 'sessions'::regclass and attname = 'title' and not attisdropped")).rows).toHaveLength(1);
  }, 120_000);

  it('no plaintext: columns, functions and the role are gone; required ciphertext NOT NULL; guard and "answered" rebuilt', async () => {
    const x = await open();
    const s = await seedTenant(x.owner, 'm20ok');
    const alerts: Record<string, unknown>[] = [];
    expect(await x.migrateTo(undefined, (e) => alerts.push(e))).toEqual(['0020_drop_plaintext.sql']);
    const cols = (await q(x, "select attrelid::regclass::text || '.' || attname as c, attnotnull from pg_attribute where attrelid in ('sessions'::regclass, 'session_events'::regclass, 'approvals'::regclass, 'tool_writes'::regclass, 'space_grants'::regclass, 'break_glass'::regclass, 'entity_handles'::regclass) and attnum > 0 and not attisdropped")).rows as { c: string; attnotnull: boolean }[];
    const names = new Set(cols.map((c) => c.c));
    for (const plain of ['sessions.title', 'session_events.payload', 'approvals.title', 'approvals.question', 'approvals.options', 'approvals.answer', 'tool_writes.args', 'tool_writes.result', 'space_grants.reason', 'break_glass.reason', 'break_glass.review_note', 'entity_handles.sealed']) expect(names.has(plain), plain).toBe(false);
    const notNull = new Set(cols.filter((c) => c.attnotnull).map((c) => c.c));
    for (const req of ['session_events.payload_enc', 'approvals.title_enc', 'approvals.question_enc', 'approvals.options_enc', 'tool_writes.args_enc', 'space_grants.reason_enc', 'break_glass.reason_enc', 'entity_handles.sealed_enc']) expect(notNull.has(req), req).toBe(true);
    for (const optional of ['sessions.title_enc', 'approvals.answer_enc', 'tool_writes.result_enc', 'break_glass.review_note_enc']) expect(notNull.has(optional), optional).toBe(false);
    expect((await q(x, "select proname from pg_proc where proname like 'backfill\\_%' or proname in ('ops_crypto_plaintext_counts', 'ops_crypto_pending_counts', 'ops_backfill_window') order by 1")).rows.map((r) => r.proname)).toEqual(['backfill_identity_state']);
    expect((await q(x, "select to_regclass('crypto_backfill_window') as t")).rows[0]!.t).toBeNull();
    const role = (await q(x, "select rolcanlogin from pg_roles where rolname = 'guling_backfill'")).rows;
    expect(role.length === 0 || role[0]!.rolcanlogin === false).toBe(true);
    // Kept because another database (the main one, another scratch one) still holds its privileges: NOLOGIN and alerted.
    expect(alerts.some((a) => a.level === 'alert' && a.event === 'migrate.warning' && String(a.message).includes('guling_backfill still has privileges'))).toBe(role.length === 1);
    // The guard refuses every update again, even with the old backfill marker.
    const sid = randomUUID();
    await q(x, "insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose) values ($1, $2, $3, $4, $5, 'clinical')", [sid, s.tenantId, s.spaceId, s.memberId, s.instanceId]);
    await q(x, "insert into session_events (tenant_id, session_id, seq, type, payload_enc) values ($1, $2, 1, 'x', decode(repeat('01', 40), 'hex'))", [s.tenantId, sid]);
    await expect(
      x.owner.withOwner(async (tx) => {
        await tx.query("select set_config('guling.backfill', $1, true)", [`${sid}:1`]);
        await tx.query("update session_events set payload_enc = decode(repeat('02', 40), 'hex') where session_id = $1", [sid]);
      }),
    ).rejects.toThrow(/append-only/);
    await expect(q(x, "insert into session_events (tenant_id, session_id, seq, type) values ($1, $2, 2, 'x')", [s.tenantId, sid])).rejects.toMatchObject({ code: '23502' });
    // "answered" needs the encrypted answer and a decider.
    await expect(
      q(x, "insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title_enc, question_enc, options_enc, status, decided_by, expires_at) values ($1, $2, $3, $4, $5, 'question', decode(repeat('01', 40), 'hex'), decode(repeat('01', 40), 'hex'), decode(repeat('01', 40), 'hex'), 'answered', $5, now())", [randomUUID(), s.tenantId, sid, s.spaceId, s.memberId]),
    ).rejects.toMatchObject({ code: '23514' });
    // The length constraints are validated now.
    expect((await q(x, "select count(*)::int as n from pg_constraint where conname like '%\\_enc\\_length' and not convalidated")).rows[0]!.n).toBe(0);
  }, 120_000);
});
