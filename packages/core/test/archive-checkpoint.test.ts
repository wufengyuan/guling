// Spec 018 AC1–AC6 (T004 / T006): checkpoint digest, known answers, catch-up, breaks and acknowledgements, archiving.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { INTL, SM, verifiersFor } from '@guling/crypto';
import {
  breaksAfter,
  canonicalJson,
  checkpointBody,
  checkpointHash,
  checkpointProblems,
  coverageProblem,
  eventsRoot,
  historyAfter,
  objectKey,
  parseCheckpointBody,
  partHeader,
  type CheckpointBody,
} from '../src/index.ts';
import { computeKat } from './archive-kat.ts';
import { alertsOf, DAY, FakeDb, FakeS3, keyMaterial, makeService, TENANT, TENANT_B } from './archive-fakes.ts';

const S1 = '00000000-0000-4000-8000-0000000000e1';
const S2 = '00000000-0000-4000-8000-0000000000e2';
const bodyOf = (db: FakeDb, seq: number, tenant = TENANT) => parseCheckpointBody(db.cps(tenant).find((c) => c.seq === seq)!.body)!;
const SM_VERSIONS = verifiersFor(SM).checkpointVersions;

describe('REQ-AUD-003 检查点摘要：已知答案向量与规范文本（规格 018 AC1、AC3）', () => {
  it('known-answer vectors match the verifier\'s kat.json (row hash, segment, leaf, byte-ordered root, empty root, lower-cased ids)', () => {
    const kat = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../../tools/forensics/test/kat.json'), 'utf8')) as unknown;
    expect(computeKat()).toEqual(kat);
    const k = computeKat();
    expect(k.root).toBe(eventsRoot([k.input.extraLeaves[1]!, k.leaf, k.input.extraLeaves[0]!]));
    expect(k.input.sessionId).not.toBe(k.input.sessionId.toLowerCase());
  });

  it('canonical body: sorted keys, no whitespace, strict parse refuses unknown fields and non-canonical text', () => {
    const body: CheckpointBody = {
      v: 1,
      kind: 'guling-audit-checkpoint',
      tenantId: TENANT,
      seq: 1,
      cutoff: '2026-11-10T00:00:00.000Z',
      createdAt: '2026-11-10T00:10:03.120Z',
      prevHash: '0'.repeat(64),
      audit: { alg: 'sha256', seq: 0, head: '0'.repeat(64) },
      sessionEvents: { alg: 'sha256', leaves: 0, rows: 0, root: eventsRoot([]), anomalies: [] },
      status: 'ok',
      breaks: [],
      acks: [],
      history: { breaks: 0, acks: 0, lastAckCheckpoint: null },
      sig: { alg: 'Ed25519', kid: '0123456789abcdef' },
    };
    const text = checkpointBody(body);
    expect(text).toBe(canonicalJson(body));
    expect(text.startsWith('{"acks":[],"audit":{"alg":"sha256","head":')).toBe(true);
    expect(parseCheckpointBody(text)).toEqual(body);
    expect(parseCheckpointBody(JSON.stringify(body))).toBeUndefined(); // key order
    expect(parseCheckpointBody(text.replace('"v":1', '"v":1,"x":1'))).toBeUndefined();
    expect(parseCheckpointBody(checkpointBody({ ...body, status: 'broken' }))).toBeUndefined(); // broken without breaks
    expect(() => checkpointBody({ ...body, breaks: Array.from({ length: 2000 }, () => ({ detectedAt: 1, auditSeq: 1, reason: 'gap' as const })), status: 'broken' })).toThrow(/64 KiB/);
  });

  it('breaks carry over until a chain acknowledgement; history accumulates', () => {
    const b1 = { detectedAt: 3, auditSeq: 7, reason: 'chain-mismatch' as const };
    expect(breaksAfter([], [b1], [])).toEqual({ status: 'broken', breaks: [b1] });
    expect(breaksAfter([b1], [], [])).toEqual({ status: 'broken', breaks: [b1] });
    expect(breaksAfter([b1], [], [{ ackId: '00000000-0000-4000-8000-000000000001', kind: 'chain', checkpointSeq: 3, rebaseSeq: 9, rebaseHead: 'a'.repeat(64), hash: 'b'.repeat(64) }])).toEqual({ status: 'ok', breaks: [] });
    expect(historyAfter(undefined, 1, 0, 0)).toEqual({ breaks: 0, acks: 0, lastAckCheckpoint: null });
    expect(historyAfter({ breaks: 1, acks: 0, lastAckCheckpoint: null }, 5, 0, 1)).toEqual({ breaks: 1, acks: 1, lastAckCheckpoint: 5 });
  });
});

