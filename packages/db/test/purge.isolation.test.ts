// Spec 018 AC10, AC11 (T002): closed_at owned by the database, set_tenant_session_retention, sessions_to_purge and
// purge_session's conditions, deletions and audit; the session_events guard.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeS3 } from '../../core/test/archive-fakes.ts';
import { migrate, PgCheckpointStore, PgRetentionStore, registerAck } from '../src/index.ts';
import { addEvent, archiver, archiverDb, closeSession, db, keys, newSession, newTenant, owner, tamper, type Fixture } from './archive-fixtures.ts';

const adb = archiverDb();
const s3 = new FakeS3();
const k = keys();
afterAll(async () => {
  await adb.close();
  await db.close();
});
beforeAll(async () => {
  await migrate(db);
});

/** A tenant with retention 186 days already in force (cooling period moved into the past by the owner). */
async function tenantWithRetention(): Promise<Fixture> {
  const f = await newTenant('purge');
  await db.withTenant(f.tenantId, (tx) => tx.query('select * from set_tenant_session_retention(186, $1)', [f.adminId]));
  await owner("update tenants set session_purge_not_before = now() - interval '1 minute' where id = $1", [f.tenantId]);
  return f;
}

/** A closed session with two events, closed 200 days ago, covered and archived by a fresh checkpoint. */
async function expiredSession(f: Fixture, opts: { archive?: boolean } = {}): Promise<string> {
  const s = await newSession(f);
  await addEvent(f, s);
  await addEvent(f, s);
  await closeSession(f, s);
  await tamper('session_events', ['session_events_guard'], "update session_events set created_at = created_at - interval '5 minutes' where session_id = $1", [s]);
  await tamper('sessions', ['sessions_closed_at'], "update sessions set closed_at = now() - interval '200 days', created_at = now() - interval '201 days' where id = $1", [s]);
  if (opts.archive !== false) {
    // Archive with purging held back (cooling period in force), so the test calls purge_session itself.
    await owner("update tenants set session_purge_not_before = now() + interval '1 day' where id = $1", [f.tenantId]);
    await archiver(adb, s3, [f.tenantId], k).service.runOnce({ cutoffNow: true });
    await owner("update tenants set session_purge_not_before = now() - interval '1 minute' where id = $1", [f.tenantId]);
  }
  return s;
}

const purge = (f: Fixture, s: string, lag = 3) => new PgRetentionStore(adb).purge(f.tenantId, s, lag);

describe('REQ-SES-009 closed_at 由数据库独占写入（规格 018 AC11）', () => {
  it('back-dating is refused for the application; the first close or interruption stamps it once', async () => {
    const f = await newTenant('closed');
    const s = await newSession(f);
    await expect(db.withTenant(f.tenantId, (tx) => tx.query("update sessions set closed_at = '2001-01-01' where id = $1", [s]))).rejects.toThrow(/permission denied/);
    await closeSession(f, s, 'interrupted');
    const first = (await owner('select closed_at from sessions where id = $1', [s])).rows[0]!.closed_at as Date;
    expect(first).toBeInstanceOf(Date);
    await new Promise((r) => setTimeout(r, 20));
    await closeSession(f, s, 'closed');
    expect(((await owner('select closed_at from sessions where id = $1', [s])).rows[0]!.closed_at as Date).getTime()).toBe(first.getTime());
    // Even the owner cannot rewrite it through an update (the trigger keeps the old value).
    await owner("update sessions set closed_at = '2001-01-01' where id = $1", [s]);
    expect(((await owner('select closed_at from sessions where id = $1', [s])).rows[0]!.closed_at as Date).getTime()).toBe(first.getTime());
  });
});

