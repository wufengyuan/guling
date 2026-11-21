// Known-answer vectors for the checkpoint digest (spec 018 AC3), synthetic data only. The standalone verifier's tests
// read the same vectors from tools/forensics/test/kat.json; archive-checkpoint.test.ts asserts both agree.
import { auditHash, checkpointBody, checkpointHash, eventsRoot, leafHash, segmentHash, sessionEventHash, type CheckpointBody, type SessionEventRow } from '../src/index.ts';

export const KAT_INPUT = {
  tenantId: '00000000-0000-4000-8000-00000000c0de',
  /** Upper-case on purpose: hashes use the lower-case form. */
  sessionId: '0000AAAA-0000-4000-8000-00000000BEEF',
  rows: [
    { seq: '1', atMicros: '1794787200123456', type: 'user.message', payloadText: '{"text": "合成问题"}' },
    { seq: '2', atMicros: '1794787201000001', type: 'message.delta', payloadText: '{"text": "合成回答", "final": true}' },
  ] satisfies SessionEventRow[],
  /** A second leaf whose hex sorts before the first in byte order. */
  extraLeaves: ['0f'.repeat(32), 'ff'.repeat(32)],
};

/**
 * Spec 020 AC12: v2 rows hash the stored ciphertext as standard base64 (synthetic bytes; padding on purpose, and long
 * enough that a MIME encoder would wrap the line), and one v2 checkpoint body with keys, a DEK break and a resolution.
 */
export const KAT_V2_INPUT = {
  rows: [
    { seq: '3', atMicros: '1794787202000000', type: 'user.message', payloadB64: Buffer.from(Array.from({ length: 61 }, (_, i) => (i * 37 + 11) % 256)).toString('base64') },
    { seq: '4', atMicros: '1794787203000000', type: 'message.delta', payloadB64: Buffer.from('合成密文字节（非真实）', 'utf8').toString('base64') },
  ] satisfies SessionEventRow[],
  body: {
    v: 2,
    kind: 'guling-audit-checkpoint',
    tenantId: '00000000-0000-4000-8000-00000000c0de',
    seq: 9,
    cutoff: '2026-12-02T00:00:00.000Z',
    createdAt: '2026-12-02T00:10:02.481Z',
    prevHash: 'a1'.repeat(32),
    audit: { alg: 'sha256', seq: 57, head: 'b2'.repeat(32) },
    sessionEvents: { alg: 'sha256', leaves: 2, rows: 31, root: 'c3'.repeat(32), anomalies: [] },
    status: 'broken',
    breaks: [{ auditSeq: 57, dekPurpose: 'columns', dekVersion: 3, detectedAt: 9, reason: 'dek-unaudited' }],
    acks: [{ ackId: '00000000-0000-4000-8000-0000000000ac', alg: 1, dekPurpose: 'columns', dekVersion: 1, hash: 'd4'.repeat(32), kcv: 'e5'.repeat(32), kind: 'dek' }],
    history: { breaks: 2, acks: 1, lastAckCheckpoint: 9 },
    keys: [
      { alg: 1, kcv: '1f'.repeat(32), purpose: 'columns', version: 3 },
      { alg: 1, kcv: '2e'.repeat(32), purpose: 'handles', version: 1 },
    ],
    resolved: [{ ackId: '00000000-0000-4000-8000-0000000000ac', dekPurpose: 'columns', dekVersion: 1, detectedAt: 8, how: 'ack', reason: 'dek-mismatch' }],
    sig: { alg: 'Ed25519', kid: '0123456789abcdef' },
  } satisfies CheckpointBody,
};

/** Spec 021 AC7: the same inputs under sm3 (`-sm3` version strings), one audit row of each algorithm, and a v 3 body. */
export const KAT_SM3_INPUT = {
  auditRow: { seq: 58, atMicros: '1794787204000000', type: 'audit.alg-switched', actor: 'system', target: 'tenant', payload: '{"after":{"from":"sha256","to":"sm3"},"before":null}', prevHash: 'b2'.repeat(32) },
  body: {
    ...KAT_V2_INPUT.body,
    v: 3,
    seq: 10,
    hashAlg: 'sm3',
    cutoff: '2026-12-03T00:00:00.000Z',
    createdAt: '2026-12-03T00:10:02.481Z',
    audit: { alg: 'sm3', seq: 60, head: 'b3'.repeat(32) },
    sessionEvents: { alg: 'sm3', leaves: 2, rows: 31, root: 'c4'.repeat(32), anomalies: [] },
    sig: { alg: 'SM2', kid: 'fedcba9876543210' },
  } satisfies CheckpointBody,
};

export function computeKat() {
  const { tenantId, sessionId, rows, extraLeaves } = KAT_INPUT;
  const rowHashes = rows.map((r) => sessionEventHash(tenantId, sessionId, r));
  const segment = segmentHash(rowHashes);
  const leaf = leafHash(tenantId, sessionId, 0, 2, segment);
  return {
    input: KAT_INPUT,
    rowHashes,
    segmentHash: segment,
    leaf,
    root: eventsRoot([leaf, ...extraLeaves]),
    emptyRoot: eventsRoot([]),
    v2: (() => {
      const body = checkpointBody(KAT_V2_INPUT.body);
      return {
        input: KAT_V2_INPUT,
        rowHashes: KAT_V2_INPUT.rows.map((r) => sessionEventHash(tenantId, sessionId, r)),
        checkpointBody: body,
        checkpointHash: checkpointHash(body),
      };
    })(),
    sm3: (() => {
      const hashes = rows.map((r) => sessionEventHash(tenantId, sessionId, r, 'sm3'));
      const seg = segmentHash(hashes, 'sm3');
      const lf = leafHash(tenantId, sessionId, 0, 2, seg, 'sm3');
      const body = checkpointBody(KAT_SM3_INPUT.body);
      return {
        input: KAT_SM3_INPUT,
        rowHashes: hashes,
        v2RowHashes: KAT_V2_INPUT.rows.map((r) => sessionEventHash(tenantId, sessionId, r, 'sm3')),
        segmentHash: seg,
        leaf: lf,
        root: eventsRoot([lf, ...extraLeaves], 'sm3'),
        emptyRoot: eventsRoot([], 'sm3'),
        auditHashSha256: auditHash(tenantId, { ...KAT_SM3_INPUT.auditRow, alg: 'sha256' }),
        auditHashSm3: auditHash(tenantId, { ...KAT_SM3_INPUT.auditRow, alg: 'sm3' }),
        checkpointBody: body,
        checkpointHash: checkpointHash(body, 'sm3'),
      };
    })(),
  };
}
