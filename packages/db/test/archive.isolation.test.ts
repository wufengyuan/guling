// Spec 018 AC1, AC3 (T002): checkpoint, leaf, receipt and acknowledgement tables and their triggers; session_events
// hardening; the searchAudit session index; microseconds and payload::text agree with core.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eventsRoot, sessionEventHash } from '@guling/core';
import { FakeS3 } from '../../core/test/archive-fakes.ts';
import { migrate, PgCheckpointStore, PgSessionEventSource, registerAck } from '../src/index.ts';
import { addEvent, archiver, archiverDb, db, keys, newSession, newTenant, owner, tamper, type Fixture } from './archive-fixtures.ts';

const adb = archiverDb();
let A: Fixture;
let B: Fixture;
let session: string;

beforeAll(async () => {
  await migrate(db);
  A = await newTenant('arc-a');
  B = await newTenant('arc-b');
  session = await newSession(A);
  await addEvent(A, session, '合成问题');
  await addEvent(A, session, '合成回答');
  // Events must precede the instant cutoff (now − 1 minute): move them back as the owner, guard disabled.
  await tamper('session_events', ['session_events_guard'], "update session_events set created_at = created_at - interval '5 minutes' where session_id = $1", [session]);
  await archiver(adb, new FakeS3(), [A.tenantId]).service.runOnce({ cutoffNow: true });
});
afterAll(async () => {
  await adb.close();
  await db.close();
});

const asArchiver = <T>(tenantId: string, sql: string, params: unknown[] = []) => adb.withTenant(tenantId, (tx) => tx.query<T & Record<string, unknown>>(sql, params));
const latest = async (f: Fixture) => (await new PgCheckpointStore(adb).latest(f.tenantId, 1))[0]!;

