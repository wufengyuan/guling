// Spec 018 AC7 (T007): `pnpm audit:verify --deep` findings, and the truncation hint of both verification modes
// (2.8 deferral). Each scenario tampers with its own synthetic tenant as the owner.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeS3 } from '../../core/test/archive-fakes.ts';
import { deepVerify, migrate, PgAuditSink, truncationHint, verifyChainStreaming } from '../src/index.ts';
import { addEvent, archiver, archiverDb, closeSession, db, keys, newSession, newTenant, owner, tamper, type Fixture } from './archive-fixtures.ts';

const adb = archiverDb();
const k = keys();
beforeAll(async () => {
  await migrate(db);
});
afterAll(async () => {
  await adb.close();
  await db.close();
});

async function covered(): Promise<{ f: Fixture; s: string }> {
  const f = await newTenant('deep');
  const s = await newSession(f);
  await addEvent(f, s);
  await addEvent(f, s);
  await closeSession(f, s);
  await tamper('session_events', ['session_events_guard'], "update session_events set created_at = created_at - interval '5 minutes' where session_id = $1", [s]);
  await archiver(adb, new FakeS3(), [f.tenantId], k).service.runOnce({ cutoffNow: true });
  return { f, s };
}

describe('REQ-AUD-002 / REQ-AUD-003 audit:verify --deep（规格 018 AC7）', () => {
  it('a clean tenant has no findings and reports the history', async () => {
    const { f } = await covered();
    const r = await deepVerify(db, f.tenantId, k.keyring);
    expect(r).toMatchObject({ problems: [], checkpoints: 1, sessions: 1, history: { breaks: 0, acks: 0, lastAckCheckpoint: null } });
  });

  it('finds a rewritten covered session event', async () => {
    const { f, s } = await covered();
    await tamper('session_events', ['session_events_guard'], "update session_events set payload_enc = decode(repeat('02', 40), 'hex') where session_id = $1 and seq = 1", [s]);
    expect((await deepVerify(db, f.tenantId, k.keyring)).problems).toEqual([expect.stringContaining('does not recompute')]);
  });

  it('finds a whole session deleted without a session.purged audit', async () => {
    const { f, s } = await covered();
    await tamper('session_events', ['session_events_guard'], 'delete from session_events where session_id = $1', [s]);
    expect((await deepVerify(db, f.tenantId, k.keyring)).problems).toEqual([expect.stringContaining('叶子有、行无')]);
    // With the purge audit it is a normal purge.
    await new PgAuditSink(db).record({ type: 'session.purged', tenantId: f.tenantId, actor: 'system', target: s, after: { synthetic: true } });
    expect((await deepVerify(db, f.tenantId, k.keyring)).problems).toEqual([]);
  });

  it('finds a leaf added afterwards (triggers disabled by the owner): root and count no longer match', async () => {
    const { f } = await covered();
    await tamper('audit_checkpoint_leaves', ['audit_checkpoint_leaves_guard', 'audit_checkpoint_leaves_root'], "insert into audit_checkpoint_leaves (tenant_id, checkpoint_seq, session_id, from_seq, to_seq, segment_hash, leaf, created_at) values ($1, 1, '00000000-0000-4000-8000-0000000000ab', 0, 1, $2, $2, now())", [f.tenantId, 'a'.repeat(64)]);
    const problems = (await deepVerify(db, f.tenantId, k.keyring)).problems;
    expect(problems).toEqual(expect.arrayContaining([expect.stringContaining('根或叶子数')]));
  });

  it('finds a segment outside the time rule and a checkpoint signature that does not verify', async () => {
    const { f, s } = await covered();
    await tamper('session_events', ['session_events_guard'], "update session_events set created_at = now() + interval '1 hour' where session_id = $1 and seq = 2", [s]);
    expect((await deepVerify(db, f.tenantId, k.keyring)).problems).toEqual(expect.arrayContaining([expect.stringContaining('does not recompute')]));
    const other = keys();
    expect((await deepVerify(db, f.tenantId, other.keyring)).problems).toEqual(expect.arrayContaining([expect.stringContaining('signature')]));
  });
});

describe('REQ-AUD-002 截断提示（2.8 推迟项）', () => {
  it('an empty chain or one not starting with tenant.created hints at truncation', async () => {
    const f = await newTenant('trunc');
    const chain = await verifyChainStreaming(db, f.tenantId);
    expect(chain).toMatchObject({ ok: true, firstType: 'tenant.created' });
    expect(truncationHint(chain)).toBe(false);
    expect(truncationHint({ count: 0, firstType: undefined })).toBe(true);
    const g = await owner("insert into tenants (code, name) values ('trunc-' || substr(md5(random()::text), 1, 8), 'x') returning id::text");
    const id = g.rows[0]!.id as string;
    await new PgAuditSink(db).record({ type: 'member.created', tenantId: id, actor: 'system', target: 'x' });
    expect(truncationHint(await verifyChainStreaming(db, id))).toBe(true);
  });

  it('streams the chain in order beyond text ordering (seq 10 after 9)', async () => {
    const f = await newTenant('order');
    for (let i = 0; i < 11; i++) await new PgAuditSink(db).record({ type: 'test.event', tenantId: f.tenantId, actor: 'system', target: `t-${i}` });
    expect(await verifyChainStreaming(db, f.tenantId)).toMatchObject({ ok: true, count: 12 });
  });
});