describe('REQ-SES-009 保留期配置函数（规格 018 AC10）', () => {
  it('default null; the first setting and shortening are pending for 7 days; extension applies at once; audited inside', async () => {
    const f = await newTenant('ret');
    const set = (days: number | null) => db.withTenant(f.tenantId, (tx) => tx.query<{ before_days: number | null; effective_days: number | null; pending_days: number | null; purge_not_before: Date | null }>('select * from set_tenant_session_retention($1, $2)', [days, f.adminId]));
    expect((await owner('select session_retention_days from tenants where id = $1', [f.tenantId])).rows[0]!.session_retention_days).toBeNull();
    const first = (await set(400)).rows[0]!;
    expect(first).toMatchObject({ before_days: null, effective_days: null, pending_days: 400 });
    expect(first.purge_not_before!.getTime()).toBeGreaterThan(Date.now() + 6.9 * 86_400_000);
    const cooling = first.purge_not_before!.getTime();
    // Extending (back to never) applies at once and leaves the cooling period alone.
    const never = (await set(null)).rows[0]!;
    expect(never).toMatchObject({ effective_days: null, pending_days: null });
    expect(never.purge_not_before!.getTime()).toBe(cooling);
    const audits = (await owner("select payload from audit_events where tenant_id = $1 and type = 'tenant.retention-changed' order by audit_events.seq", [f.tenantId])).rows;
    expect(audits).toHaveLength(2);
    expect(JSON.parse(audits[0]!.payload as string)).toMatchObject({ after: { pendingDays: 400, requestedDays: 400 }, before: { days: null } });
    await expect(set(185)).rejects.toThrow(/186 and 3650/);
    await expect(set(3651)).rejects.toThrow(/186 and 3650/);
    await expect(db.withTenant(f.tenantId, (tx) => tx.query('select * from set_tenant_session_retention(400, $1)', [f.memberId]))).rejects.toThrow(/tenant administrator/);
    await expect(db.withTenant(f.tenantId, (tx) => tx.query('update tenants set session_retention_days = 186 where id = $1', [f.tenantId]))).rejects.toThrow(/permission denied/);
  });

  it('an audit failure rolls the change back', async () => {
    const f = await newTenant('ret-fail');
    await expect(
      db.withOwner(async (tx) => {
        await tx.query("select set_config('app.tenant_id', $1, true)", [f.tenantId]);
        await tx.query('alter table audit_events add constraint tmp_block check (type <> $$tenant.retention-changed$$) not valid');
        try {
          await tx.query('select * from set_tenant_session_retention(400, $1)', [f.adminId]);
        } finally {
          await tx.query('alter table audit_events drop constraint tmp_block');
        }
      }),
    ).rejects.toThrow();
    expect((await owner('select session_pending_retention_days from tenants where id = $1', [f.tenantId])).rows[0]!.session_pending_retention_days).toBeNull();
  });
});