describe('REQ-AUD-003 检查点生成：补齐、截止边界、水位与会话异常（规格 018 AC1、AC3）', () => {
  it('catches up day by day from the first audit day, including empty days, 10 minutes after each midnight', async () => {
    const db = new FakeDb();
    db.now = new Date('2026-11-07T09:00:00.000Z');
    db.addAudit(TENANT);
    db.now = new Date('2026-11-10T00:09:00.000Z');
    const { service } = makeService(db, new FakeS3());
    await service.runOnce();
    expect(db.cps(TENANT).map((c) => c.cutoff.toISOString())).toEqual(['2026-11-08T00:00:00.000Z', '2026-11-09T00:00:00.000Z']);
    db.now = new Date('2026-11-10T00:10:01.000Z');
    await service.runOnce();
    expect(db.cps(TENANT).map((c) => c.seq)).toEqual([1, 2, 3]);
    const b = bodyOf(db, 3);
    expect(b).toMatchObject({ seq: 3, cutoff: '2026-11-10T00:00:00.000Z', status: 'ok', audit: { seq: 1 } });
    expect(b.prevHash).toBe(db.cps(TENANT)[1]!.hash);
    expect(b.sessionEvents.root).toBe(eventsRoot([]));
    // Idempotent: nothing new until the next midnight.
    await service.runOnce();
    expect(db.cps(TENANT)).toHaveLength(3);
  });

  it('an instant checkpoint (--cutoff now) uses now − 1 minute and keeps cutoffs increasing; a tenant without audit rows gets none', async () => {
    const db = new FakeDb();
    db.tenants.push({ id: TENANT_B, code: 'synth-b' });
    db.addAudit(TENANT);
    const { service } = makeService(db, new FakeS3());
    await service.runOnce({ cutoffNow: true });
    expect(db.cps(TENANT).map((c) => c.cutoff.toISOString())).toEqual(['2026-11-10T07:59:00.000Z']);
    expect(db.cps(TENANT_B)).toEqual([]);
    await service.runOnce({ cutoffNow: true }); // same now: no second checkpoint with the same cutoff
    expect(db.cps(TENANT)).toHaveLength(1);
    db.advance(DAY);
    await service.runOnce({ cutoffNow: true });
    expect(db.cps(TENANT).map((c) => c.cutoff.toISOString())).toEqual(['2026-11-10T07:59:00.000Z', '2026-11-11T00:00:00.000Z', '2026-11-11T07:59:00.000Z']);
  });

  it('watermarks: late-committed rows land in the next period exactly once; leaves chain from the previous to', async () => {
    const db = new FakeDb();
    db.addAudit(TENANT);
    db.addEvent(TENANT, S1);
    db.addEvent(TENANT, S1);
    const { service } = makeService(db, new FakeS3());
    await service.runOnce({ cutoffNow: true });
    expect(bodyOf(db, 1).sessionEvents).toMatchObject({ leaves: 1, rows: 2, anomalies: [] });
    // A row stamped 30 s before the first cutoff but only visible after it (late commit): next period, not lost.
    db.addEvent(TENANT, S1, new Date(db.cps(TENANT)[0]!.cutoff.getTime() - 30_000));
    db.addEvent(TENANT, S2);
    db.advance(3_600_000);
    await service.runOnce({ cutoffNow: true });
    const second = db.leaves.get(TENANT)!.filter((l) => l.checkpointSeq === 2);
    expect(second.map((l) => [l.sessionId, l.from, l.to]).toSorted()).toEqual([[S1, 2, 3], [S2, 0, 1]]);
    expect(bodyOf(db, 2).sessionEvents.rows).toBe(2);
  });

  it('session-stale and session-gap only affect their session (no leaf), repeat every period, and a session acknowledgement resets the watermark', async () => {
    const db = new FakeDb();
    db.addAudit(TENANT);
    db.addEvent(TENANT, S1);
    const { service, logs } = makeService(db, new FakeS3());
    await service.runOnce({ cutoffNow: true });
    db.advance(5 * 3_600_000);
    // Back-dated beyond the 1-hour lookback (only an owner could do this) and a gap in another session.
    db.addEvent(TENANT, S1, new Date(db.cps(TENANT)[0]!.cutoff.getTime() - 2 * 3_600_000));
    db.addEvent(TENANT, S2, undefined, 1);
    db.addEvent(TENANT, S2, undefined, 3);
    await service.runOnce({ cutoffNow: true });
    const b2 = bodyOf(db, 2);
    expect(b2.status).toBe('ok');
    expect(b2.sessionEvents.anomalies).toEqual([
      { sessionId: S1, reason: 'session-stale', seq: 2 },
      { sessionId: S2, reason: 'session-gap', seq: 2 },
    ]);
    expect(b2.sessionEvents.leaves).toBe(0);
    db.advance(3_600_000);
    await service.runOnce({ cutoffNow: true });
    expect(bodyOf(db, 3).sessionEvents.anomalies).toHaveLength(2);
    // Acknowledge S2: watermark to its current max; the next checkpoint lists the ack and drops the anomaly.
    const ack = db.addAck(TENANT, { kind: 'session', checkpointSeq: null, sessionId: S2, watermark: 3, objects: null, rebaseSeq: null, rebaseHead: null });
    db.addEvent(TENANT, S2, undefined, 4);
    db.advance(3_600_000);
    await service.runOnce({ cutoffNow: true });
    const b4 = bodyOf(db, 4);
    expect(b4.sessionEvents.anomalies).toEqual([{ sessionId: S1, reason: 'session-stale', seq: 2 }]);
    expect(b4.acks).toEqual([{ ackId: ack.id, kind: 'session', sessionId: S2, watermark: 3, hash: ack.hash }]);
    expect(b4.history).toEqual({ breaks: 0, acks: 1, lastAckCheckpoint: 4 });
    expect(db.leaves.get(TENANT)!.filter((l) => l.checkpointSeq === 4).map((l) => [l.sessionId, l.from, l.to])).toEqual([[S2, 3, 4]]);
    expect(alertsOf(logs)).toContain('audit.break-acked');
  });

  it('more anomalies than fit the body turn the checkpoint broken (too-many-anomalies)', async () => {
    const db = new FakeDb();
    db.addAudit(TENANT);
    const { service } = makeService(db, new FakeS3());
    await service.runOnce({ cutoffNow: true });
    db.advance(3_600_000);
    for (let i = 0; i < 501; i++) db.addEvent(TENANT, `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, undefined, 2);
    await service.runOnce({ cutoffNow: true });
    const b = bodyOf(db, 2);
    expect(b.status).toBe('broken');
    expect(b.breaks.map((x) => x.reason)).toEqual(['too-many-anomalies']);
    expect(b.sessionEvents.anomalies).toHaveLength(500);
  });

  it('a duplicate insert (unique conflict, e.g. another archiver) fails that tenant\'s round with an alert, other tenants continue', async () => {
    const db = new FakeDb();
    db.tenants.push({ id: TENANT_B, code: 'synth-b' });
    db.addAudit(TENANT);
    db.addAudit(TENANT_B);
    const logs: Record<string, unknown>[] = [];
    const { service } = makeService(db, new FakeS3(), { logs });
    const original = db.checkpointPort.insert;
    db.checkpointPort.insert = async (t, make) => {
      if (t === TENANT) throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      return original(t, make);
    };
    const r = await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toContain('audit.checkpoint-failed');
    expect(db.cps(TENANT_B)).toHaveLength(1);
    expect(r.alerts).toContain('audit.checkpoint-failed');
  });
});

const setup = async () => {
  const db = new FakeDb();
  db.tenants.push({ id: TENANT_B, code: 'synth-b' });
  for (let i = 0; i < 3; i++) db.addAudit(TENANT);
  db.addAudit(TENANT_B);
  const s3 = new FakeS3();
  const keys = keyMaterial();
  const { service, logs } = makeService(db, s3, { keys });
  await service.runOnce({ cutoffNow: true });
  db.advance(3_600_000);
  return { db, s3, service, logs, keys };
};

describe('REQ-AUD-003 / NFR-SEC-005 签名前校验、断点与确认（规格 018 AC2）', () => {

  it.each([
    ['head row rewritten', (db: FakeDb) => void (db.audit.get(TENANT)![2]!.hash = 'f'.repeat(64)), 'head-mismatch'],
    ['new row recomputes differently', (db: FakeDb) => void (db.addAudit(TENANT).payload = '{"after":{"n":999}}'), 'chain-mismatch'],
    ['signature of the previous checkpoint', (db: FakeDb) => void (db.cps(TENANT)[0]!.signature = `${'A'.repeat(85)}B`), 'signature'],
    ['body and hash disagree', (db: FakeDb) => void (db.cps(TENANT)[0]!.hash = 'e'.repeat(64)), 'signature'],
  ])('%s → a broken checkpoint, archived and alerted; the other tenant is unaffected', async (_name, tamper, reason) => {
    const { db, s3, service, logs } = await setup();
    tamper(db);
    if (reason === 'signature' && db.cps(TENANT)[0]!.hash === 'e'.repeat(64)) {
      // The previous hash column changed too: the new checkpoint links to the stored value (the trigger would demand it).
    }
    await service.runOnce({ cutoffNow: true });
    const b = bodyOf(db, 2);
    expect(b.status).toBe('broken');
    expect(b.breaks[0]).toMatchObject({ detectedAt: 2, reason });
    expect(b.history.breaks).toBeGreaterThanOrEqual(1);
    expect(alertsOf(logs)).toContain('audit.chain-broken');
    expect(s3.tenantKeys(TENANT)).toContain(objectKey(TENANT, 2, 0));
    expect(bodyOf(db, 2, TENANT_B).status).toBe('ok');
  });

  it('a gap in the new rows is a gap break', async () => {
    const { db, service } = await setup();
    db.addAudit(TENANT);
    db.addAudit(TENANT);
    db.audit.get(TENANT)!.splice(3, 1);
    await service.runOnce({ cutoffNow: true });
    expect(bodyOf(db, 2).breaks).toEqual([{ detectedAt: 2, auditSeq: 4, reason: 'gap' }]);
  });

  it('broken persists every period; a chain acknowledgement restores ok, rebases, and history keeps the counts', async () => {
    const { db, service, logs } = await setup();
    db.addAudit(TENANT).payload = '{"after":{"n":-1}}';
    await service.runOnce({ cutoffNow: true });
    db.advance(3_600_000);
    db.addAudit(TENANT);
    await service.runOnce({ cutoffNow: true });
    expect(bodyOf(db, 3)).toMatchObject({ status: 'broken', breaks: [{ detectedAt: 2, reason: 'chain-mismatch' }] });
    const head = db.audit.get(TENANT)!.at(-1)!;
    const ack = db.addAck(TENANT, { kind: 'chain', checkpointSeq: 3, sessionId: null, watermark: null, objects: null, rebaseSeq: head.seq, rebaseHead: head.hash });
    db.advance(3_600_000);
    db.addAudit(TENANT);
    logs.length = 0;
    await service.runOnce({ cutoffNow: true });
    const b4 = bodyOf(db, 4);
    expect(b4).toMatchObject({ status: 'ok', breaks: [], history: { breaks: 1, acks: 1, lastAckCheckpoint: 4 } });
    expect(b4.acks).toEqual([{ ackId: ack.id, kind: 'chain', checkpointSeq: 3, rebaseSeq: head.seq, rebaseHead: head.hash, hash: ack.hash }]);
    expect(alertsOf(logs)).toEqual(['audit.break-acked']);
    db.advance(3_600_000);
    await service.runOnce({ cutoffNow: true });
    expect(bodyOf(db, 5)).toMatchObject({ status: 'ok', acks: [], history: { breaks: 1, acks: 1, lastAckCheckpoint: 4 } });
  });

  it('signing failure and insert failure alert and are retried next round; audit writes are unaffected', async () => {
    const { db, service, logs } = await setup();
    db.failInsert = true;
    await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toContain('audit.checkpoint-failed');
    db.addAudit(TENANT); // the business keeps writing
    db.failInsert = false;
    await service.runOnce({ cutoffNow: true });
    expect(db.cps(TENANT)).toHaveLength(2);
  });

  it('logs never contain row content or key material', async () => {
    const { db, service, logs, keys } = await setup();
    db.addEvent(TENANT, S1);
    db.addAudit(TENANT).payload = '{"after":{"n":-2}}';
    await service.runOnce({ cutoffNow: true });
    const text = JSON.stringify(logs);
    expect(text).not.toContain('合成内容');
    expect(text).not.toContain('"n":');
    expect(text).not.toContain(keys.pub.split('\n')[1]!);
  });
});

const base = async (partLimit?: number) => {
  const db = new FakeDb();
  for (let i = 0; i < 40; i++) db.addAudit(TENANT);
  db.addEvent(TENANT, S1);
  const s3 = new FakeS3();
  const { service, logs, keys } = makeService(db, s3, partLimit === undefined ? {} : { config: { partLimit } });
  return { db, s3, service, logs, keys };
};

describe('REQ-AUD-003 WORM 归档：确定性分部分、采纳、对账（规格 018 AC5、AC6）', () => {

  it('writes parts with fixed-width headers, checkpoint first, leaves, then audit rows; receipts; public key object', async () => {
    const { db, s3, service, keys } = await base(4096);
    const r = await service.runOnce({ cutoffNow: true });
    expect(r.tenants[0]).toMatchObject({ archived: [1], healthy: true });
    const keysWritten = s3.tenantKeys(TENANT);
    expect(keysWritten.length).toBeGreaterThan(1);
    const parts = keysWritten.map((k) => s3.objects.get(k)![0]!.bytes.toString());
    expect(parts[0]!.startsWith(partHeader(1, 0, keysWritten.length))).toBe(true);
    expect(JSON.parse(parts[0]!.split('\n')[1]!).t).toBe('checkpoint');
    expect(JSON.parse(parts[0]!.split('\n')[2]!).t).toBe('leaves');
    expect(parts.every((p) => Buffer.byteLength(p) <= 4096)).toBe(true);
    const audits = parts.flatMap((p) => p.split('\n').slice(1, -1)).map((l) => JSON.parse(l) as { t: string; seq?: number }).filter((x) => x.t === 'audit');
    expect(audits.map((a) => a.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(db.receiptsOf.get(TENANT)!.map((x) => x.part)).toEqual(keysWritten.map((_, i) => i));
    expect(s3.objects.has(`audit/v1/keys/${keys.signer.kid}.pem`)).toBe(true);
    const text = parts.join('');
    expect(text).not.toContain('合成内容'); // no session event content
  });

  it('determinism: regenerating a checkpoint gives byte-identical parts; a crash after PUT is adopted on the next round', async () => {
    const { db, s3, service } = await base(4096);
    // Crash after the first part's PUT: the receipt is never written.
    let crashed = false;
    const add = db.checkpointPort.addReceipt;
    db.checkpointPort.addReceipt = async (t, receipt) => {
      if (!crashed) {
        crashed = true;
        throw new Error('synthetic crash');
      }
      return add(t, receipt);
    };
    const first = await service.runOnce({ cutoffNow: true });
    expect(first.alerts).toContain('audit.archive-failed');
    const before = s3.objects.get(objectKey(TENANT, 1, 0))![0]!.bytes;
    const second = await service.runOnce();
    expect(second.alerts).toEqual([]);
    expect(s3.objects.get(objectKey(TENANT, 1, 0))).toHaveLength(1);
    expect(db.receiptsOf.get(TENANT)![0]!.versionId).toBe(s3.objects.get(objectKey(TENANT, 1, 0))![0]!.versionId);
    expect(s3.objects.get(objectKey(TENANT, 1, 0))![0]!.bytes.equals(before)).toBe(true);
  });

  it.each([
    ['two versions', (s3: FakeS3, key: string, bytes: Buffer) => void (s3.write(key, bytes), s3.write(key, bytes))],
    ['different bytes', (s3: FakeS3, key: string) => void s3.write(key, Buffer.from('forged'))],
    ['no lock', (s3: FakeS3, key: string, bytes: Buffer) => void s3.write(key, bytes, undefined, undefined)],
  ])('an existing key (%s) is a mismatch: never overwritten, tenant stops archiving and purging', async (_n, plant) => {
    const { db, s3, service, logs } = await base();
    await service.runOnce({ cutoffNow: true });
    const bytes = s3.objects.get(objectKey(TENANT, 1, 0))![0]!.bytes;
    db.advance(3_600_000);
    plant(s3, objectKey(TENANT, 2, 0), bytes);
    const r = await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toContain('audit.archive-mismatch');
    expect(r.tenants[0]!.healthy).toBe(false);
    expect(db.receiptsOf.get(TENANT)!.some((x) => x.checkpointSeq === 2)).toBe(false);
  });

  it('PUT then HEAD with wrong mode or short retention writes no receipt', async () => {
    const { db, s3, service, logs } = await base();
    s3.headOverride = (_k, h) => (h === undefined ? h : { ...h, retainUntil: new Date(Date.now() + 86_400_000) });
    await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toContain('audit.archive-failed');
    expect(db.receiptsOf.get(TENANT) ?? []).toEqual([]);
  });

  it('probe failure: checkpoints are still signed but nothing is archived or purged', async () => {
    const { db, s3, service, logs } = await base();
    s3.probeResult = { ok: false, step: 'delete-version-allowed' };
    const r = await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toContain('audit.worm-probe-failed');
    expect(db.cps(TENANT)).toHaveLength(1);
    expect(s3.tenantKeys(TENANT)).toEqual([]);
    expect(r.tenants[0]!.healthy).toBe(false);
  });

  it.each([
    ['an extra version of an archived key', (s3: FakeS3, db: FakeDb) => void s3.write(db.receiptsOf.get(TENANT)![0]!.objectKey, Buffer.from('x'))],
    ['the next checkpoint key already present', (s3: FakeS3) => void s3.write(objectKey(TENANT, 9, 0), Buffer.from('x'))],
    ['a receipted object missing', (s3: FakeS3, db: FakeDb) => void s3.objects.delete(db.receiptsOf.get(TENANT)![0]!.objectKey)],
    ['an unexpected key', (s3: FakeS3) => void s3.write(`audit/v1/${TENANT}/junk.txt`, Buffer.from('x'))],
  ])('reconciliation: %s → archive-mismatch, no purge', async (_n, tamper) => {
    const { db, s3, service, logs } = await base();
    await service.runOnce({ cutoffNow: true });
    tamper(s3, db);
    const r = await service.runOnce();
    expect(alertsOf(logs)).toContain('audit.archive-mismatch');
    expect(r.tenants[0]!.healthy).toBe(false);
  });

  it('an object whose retention passed may be missing', async () => {
    const { db, s3, service, logs } = await base();
    await service.runOnce({ cutoffNow: true });
    for (const rc of db.receiptsOf.get(TENANT)!) rc.retainUntil = new Date(db.now.getTime() - 1000);
    for (const rc of db.receiptsOf.get(TENANT)!) s3.objects.delete(rc.objectKey);
    logs.length = 0;
    await service.runOnce();
    expect(alertsOf(logs)).not.toContain('audit.archive-mismatch');
  });

  it('archived leaves read back different from the database → mismatch', async () => {
    const { db, s3, service, logs } = await base();
    const get = s3.get.bind(s3);
    s3.get = async (k, v) => Buffer.from((await get(k, v)).toString().replace(/"to":1/, '"to":2'));
    await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toContain('audit.archive-mismatch');
    expect(db.cps(TENANT)).toHaveLength(1);
  });

  it('an archive acknowledgement re-sends under -r<ack> keys; the original versions stay and are tolerated', async () => {
    const { db, s3, service, logs } = await base();
    await service.runOnce({ cutoffNow: true });
    db.advance(3_600_000);
    s3.write(objectKey(TENANT, 2, 0), Buffer.from('planted'));
    await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toContain('audit.archive-mismatch');
    const seen = (await s3.listVersions(objectKey(TENANT, 2, 0))).map((v) => ({ key: v.key, versionId: v.versionId }));
    const ack = db.addAck(TENANT, { kind: 'archive', checkpointSeq: 2, sessionId: null, watermark: null, objects: seen, rebaseSeq: null, rebaseHead: null });
    logs.length = 0;
    const r = await service.runOnce();
    expect(alertsOf(logs)).toEqual([]);
    expect(r.tenants[0]!.healthy).toBe(true);
    expect(s3.objects.has(objectKey(TENANT, 2, 0, ack.seq))).toBe(true);
    expect(s3.objects.get(objectKey(TENANT, 2, 0))![0]!.bytes.toString()).toBe('planted');
  });

  it('two concurrent rounds (advisory lock) produce exactly one version per key', async () => {
    const { db, s3, keys } = await base(4096);
    const a = makeService(db, s3, { keys, config: { partLimit: 4096 } }).service;
    const b = makeService(db, s3, { keys, config: { partLimit: 4096 } }).service;
    const [ra, rb] = await Promise.all([a.runOnce({ cutoffNow: true }), b.runOnce({ cutoffNow: true })]);
    expect([ra.tenants[0]!.skipped, rb.tenants[0]!.skipped].filter(Boolean)).toHaveLength(1);
    for (const k of s3.tenantKeys(TENANT)) expect(s3.objects.get(k)).toHaveLength(1);
  });

  it('a 40 MiB period is split into ≤ 16 MiB parts and memory stays within about two parts', async () => {
    const db = new FakeDb();
    // ~5200 rows of ~8 KiB payload: generated lazily by the fake reader.
    for (let i = 0; i < 5200; i++) {
      const row = db.addAudit(TENANT);
      row.payload = canonicalJson({ after: { pad: 'x'.repeat(7900), n: i } });
    }
    // Recompute the chain after the payload change.
    const { auditHash } = await import('../src/index.ts');
    let prev = '0'.repeat(64);
    for (const r of db.audit.get(TENANT)!) {
      r.prevHash = prev;
      r.hash = auditHash(TENANT, r);
      prev = r.hash;
    }
    const s3 = new FakeS3();
    const { service } = makeService(db, s3);
    global.gc?.();
    const before = process.memoryUsage().heapUsed;
    let peak = before;
    const put = s3.put.bind(s3);
    s3.put = async (k, bytes, o) => {
      peak = Math.max(peak, process.memoryUsage().heapUsed);
      return put(k, bytes, o);
    };
    const r = await service.runOnce({ cutoffNow: true });
    expect(r.alerts).toEqual([]);
    const keys = s3.tenantKeys(TENANT);
    expect(keys).toHaveLength(3);
    for (const k of keys) expect(s3.objects.get(k)![0]!.bytes.length).toBeLessThanOrEqual(16 * 1024 * 1024);
    // The fake S3 keeps every part, so "memory" here is the retained parts plus at most the one being built.
    const retained = keys.reduce((n, k) => n + s3.objects.get(k)![0]!.bytes.length, 0);
    expect(peak - before).toBeLessThan(retained + 2 * 16 * 1024 * 1024 + 64 * 1024 * 1024);
  }, 60_000);

  it('archive lag beyond the threshold alerts every round', async () => {
    const { db, s3, service, logs } = await base();
    s3.probeResult = { ok: false, step: 'x' };
    await service.runOnce({ cutoffNow: true });
    db.advance(4 * DAY);
    logs.length = 0;
    await service.runOnce();
    expect(alertsOf(logs)).toContain('audit.archive-lagging');
  });
});

describe('NFR-SEC-005 v3 正文、hashAlg、组合约束、覆盖规则（规格 021 AC5、AC7）', () => {
  it('sm suite: a fresh tenant gets v 3 checkpoints — hashAlg, audit.alg, sessionEvents.alg sm3, SM2 signature, sm3 hash column', async () => {
    const db = new FakeDb();
    db.suite = SM;
    db.addAudit(TENANT);
    db.addEvent(TENANT, S1);
    db.advance(3_600_000);
    const { service, keys, logs } = makeService(db, new FakeS3());
    await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toEqual([]);
    const cp = db.cps(TENANT)[0]!;
    const b = bodyOf(db, 1);
    expect(b).toMatchObject({ v: 3, hashAlg: 'sm3', audit: { alg: 'sm3' }, sessionEvents: { alg: 'sm3', leaves: 1 }, sig: { alg: 'SM2', kid: keys.signer.kid } });
    expect(cp.hashAlg).toBe('sm3');
    expect(cp.hash).toBe(checkpointHash(cp.body, 'sm3'));
    expect(keys.keyring.verify(cp.kid, Buffer.from(cp.body), Buffer.from(cp.signature, 'base64url'))).toBe(true);
    expect(b.sessionEvents.root).not.toBe(eventsRoot(db.leaves.get(TENANT)!.map((l) => l.leaf)));
    expect(b.sessionEvents.root).toBe(eventsRoot(db.leaves.get(TENANT)!.map((l) => l.leaf), 'sm3'));
    // the next checkpoint links to the sm3 hash
    db.addAudit(TENANT);
    db.advance(3_600_000);
    await service.runOnce({ cutoffNow: true });
    expect(bodyOf(db, 2).prevHash).toBe(cp.hash);
    expect(bodyOf(db, 2).status).toBe('ok');
  });

  it('switch: v 2 up to the switch, then v 3 covering audit.alg-switched and later sm3 rows; prior v 2 checkpoints still verify', async () => {
    const db = new FakeDb();
    db.addAudit(TENANT);
    db.advance(3_600_000);
    const ed = keyMaterial('Ed25519');
    const s3 = new FakeS3();
    await makeService(db, s3, { keys: ed }).service.runOnce({ cutoffNow: true });
    expect(bodyOf(db, 1).v).toBe(2);
    db.suite = SM;
    db.addAudit(TENANT, 'audit.alg-switched');
    db.addAudit(TENANT);
    db.advance(3_600_000);
    const sm = keyMaterial('SM2', ed.pub);
    const { service, logs } = makeService(db, s3, { keys: sm });
    await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toEqual([]);
    expect(bodyOf(db, 2)).toMatchObject({ v: 3, audit: { alg: 'sm3', seq: 3 }, status: 'ok', prevHash: db.cps(TENANT)[0]!.hash });
    expect(checkpointProblems(db.cps(TENANT)[0]!, sm.keyring, undefined, SM_VERSIONS)).toEqual([]);
    expect(checkpointProblems(db.cps(TENANT)[1]!, sm.keyring, db.cps(TENANT)[0]!, SM_VERSIONS)).toEqual([]);
  });

  it('coverage rule: a v 2 / sha256 checkpoint over sm3 rows, or a v 3 over sha256 rows, is refused (core)', () => {
    const v2 = { v: 2 as const, audit: { alg: 'sha256' as const, seq: 5, head: 'a'.repeat(64) } };
    const v3 = { v: 3 as const, audit: { alg: 'sm3' as const, seq: 5, head: 'a'.repeat(64) } };
    expect(coverageProblem(v3, { v: 2 }, ['sm3'], 'sm3', 'sm3')).toBeUndefined();
    expect(coverageProblem(v2, { v: 2 }, ['sha256', 'sm3'], 'sm3', 'sha256')).toBe('checkpoint-alg-mismatch');
    expect(coverageProblem(v2, { v: 2 }, [], 'sm3', 'sha256')).toBe('checkpoint-alg-mismatch');
    expect(coverageProblem(v3, { v: 2 }, ['sha256'], 'sha256', 'sm3')).toBe('checkpoint-alg-mismatch');
    expect(coverageProblem(v3, undefined, [], undefined, 'sm3')).toBeUndefined();
    expect(coverageProblem(v2, undefined, [], undefined, 'sm3')).toBe('checkpoint-alg-mismatch');
    expect(coverageProblem(v2, { v: 3 }, ['sha256'], 'sha256', 'sha256')).toBe('checkpoint-version-downgrade');
  });

  it('the archiver refuses to cover sha256 rows with a v 3 checkpoint (switch row missing) and alerts; no Ed25519 fallback', async () => {
    const db = new FakeDb();
    db.addAudit(TENANT);
    db.suite = SM;
    db.advance(3_600_000);
    const { service, logs } = makeService(db, new FakeS3());
    await service.runOnce({ cutoffNow: true });
    expect(db.cps(TENANT)).toEqual([]);
    expect(alertsOf(logs)).toContain('audit.checkpoint-failed');
    expect(JSON.stringify(logs)).toContain('checkpoint-alg-mismatch');
  });

  it('combination is fixed: the strict parse refuses v 3 with sha256 / Ed25519 / no hashAlg, and v 2 with sm3 or SM2', () => {
    const kat3 = parseCheckpointBody(computeKat().sm3.checkpointBody)!;
    expect(kat3.v).toBe(3);
    const tweak = (f: (b: Record<string, unknown>) => void) => {
      const b = structuredClone(kat3) as unknown as Record<string, unknown>;
      f(b);
      return parseCheckpointBody(canonicalJson(b));
    };
    expect(tweak(() => undefined)).toBeDefined();
    expect(tweak((b) => delete b.hashAlg)).toBeUndefined();
    expect(tweak((b) => (b.hashAlg = 'sha256'))).toBeUndefined();
    expect(tweak((b) => ((b.audit as { alg: string }).alg = 'sha256'))).toBeUndefined();
    expect(tweak((b) => ((b.sessionEvents as { alg: string }).alg = 'sha256'))).toBeUndefined();
    expect(tweak((b) => ((b.sig as { alg: string }).alg = 'Ed25519'))).toBeUndefined();
    expect(tweak((b) => (b.v = 2))).toBeUndefined();
    expect(tweak((b) => { b.v = 2; delete b.hashAlg; (b.audit as { alg: string }).alg = 'sha256'; (b.sessionEvents as { alg: string }).alg = 'sha256'; })).toBeUndefined();
    expect(tweak((b) => (b.v = 4))).toBeUndefined();
  });

  it('a kid verifies only with its own algorithm: an SM2 kid named under sig.alg Ed25519 is a signature problem', () => {
    const sm = keyMaterial('SM2');
    const body = computeKat().sm3.checkpointBody.replace('fedcba9876543210', sm.signer.kid);
    const cp = { seq: 10, cutoff: new Date('2026-12-03T00:00:00.000Z'), status: 'broken' as const, auditSeq: 60, auditHead: 'b3'.repeat(32), eventsRoot: 'c4'.repeat(32), eventsLeaves: 2, eventsRows: 31, anomalies: 0, prevHash: 'a1'.repeat(32), body, hash: checkpointHash(body, 'sm3'), kid: sm.signer.kid, signature: sm.signer.sign(Buffer.from(body)).toString('base64url'), hashAlg: 'sm3' as const, createdAt: new Date() };
    expect(checkpointProblems(cp, sm.keyring, undefined, SM_VERSIONS)).toEqual([]);
    expect(checkpointProblems({ ...cp, hashAlg: 'sha256' }, sm.keyring, undefined, SM_VERSIONS)).toContain('body-hash');
    expect(checkpointProblems({ ...cp, hash: checkpointHash(body, 'sha256') }, sm.keyring, undefined, SM_VERSIONS)).toContain('body-hash');
    // intl (the default set, v ≤ 2): a v 3 body is a version problem even with a valid signature (spec 021 AC5).
    expect(checkpointProblems(cp, sm.keyring, undefined)).toEqual(['version']);
    expect(checkpointProblems(cp, sm.keyring, undefined, verifiersFor(INTL).checkpointVersions)).toEqual(['version']);
  });

  it('the service refuses a signer whose algorithm does not match the suite, and a round whose platform suite differs', async () => {
    const db = new FakeDb();
    db.suite = SM;
    expect(() => makeService(db, new FakeS3(), { keys: keyMaterial('Ed25519') })).toThrow(/does not match/);
    db.addAudit(TENANT);
    db.advance(3_600_000);
    db.platformSuite = 'intl';
    const { service, logs } = makeService(db, new FakeS3());
    await service.runOnce({ cutoffNow: true });
    expect(alertsOf(logs)).toContain('crypto.suite-mismatch');
    expect(db.cps(TENANT)).toEqual([]);
    db.platformSuite = 'missing';
    await service.runOnce({ cutoffNow: true });
    expect(db.cps(TENANT)).toEqual([]);
  });
});
