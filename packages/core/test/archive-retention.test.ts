// Spec 018 AC11 (T006): the archiver purges only when everything is healthy, after recomputing the session's segments
// and the roots of the checkpoints around it.
import { describe, expect, it } from 'vitest';
import { alertsOf, DAY, FakeDb, FakeS3, makeService, TENANT } from './archive-fakes.ts';

const S1 = '00000000-0000-4000-8000-0000000000f1';
const S2 = '00000000-0000-4000-8000-0000000000f2';

async function healthy() {
  const db = new FakeDb();
  db.addAudit(TENANT);
  db.addEvent(TENANT, S1);
  db.addEvent(TENANT, S1);
  db.addEvent(TENANT, S2);
  const s3 = new FakeS3();
  const purgeCalls: string[] = [];
  db.purgeOutcome = (s) => {
    purgeCalls.push(s);
    return 'purged';
  };
  const made = makeService(db, s3);
  // First checkpoint covers the events; close the sessions afterwards; the next checkpoint's cutoff is after closing.
  await made.service.runOnce({ cutoffNow: true });
  db.advance(3_600_000);
  for (const s of [S1, S2]) db.sessions.get(s)!.closedAt = new Date(db.now.getTime() - 10 * 60_000);
  return { db, s3, purgeCalls, ...made };
}

describe('REQ-SES-009 保留期清理前的健康判定与重算（规格 018 AC11）', () => {
  it('healthy: recomputes each candidate and calls purge; the purged session leaves its leaves behind', async () => {
    const { db, service, purgeCalls } = await healthy();
    const r = await service.runOnce({ cutoffNow: true });
    expect(r.tenants[0]).toMatchObject({ healthy: true, purged: 2 });
    expect(purgeCalls.toSorted()).toEqual([S1, S2]);
    expect(db.leaves.get(TENANT)!.some((l) => l.sessionId === S1)).toBe(true);
  });

  it('an unresolved break: no purge call', async () => {
    const { db, service, purgeCalls } = await healthy();
    db.addAudit(TENANT).payload = '{"after":{"n":-9}}';
    const r = await service.runOnce({ cutoffNow: true });
    expect(r.tenants[0]!.healthy).toBe(false);
    expect(purgeCalls).toEqual([]);
  });

  it.each([
    ['probe', (s3: FakeS3) => void (s3.probeResult = { ok: false, step: 'shorten-allowed' })],
    ['reconciliation', (s3: FakeS3) => void s3.write(`audit/v1/${TENANT}/0000000099-000.ndjson`, Buffer.from('x'))],
    ['leaf comparison', (s3: FakeS3) => {
      const get = s3.get.bind(s3);
      s3.get = async (k, v) => Buffer.from((await get(k, v)).toString().replace(/"from":\d+/g, '"from":77'));
    }],
  ])('%s failing: no purge call', async (_n, breakIt) => {
    const { db, s3, keys, purgeCalls } = await healthy();
    db.addEvent(TENANT, '00000000-0000-4000-8000-0000000000f3');
    breakIt(s3);
    // A fresh process: the probe result is not cached yet.
    const { service } = makeService(db, s3, { keys });
    const r = await service.runOnce({ cutoffNow: true });
    expect(r.tenants[0]!.healthy).toBe(false);
    expect(purgeCalls).toEqual([]);
  });

  it('a rewritten covered event or a smuggled leaf: session.purge-mismatch and no purge for that session', async () => {
    const { db, service, logs, purgeCalls } = await healthy();
    db.events.get(TENANT)!.get(S1)![0]!.payloadText = '{"text":"改写"}';
    await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toContain('session.purge-mismatch');
    expect(purgeCalls).toEqual([S2]);
  });

  it('a window checkpoint whose root no longer matches its leaves: mismatch', async () => {
    const { db, service, logs, purgeCalls } = await healthy();
    db.leaves.get(TENANT)!.push({ checkpointSeq: 1, sessionId: '00000000-0000-4000-8000-0000000000ff', from: 0, to: 1, segmentHash: 'a'.repeat(64), leaf: 'b'.repeat(64) });
    await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toContain('session.purge-mismatch');
    expect(purgeCalls).toEqual([]);
  });

  it('a session whose anomaly was acknowledged is kept; database refusals are counted, not alerted', async () => {
    const { db, service, logs, purgeCalls } = await healthy();
    db.addAck(TENANT, { kind: 'session', checkpointSeq: null, sessionId: S1, watermark: 2, objects: null, rebaseSeq: null, rebaseHead: null });
    db.purgeOutcome = (s) => {
      purgeCalls.push(s);
      return 'review-pending';
    };
    const r = await service.runOnce({ cutoffNow: true });
    expect(r.tenants[0]!.notPurged).toEqual({ acknowledged: 1, 'review-pending': 1 });
    expect(purgeCalls).toEqual([S2]);
    expect(alertsOf(logs).filter((e) => e.startsWith('session.'))).toEqual([]);
  });

  it('at most 500 candidates per tenant and round', async () => {
    const { db, service, purgeCalls } = await healthy();
    for (let i = 0; i < 600; i++) db.sessions.set(`00000000-0000-4000-9000-${String(i).padStart(12, '0')}`, { createdAt: new Date(db.now.getTime() - 2 * DAY), closedAt: new Date(db.now.getTime() - DAY) });
    await service.runOnce({ cutoffNow: true });
    expect(purgeCalls.length).toBe(500);
  });

  it('a purge that throws is session.purge-failed; the next session continues', async () => {
    const { db, service, logs } = await healthy();
    let first = true;
    const purge = db.retentionPort.purge;
    db.retentionPort.purge = async (t, s) => {
      if (first) {
        first = false;
        throw new Error('audit write failed');
      }
      return purge(t, s);
    };
    const r = await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toContain('session.purge-failed');
    expect(r.tenants[0]!.purged).toBe(1);
  });
});
