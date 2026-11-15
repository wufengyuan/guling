// Spec 018 AC2, AC3, AC5 (T002 / T007): acknowledgements are owner-only, append-only, constrained per kind, and always
// written together with their audit.break-acked row.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeS3 } from '../../core/test/archive-fakes.ts';
import { AckError, migrate, registerAck } from '../src/index.ts';
import { addEvent, archiver, archiverDb, db, keys, newSession, newTenant, owner, tamper, type Fixture } from './archive-fixtures.ts';

const adb = archiverDb();
const k = keys();
let A: Fixture;
let session: string;
beforeAll(async () => {
  await migrate(db);
  A = await newTenant('ack');
  session = await newSession(A);
  await addEvent(A, session);
  await tamper('session_events', ['session_events_guard'], "update session_events set created_at = created_at - interval '5 minutes' where session_id = $1", [session]);
  await archiver(adb, new FakeS3(), [A.tenantId], k).service.runOnce({ cutoffNow: true });
});
afterAll(async () => {
  await adb.close();
  await db.close();
});

const acks = () => owner('select kind, seq::int, code, ticket from audit_break_acks where tenant_id = $1 order by audit_break_acks.seq', [A.tenantId]);
const ackAudits = () => owner("select payload from audit_events where tenant_id = $1 and type = 'audit.break-acked' order by audit_events.seq", [A.tenantId]);

describe('REQ-AUD-003 断点确认（规格 018 AC2）', () => {
  it('format rules: code and ticket are not free text', async () => {
    await expect(registerAck(db, { tenantCode: A.code, target: { kind: 'chain', checkpointSeq: 1 }, code: 'Free Text', ticket: 'T-1' })).rejects.toBeInstanceOf(AckError);
    await expect(registerAck(db, { tenantCode: A.code, target: { kind: 'chain', checkpointSeq: 1 }, code: 'restored', ticket: '工单 1' })).rejects.toBeInstanceOf(AckError);
  });

  it('a chain acknowledgement must name a broken checkpoint; nothing (ack or audit) is written otherwise', async () => {
    await expect(registerAck(db, { tenantCode: A.code, target: { kind: 'chain', checkpointSeq: 1 }, code: 'false-positive', ticket: 'OPS-1' })).rejects.toThrow(/broken checkpoint/);
    expect((await acks()).rows).toEqual([]);
    expect((await ackAudits()).rows).toEqual([]);
  });

  it('chain: registered with the current head and its audit row in one transaction', async () => {
    await tamper('audit_checkpoints', ['audit_checkpoints_no_update'], "update audit_checkpoints set status = 'broken' where tenant_id = $1 and seq = 1", [A.tenantId]);
    const r = await registerAck(db, { tenantCode: A.code, target: { kind: 'chain', checkpointSeq: 1 }, code: 'restored-from-backup', ticket: 'OPS-2' });
    expect(r.seq).toBe(1);
    const row = (await owner('select rebase_seq::int, rebase_head, hash, body from audit_break_acks where tenant_id = $1 and id = $2', [A.tenantId, r.id])).rows[0]!;
    const head = (await owner('select hash from audit_events where tenant_id = $1 and seq = $2', [A.tenantId, row.rebase_seq])).rows[0]!;
    expect(row.rebase_head).toBe(head.hash);
    expect(JSON.parse((await ackAudits()).rows.at(-1)!.payload as string)).toMatchObject({ after: { kind: 'chain', checkpointSeq: 1, code: 'restored-from-backup', ticket: 'OPS-2', ackHash: r.hash } });
  });

  it('session: only for a session the newest checkpoint lists as anomalous', async () => {
    await expect(registerAck(db, { tenantCode: A.code, target: { kind: 'session', sessionId: session }, code: 'manual-review', ticket: 'OPS-3' })).rejects.toThrow(/最新检查点没有列出/);
  });

  it('archive: records the objects seen; trigger-assigned sequence continues', async () => {
    const r = await registerAck(db, { tenantCode: A.code, target: { kind: 'archive', checkpointSeq: 1, objects: [{ key: `audit/v1/${A.tenantId}/0000000001-000.ndjson`, versionId: 'v-synthetic' }] }, code: 'storage-restore', ticket: 'OPS-4' });
    expect(r.seq).toBe(2);
    expect((await acks()).rows.map((a) => a.kind)).toEqual(['chain', 'archive']);
  });

  it('per-kind columns are constrained; the table is owner-insert only and append-only', async () => {
    await expect(owner("insert into audit_break_acks (tenant_id, seq, kind, checkpoint_seq, code, ticket, body, hash) values ($1, 0, 'session', 1, 'abc', 'T-1', '{}', encode(sha256('{}'), 'hex'))", [A.tenantId])).rejects.toThrow(/audit_break_acks_session|watermark/);
    await expect(db.withTenant(A.tenantId, (tx) => tx.query("insert into audit_break_acks (tenant_id, seq, kind, code, ticket, body, hash) values ($1, 0, 'chain', 'abc', 'T-1', '{}', 'x')", [A.tenantId]))).rejects.toThrow(/permission denied/);
    await expect(owner('delete from audit_break_acks where tenant_id = $1', [A.tenantId])).rejects.toThrow(/append-only/);
  });

  it('an audit failure rolls the acknowledgement back', async () => {
    const before = (await acks()).rows.length;
    await owner("alter table audit_events add constraint tmp_block_ack check (type <> 'audit.break-acked') not valid");
    try {
      await expect(registerAck(db, { tenantCode: A.code, target: { kind: 'archive', checkpointSeq: 1, objects: [{ key: 'k', versionId: 'v' }] }, code: 'storage-restore', ticket: 'OPS-5' })).rejects.toThrow();
    } finally {
      await owner('alter table audit_events drop constraint tmp_block_ack');
    }
    expect((await acks()).rows.length).toBe(before);
  });
});