describe('REQ-SES-009 purge_session 逐条件复核（规格 018 AC11）', () => {
  it('purges an expired, covered, archived session: deletes rows by tenant, keeps audit/checkpoints/leaves, writes session.purged', async () => {
    const f = await tenantWithRetention();
    const s = await expiredSession(f);
    const before = (await owner('select count(*)::int as n from audit_checkpoint_leaves where session_id = $1', [s])).rows[0]!.n;
    const r = await purge(f, s);
    expect(r).toMatchObject({ outcome: 'purged', events: 2 });
    expect((await owner('select count(*)::int as n from session_events where session_id = $1', [s])).rows[0]!.n).toBe(0);
    expect((await owner('select count(*)::int as n from sessions where id = $1', [s])).rows[0]!.n).toBe(0);
    expect((await owner('select count(*)::int as n from audit_checkpoint_leaves where session_id = $1', [s])).rows[0]!.n).toBe(before);
    const audit = (await owner("select actor, payload from audit_events where tenant_id = $1 and type = 'session.purged' and target = $2", [f.tenantId, s])).rows[0]!;
    expect(audit.actor).toBe('system');
    expect(JSON.parse(audit.payload as string)).toMatchObject({ after: { events: 2, maxSeq: 2, retentionDays: 186, sessionId: s } });
    expect(audit.payload).not.toMatch(/title|合成事件/);
  });

  it('is a candidate only when expired; historical interrupted sessions without closed_at never are', async () => {
    const f = await tenantWithRetention();
    const s = await expiredSession(f);
    const legacy = await newSession(f);
    await tamper('sessions', ['sessions_closed_at'], "update sessions set status = 'interrupted', closed_at = null where id = $1", [legacy]);
    const ids = await new PgRetentionStore(adb).candidates(f.tenantId, 500);
    expect(ids).toContain(s);
    expect(ids).not.toContain(legacy);
  });

  it.each([
    ['not-ended', async (f: Fixture, s: string) => void (await tamper('sessions', ['sessions_closed_at'], "update sessions set status = 'active' where id = $1", [s]))],
    ['not-expired', async (_f: Fixture, s: string) => void (await tamper('sessions', ['sessions_closed_at'], "update sessions set closed_at = now() - interval '10 days' where id = $1", [s]))],
    ['retention-off', async (f: Fixture) => void (await owner('update tenants set session_retention_days = null, session_pending_retention_days = null where id = $1', [f.tenantId]))],
    ['cooling', async (f: Fixture) => void (await owner("update tenants set session_purge_not_before = now() + interval '1 day' where id = $1", [f.tenantId]))],
    ['pending', async (f: Fixture, s: string) => void (await owner("insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title_enc, question_enc, options_enc, expires_at) values ($1, $2, $3, $4, $5, 'question', decode(repeat('01', 40), 'hex'), decode(repeat('01', 40), 'hex'), decode(repeat('01', 40), 'hex'), now() + interval '1 day')", [randomUUID(), f.tenantId, s, f.spaceId, f.memberId]))],
    ['pending', async (f: Fixture, s: string) => {
      const a = randomUUID();
      await owner("insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title_enc, question_enc, options_enc, status, expires_at) values ($1, $2, $3, $4, $5, 'write', decode(repeat('01', 40), 'hex'), decode(repeat('01', 40), 'hex'), decode(repeat('01', 40), 'hex'), 'cancelled', now())", [a, f.tenantId, s, f.spaceId, f.memberId]);
      await owner("insert into tool_writes (tenant_id, approval_id, connector, tool, args_enc, status) values ($1, $2, 'synth', 'note_write', decode(repeat('01', 40), 'hex'), 'unknown')", [f.tenantId, a]);
    }],
    ['review-pending', async (f: Fixture, s: string) => void (await owner("insert into break_glass (id, tenant_id, session_id, space_id, member_id, reason_enc, minutes, expires_at, started_at) values (gen_random_uuid(), $1, $2, $3, $4, decode(repeat('01', 40), 'hex'), 10, now(), now() - interval '10 minutes')", [f.tenantId, s, f.spaceId, f.memberId]))],
    ['review-pending', async (f: Fixture, s: string) => void (await owner("insert into break_glass (id, tenant_id, session_id, space_id, member_id, reason_enc, minutes, expires_at, started_at, ended_at, end_reason) values (gen_random_uuid(), $1, $2, $3, $4, decode(repeat('01', 40), 'hex'), 10, now(), now() - interval '10 minutes', now(), 'user')", [f.tenantId, s, f.spaceId, f.memberId]))],
    ['not-covered', async (f: Fixture, s: string) => void (await owner("insert into session_events (tenant_id, session_id, seq, type, payload_enc) values ($1, $2, 3, 'x', decode(repeat('01', 40), 'hex'))", [f.tenantId, s]))],
  ])('refuses: %s', async (outcome, arrange) => {
    const f = await tenantWithRetention();
    const s = await expiredSession(f);
    await arrange(f, s);
    expect((await purge(f, s)).outcome).toBe(outcome);
    expect((await owner('select count(*)::int as n from sessions where id = $1', [s])).rows[0]!.n).toBe(1);
  });

  it('refuses not-archived, lagging (p_max_lag_days capped at 30) and chain-broken', async () => {
    const f = await tenantWithRetention();
    const s = await expiredSession(f, { archive: false });
    // A checkpoint without receipts (probe failing: nothing archived).
    const failing = new FakeS3();
    failing.probeResult = { ok: false, step: 'synthetic' };
    await archiver(adb, failing, [f.tenantId], k).service.runOnce({ cutoffNow: true });
    expect((await purge(f, s)).outcome).toBe('not-archived');
    const g = await tenantWithRetention();
    const t = await expiredSession(g);
    await tamper('audit_checkpoints', ['audit_checkpoints_no_update'], "update audit_checkpoints set cutoff = now() - interval '40 days' where tenant_id = $1", [g.tenantId]);
    await tamper('sessions', ['sessions_closed_at'], "update sessions set closed_at = now() - interval '200 days' where id = $1", [t]);
    expect((await purge(g, t, 3)).outcome).toBe('lagging');
    expect((await purge(g, t, 99)).outcome).toBe('lagging');
    const h = await tenantWithRetention();
    const u = await expiredSession(h);
    await tamper('audit_checkpoints', ['audit_checkpoints_no_update'], "update audit_checkpoints set status = 'broken' where tenant_id = $1", [h.tenantId]);
    expect((await purge(h, u)).outcome).toBe('chain-broken');
  });

  it('another tenant\'s session is not found; no tenant context is an error; reviewed break-glass rows go with the session', async () => {
    const f = await tenantWithRetention();
    const s = await expiredSession(f);
    const other = await newTenant('purge-other');
    expect((await purge(other, s)).outcome).toBe('not-found');
    await expect(adb.withPlatform((tx) => tx.query('select * from purge_session($1, 3)', [s]))).rejects.toThrow(/tenant context/);
    const reviewer = randomUUID();
    await owner("insert into members (id, tenant_id, login, display_name, tenant_roles) values ($1, $2, 'aud', '审计员（合成）', '{auditor}')", [reviewer, f.tenantId]);
    await owner("insert into break_glass (id, tenant_id, session_id, space_id, member_id, reason_enc, minutes, expires_at, started_at, ended_at, end_reason, review_status, reviewed_by, reviewed_at) values (gen_random_uuid(), $1, $2, $3, $4, decode(repeat('01', 40), 'hex'), 10, now(), now() - interval '10 minutes', now(), 'user', 'appropriate', $5, now())", [f.tenantId, s, f.spaceId, f.memberId, reviewer]);
    expect(await purge(f, s)).toMatchObject({ outcome: 'purged' });
    expect((await owner('select count(*)::int as n from break_glass where session_id = $1', [s])).rows[0]!.n).toBe(0);
  });
});