describe('REQ-AUD-003 检查点表触发器（规格 018 AC1）', () => {
  it('the archiver wrote checkpoint 1 with its leaf; created_at is the transaction time', async () => {
    const cp = await latest(A);
    expect(cp).toMatchObject({ seq: 1, status: 'ok', eventsLeaves: 1, eventsRows: 2 });
    const leaves = await new PgCheckpointStore(adb).leavesOf(A.tenantId, 1);
    expect(leaves).toEqual([expect.objectContaining({ sessionId: session, from: 0, to: 2 })]);
    expect(cp.eventsRoot).toBe(eventsRoot(leaves.map((l) => l.leaf)));
  });

  it.each([
    ['a seq that does not follow', (c: Record<string, unknown>) => ({ ...c, seq: 3 }), /seq must follow/],
    ['a prev_hash that does not link', (c: Record<string, unknown>) => ({ ...c, prev_hash: 'a'.repeat(64) }), /prev_hash/],
    ['a cutoff not after the previous', (c: Record<string, unknown>) => ({ ...c, cutoff: new Date('2020-01-01T00:00:00Z') }), /cutoff must increase/],
    ['a cutoff in the future', (c: Record<string, unknown>) => ({ ...c, cutoff: new Date(Date.now() + 3_600_000) }), /future/],
    ['a hash that is not sha256(body)', (c: Record<string, unknown>) => ({ ...c, hash: 'b'.repeat(64) }), /sha256\(body\)/],
  ])('refuses %s', async (_n, change, error) => {
    const cp = await latest(A);
    const base = { seq: 2, cutoff: new Date(Date.now() - 1000), prev_hash: cp.hash, hash: cp.hash, body: cp.body };
    const c = change(base) as typeof base;
    await expect(
      asArchiver(A.tenantId, "insert into audit_checkpoints (tenant_id, seq, cutoff, status, audit_seq, audit_head, events_root, events_leaves, events_rows, anomalies, prev_hash, body, hash, kid, signature, created_at) values ($1, $2, $3, 'ok', $4, $5, $6, 0, 0, 0, $7, $8, $9, $10, $11, '2000-01-01')", [
        A.tenantId, c.seq, c.cutoff, cp.auditSeq, cp.auditHead, eventsRoot([]), c.prev_hash, c.body, c.hash, cp.kid, cp.signature,
      ]),
    ).rejects.toThrow(error);
  });

  it('a leaf can only join its checkpoint in the same transaction; from_seq must chain', async () => {
    await expect(asArchiver(A.tenantId, "insert into audit_checkpoint_leaves (tenant_id, checkpoint_seq, session_id, from_seq, to_seq, segment_hash, leaf, created_at) values ($1, 1, $2, 2, 3, $3, $3, now())", [A.tenantId, session, 'c'.repeat(64)])).rejects.toThrow(/same transaction/);
    // Even with the flag forged by hand, the checkpoint was not written in this transaction.
    await expect(
      adb.withTenant(A.tenantId, async (tx) => {
        await tx.query("select set_config('guling.checkpoint', $1, true)", [`${A.tenantId}:1`]);
        await tx.query("insert into audit_checkpoint_leaves (tenant_id, checkpoint_seq, session_id, from_seq, to_seq, segment_hash, leaf, created_at) values ($1, 1, $2, 2, 3, $3, $3, now())", [A.tenantId, session, 'c'.repeat(64)]);
      }),
    ).rejects.toThrow(/not written in this transaction/);
  });

  it('the commit-time root check refuses leaves that do not match (byte order, count)', async () => {
    const store = new PgCheckpointStore(adb);
    const prev = await latest(A);
    await expect(
      store.insert(A.tenantId, () => ({
        checkpoint: { ...prev, seq: 2, cutoff: new Date(Date.now() - 1000), prevHash: prev.hash, status: 'ok', eventsLeaves: 0, eventsRows: 0, eventsRoot: eventsRoot([]) },
        leaves: [{ sessionId: '00000000-0000-4000-8000-000000000001', from: 0, to: 1, segmentHash: 'd'.repeat(64), leaf: 'e'.repeat(64) }],
      })),
    ).rejects.toThrow();
    // Nothing was written.
    expect((await latest(A)).seq).toBe(1);
  });

  it('the four tables are append-only (owner included), force RLS, and show another tenant nothing', async () => {
    for (const t of ['audit_checkpoints', 'audit_checkpoint_leaves']) {
      await expect(owner(`update ${t} set tenant_id = tenant_id where tenant_id = $1`, [A.tenantId])).rejects.toThrow(/append-only/);
      await expect(owner(`delete from ${t} where tenant_id = $1`, [A.tenantId])).rejects.toThrow(/append-only/);
      await expect(owner(`truncate ${t} cascade`)).rejects.toThrow(/append-only/);
    }
    for (const t of ['audit_archive_receipts', 'audit_break_acks']) await expect(owner(`truncate ${t} cascade`)).rejects.toThrow(/append-only/);
    const forced = await owner("select relname from pg_class where relname in ('audit_checkpoints', 'audit_checkpoint_leaves', 'audit_archive_receipts', 'audit_break_acks') and relrowsecurity and relforcerowsecurity");
    expect(forced.rows).toHaveLength(4);
    expect((await asArchiver(B.tenantId, 'select * from audit_checkpoint_leaves where tenant_id = $1', [A.tenantId])).rows).toEqual([]);
    expect((await db.withTenant(B.tenantId, (tx) => tx.query('select * from audit_checkpoints where tenant_id = $1', [A.tenantId]))).rows).toEqual([]);
  });
});

describe('REQ-AUD-003 session_events 加固（规格 018 AC3）', () => {
  it('the application cannot write created_at; the database stamps now()', async () => {
    await expect(db.withTenant(A.tenantId, (tx) => tx.query("insert into session_events (tenant_id, session_id, seq, type, payload_enc, created_at) values ($1, $2, 3, 'x', decode(repeat('01', 40), 'hex'), '2001-01-01')", [A.tenantId, session]))).rejects.toThrow(/permission denied/);
    const stamped = await owner("insert into session_events (tenant_id, session_id, seq, type, payload_enc, created_at) values ($1, $2, 3, 'x', decode(repeat('01', 40), 'hex'), '2001-01-01') returning created_at > now() - interval '1 minute' as fresh", [A.tenantId, session]);
    expect(stamped.rows[0]!.fresh).toBe(true);
  });

  it('seq must be the session maximum plus one', async () => {
    await expect(db.withTenant(A.tenantId, (tx) => tx.query("insert into session_events (tenant_id, session_id, seq, type, payload_enc) values ($1, $2, 9, 'x', decode(repeat('01', 40), 'hex'))", [A.tenantId, session]))).rejects.toThrow(/maximum plus one/);
  });

  it('microseconds and the stored ciphertext (base64, guling-sessev-v2) read by the adapter hash the same as core', async () => {
    const rows = await new PgSessionEventSource(adb).all(A.tenantId, session);
    const stored = (await owner('select payload_enc from session_events where session_id = $1 order by seq', [session])).rows[0]!.payload_enc as Buffer;
    expect(rows[0]!.payloadB64).toBe(stored.toString('base64'));
    expect(rows[0]!.payloadB64).not.toContain('\n');
    expect(rows[0]!.payloadText).toBeUndefined();
    expect(rows[0]!.atMicros).toMatch(/^\d{16}$/);
    const leaf = (await new PgCheckpointStore(adb).leavesOf(A.tenantId, 1))[0]!;
    const { segmentOf } = await import('@guling/core');
    expect(segmentOf(A.tenantId, session, 0, rows.slice(0, 2)).leaf).toBe(leaf.leaf);
    expect(sessionEventHash(A.tenantId, session, rows[0]!)).toBe(sessionEventHash(A.tenantId, session, { ...rows[0]!, payloadB64: stored.toString('base64') }));
    expect(JSON.parse((await latest(A)).body).v).toBe(2);
  });
});

