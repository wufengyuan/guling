// Spec 020 AC12 (NFR-SEC-005): the archiver's DEK reconciliation in checkpoint v2 — keys recorded once per version,
// dek-mismatch / dek-missing / dek-gap / dek-unaudited breaks repeated unchanged until resolved (restored, or by a dek
// acknowledgement that re-establishes the baseline), history accumulation. Fake adapters, synthetic values; no key.
import { describe, expect, it } from 'vitest';
import { parseCheckpointBody, type CheckpointBody, type DekLedgerRow } from '@guling/core';
import { alertsOf, DAY, FakeDb, FakeS3, makeService, TENANT } from '../../../packages/core/test/archive-fakes.ts';

const kcv = (c: string) => c.repeat(32);
const row = (purpose: 'columns' | 'handles', version: number, c: string, kekVersion = 1): DekLedgerRow => ({ purpose, version, alg: 1, kcv: kcv(c), kekVersion });

function world() {
  const db = new FakeDb();
  db.addAudit(TENANT);
  const s3 = new FakeS3();
  const { service, logs } = makeService(db, s3);
  /** One more daily checkpoint (cutoff = next midnight). */
  const next = async (): Promise<CheckpointBody> => {
    db.advance(DAY);
    db.addAudit(TENANT);
    await service.runOnce();
    return parseCheckpointBody(db.cps(TENANT).at(-1)!.body)!;
  };
  return { db, service, logs, next };
}