/** Moves this session's recent events back 5 minutes (before the instant cutoff). */
const back = (s: string) => tamper('session_events', ['session_events_guard'], "update session_events set created_at = created_at - interval '5 minutes' where session_id = $1 and created_at > now() - interval '2 minutes'", [s]);

describe('REQ-SES-009 已确认的会话异常永不清理（安全审查 R1）', () => {
  it('anomaly → session acknowledgement → new event → checkpoint and archive → acknowledged, nothing deleted', async () => {
    const f = await tenantWithRetention();
    const hold = (on: boolean) => owner(`update tenants set session_purge_not_before = now() ${on ? '+' : '-'} interval '1 day' where id = $1`, [f.tenantId]);
    const run = async () => {
      await hold(true);
      await archiver(adb, s3, [f.tenantId], k).service.runOnce({ cutoffNow: true });
      await hold(false);
    };
    const s = await newSession(f);
    await addEvent(f, s);
    await addEvent(f, s);
    await back(s);
    await run();
    await tamper('session_events', ['session_events_stamp'], "insert into session_events (tenant_id, session_id, seq, type, payload_enc, created_at) values ($1, $2, 5, 'message.delta', decode(repeat('01', 40), 'hex'), now() - interval '3 minutes')", [f.tenantId, s]);
    await run();
    await registerAck(db, { tenantCode: f.code, target: { kind: 'session', sessionId: s }, code: 'manual-review', ticket: 'OPS-R1' });
    await addEvent(f, s);
    await closeSession(f, s);
    await back(s);
    await run();
    // Leaves resume at the watermark and reach the top: only the acknowledgement keeps it from looking covered.
    const leaves = await new PgCheckpointStore(adb).segmentsOf(f.tenantId, s);
    expect(leaves.map((l) => [l.from, l.to])).toEqual([[0, 2], [5, 6]]);
    await tamper('sessions', ['sessions_closed_at'], "update sessions set closed_at = now() - interval '200 days', created_at = now() - interval '201 days' where id = $1", [s]);
    expect((await purge(f, s)).outcome).toBe('acknowledged');
    expect((await owner('select count(*)::int as n from session_events where session_id = $1', [s])).rows[0]!.n).toBe(4);
    expect((await owner('select count(*)::int as n from sessions where id = $1', [s])).rows[0]!.n).toBe(1);
  });
});

describe('REQ-SES-009 session_events 守护（规格 018 AC11）', () => {
  it('UPDATE, DELETE and TRUNCATE are refused, the owner included; neither role has delete grants', async () => {
    const f = await newTenant('guard');
    const s = await newSession(f);
    await addEvent(f, s);
    await expect(owner("update session_events set type = 'x' where session_id = $1", [s])).rejects.toThrow(/append-only/);
    await expect(owner('delete from session_events where session_id = $1', [s])).rejects.toThrow(/append-only/);
    await expect(owner('truncate session_events cascade')).rejects.toThrow(/append-only/);
    const grants = await owner("select grantee, table_name from information_schema.role_table_grants where privilege_type = 'DELETE' and grantee in ('guling_app', 'guling_archiver') and table_name in ('sessions', 'session_events', 'approvals', 'tool_writes', 'break_glass', 'kernel_credentials')");
    expect(grants.rows).toEqual([]);
  });
});