describe('REQ-AUD-002 审计查询的会话筛选索引（2.10 推迟项）', () => {
  it('the searchAudit session filter (target or payload after.sessionId) becomes a BitmapOr over both indexes', async () => {
    // Enough rows that an index pays off; synthetic, in a throw-away tenant.
    const C = await newTenant('arc-idx');
    await owner("insert into audit_events (tenant_id, type, actor, target, payload) select $1, 'test.event', 'system', 't-' || g, '{\"after\":{\"sessionId\":\"s-' || g || '\"}}' from generate_series(1, 2000) g", [C.tenantId]);
    await owner('analyze audit_events');
    const plan = await db.withTenant(C.tenantId, (tx) => tx.query<{ 'QUERY PLAN': string }>('explain select seq from audit_events where (target = $1 or audit_payload_session(payload) = $1) order by seq desc limit 50', ['s-7']));
    const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
    expect(text).toMatch(/BitmapOr/);
    expect(text).toMatch(/audit_events_target/);
    expect(text).toMatch(/audit_events_session/);
  });
});

/** Moves this session's events of the last two minutes back 5 minutes (before the instant cutoff). */
const back = (sid: string) => tamper('session_events', ['session_events_guard'], "update session_events set created_at = created_at - interval '5 minutes' where session_id = $1 and created_at > now() - interval '2 minutes'", [sid]);

describe('REQ-AUD-003 会话异常确认后继续出段（安全审查 M1）', () => {
  it('anomaly → --session acknowledgement → new event → the next checkpoint succeeds with the leaf starting at the watermark', async () => {
    const C = await newTenant('arc-ack');
    const k = keys();
    const s3 = new FakeS3();
    const run = () => archiver(adb, s3, [C.tenantId], k).service.runOnce({ cutoffNow: true });
    const sid = await newSession(C);
    await addEvent(C, sid);
    await addEvent(C, sid);
    await back(sid);
    await run();
    // A gap (seq 5 after 2), only possible for the owner with the sequence trigger off.
    await tamper('session_events', ['session_events_stamp'], "insert into session_events (tenant_id, session_id, seq, type, payload_enc, created_at) values ($1, $2, 5, 'message.delta', decode(repeat('01', 40), 'hex'), now() - interval '3 minutes')", [C.tenantId, sid]);
    await run();
    const second = (await new PgCheckpointStore(adb).latest(C.tenantId, 1))[0]!;
    expect(second.seq).toBe(2);
    expect(JSON.parse(second.body).sessionEvents.anomalies).toEqual([{ reason: 'session-gap', seq: 3, sessionId: sid }]);
    await registerAck(db, { tenantCode: C.code, target: { kind: 'session', sessionId: sid }, code: 'manual-review', ticket: 'OPS-M1' });
    await addEvent(C, sid);
    await back(sid);
    const r = await run();
    expect(r.alerts).not.toContain('audit.checkpoint-failed');
    const third = (await new PgCheckpointStore(adb).latest(C.tenantId, 1))[0]!;
    expect(third.seq).toBe(3);
    expect(JSON.parse(third.body)).toMatchObject({ status: 'ok', sessionEvents: { anomalies: [], leaves: 1, rows: 1 }, acks: [{ kind: 'session', sessionId: sid, watermark: 5 }] });
    expect((await new PgCheckpointStore(adb).leavesOf(C.tenantId, 3)).map((l) => [l.from, l.to])).toEqual([[5, 6]]);
  });
});