describe('NFR-SEC-005 检查点 v2 的 DEK 核对（规格 020 AC12）', () => {
  it('the first v2 checkpoint records every version (purpose, version ascending), later ones only new versions', async () => {
    const { db, next } = world();
    db.addDek(TENANT, row('handles', 1, 'bb'));
    db.addDek(TENANT, row('columns', 1, 'aa'));
    db.addDek(TENANT, row('columns', 2, 'a2'));
    const b1 = await next();
    expect(b1.v).toBe(2);
    expect(b1.keys).toEqual([
      { alg: 1, kcv: kcv('aa'), purpose: 'columns', version: 1 },
      { alg: 1, kcv: kcv('a2'), purpose: 'columns', version: 2 },
      { alg: 1, kcv: kcv('bb'), purpose: 'handles', version: 1 },
    ]);
    expect(b1.status).toBe('ok');
    expect((await next()).keys).toEqual([]);
    db.addDek(TENANT, row('columns', 3, 'a3'));
    const b3 = await next();
    expect(b3.keys).toEqual([{ alg: 1, kcv: kcv('a3'), purpose: 'columns', version: 3 }]);
    expect(b3.resolved).toEqual([]);
  });

  it('dek-unaudited: a row inserted without its crypto.dek-created audit (or with another KCV / KEK version)', async () => {
    const { db, logs, next } = world();
    db.addDek(TENANT, row('columns', 1, 'aa'));
    db.addDek(TENANT, row('columns', 2, 'a2'), false);
    const b = await next();
    expect(b.status).toBe('broken');
    expect(b.breaks).toEqual([{ auditSeq: b.audit.seq, dekPurpose: 'columns', dekVersion: 2, detectedAt: b.seq, reason: 'dek-unaudited' }]);
    expect(alertsOf(logs)).toContain('crypto.dek-mismatch');
    // A rewrap audit moves the expected KEK version; a row whose kek_version matches neither is unaudited.
    db.addDek(TENANT, row('handles', 1, 'bb', 1));
    db.dekRows.get(TENANT)!.find((r) => r.purpose === 'handles')!.kekVersion = 2;
    const b2 = await next();
    expect(b2.breaks.map((x) => ('dekPurpose' in x ? `${x.dekPurpose}:${x.dekVersion}:${x.reason}:${x.detectedAt}` : ''))).toEqual([`columns:2:dek-unaudited:${b.seq}`, `handles:1:dek-unaudited:${b2.seq}`]);
    expect(b2.history.breaks).toBe(2);
  });

  it('a rewrapped row (crypto.dek-rewrapped to the row\'s kek_version) is audited', async () => {
    const { db, next } = world();
    db.addDek(TENANT, row('columns', 1, 'aa', 1));
    const a = db.addAudit(TENANT, 'crypto.dek-rewrapped');
    db.dekAudits.get(TENANT)!.push({ type: 'crypto.dek-rewrapped', seq: a.seq, purpose: 'columns', version: 1, fromKek: 1, toKek: 2 });
    db.dekRows.get(TENANT)![0]!.kekVersion = 2;
    expect((await next()).status).toBe('ok');
  });

  it('dek-mismatch and dek-missing repeat unchanged (same detectedAt and auditSeq), then resolve as restored', async () => {
    const { db, next } = world();
    db.addDek(TENANT, row('columns', 1, 'aa'));
    db.addDek(TENANT, row('columns', 2, 'a2'));
    await next();
    const original = db.dekRows.get(TENANT)![0]!.kcv;
    db.dekRows.get(TENANT)![0]!.kcv = kcv('ff');
    const b1 = await next();
    expect(b1.breaks).toEqual([{ auditSeq: b1.audit.seq, dekPurpose: 'columns', dekVersion: 1, detectedAt: b1.seq, reason: 'dek-mismatch' }]);
    const b2 = await next();
    expect(b2.breaks).toEqual(b1.breaks);
    expect(b2.history.breaks).toBe(b1.history.breaks);
    db.dekRows.get(TENANT)![0]!.kcv = original;
    const b3 = await next();
    expect(b3.status).toBe('ok');
    expect(b3.resolved).toEqual([{ dekPurpose: 'columns', dekVersion: 1, detectedAt: b1.seq, how: 'restored', reason: 'dek-mismatch' }]);
    // Missing: the row disappears (owner deletion with the trigger disabled); a gap appears too.
    const saved = db.dekRows.get(TENANT)!.shift()!;
    const b4 = await next();
    expect(b4.breaks.map((x) => ('dekPurpose' in x ? `${x.dekVersion}:${x.reason}` : ''))).toEqual(['1:dek-missing', '1:dek-gap']);
    db.dekRows.get(TENANT)!.unshift(saved);
    const b5 = await next();
    // Missing is restored; a gap is never "restored" — it needs an acknowledgement.
    expect(b5.resolved).toEqual([{ dekPurpose: 'columns', dekVersion: 1, detectedAt: b4.seq, how: 'restored', reason: 'dek-missing' }]);
    expect(b5.breaks.map((x) => ('dekPurpose' in x ? `${x.dekVersion}:${x.reason}` : ''))).toEqual(['1:dek-gap']);
  });

  it('a dek acknowledgement resolves every break of that version (how: ack) and becomes the new baseline', async () => {
    const { db, next } = world();
    db.addDek(TENANT, row('columns', 1, 'aa'));
    await next();
    db.dekRows.get(TENANT)![0]!.kcv = kcv('ee');
    const b1 = await next();
    expect(b1.status).toBe('broken');
    const ack = db.addAck(TENANT, { kind: 'dek', checkpointSeq: null, sessionId: null, watermark: null, objects: null, rebaseSeq: null, rebaseHead: null, dekPurpose: 'columns', dekVersion: 1, dekAlg: 1, dekKcv: kcv('ee'), code: 'restored-from-backup' });
    const b2 = await next();
    expect(b2.status).toBe('ok');
    expect(b2.acks).toEqual([{ ackId: ack.id, alg: 1, dekPurpose: 'columns', dekVersion: 1, hash: ack.hash, kcv: kcv('ee'), kind: 'dek' }]);
    expect(b2.resolved).toEqual([{ ackId: ack.id, dekPurpose: 'columns', dekVersion: 1, detectedAt: b1.seq, how: 'ack', reason: 'dek-mismatch' }]);
    expect(b2.history).toMatchObject({ breaks: 1, acks: 1, lastAckCheckpoint: b2.seq });
    // The baseline is now the acknowledged KCV: no new break.
    expect((await next()).status).toBe('ok');
  });

  it('summaries and earlier checkpoints recompute without any key (deleting a KEK changes nothing the archiver reads)', async () => {
    const { db, service, next } = world();
    db.addDek(TENANT, row('columns', 1, 'aa'));
    const s = '00000000-0000-4000-8000-0000000000d1';
    db.addEvent(TENANT, s);
    const rows = db.events.get(TENANT)!.get(s)!;
    rows[0] = { ...rows[0]!, payloadText: null, payloadB64: Buffer.from('合成密文').toString('base64') };
    const b = await next();
    expect(b.sessionEvents.rows).toBe(1);
    db.sessions.set(s, { createdAt: new Date(db.now.getTime() - 3 * DAY), closedAt: new Date(db.now.getTime() - 2 * DAY) });
    expect(await service.recomputeSession(TENANT, s)).toBe(true);
  });
});
