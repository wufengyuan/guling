// Known-answer vectors for the checkpoint digest (spec 018 AC3), synthetic data only. The standalone verifier's tests
// read the same vectors from tools/forensics/test/kat.json; archive-checkpoint.test.ts asserts both agree.
import { eventsRoot, leafHash, segmentHash, sessionEventHash, type SessionEventRow } from '../src/index.ts';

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
  };
}
