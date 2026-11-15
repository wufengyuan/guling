// Spec 018 fixtures (synthetic): checkpoints and archive status.
export const KID = '0123456789abcdef';
export const FINGERPRINT = 'SHA256:3q2+7wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

export const checkpoint = (seq: number, over: Record<string, unknown> = {}) => ({
  seq,
  cutoff: `2026-11-${String(10 + seq).padStart(2, '0')}T00:00:00Z`,
  status: 'ok',
  auditSeq: seq * 10,
  auditHead: `${String(seq)}`.repeat(64),
  leaves: 3,
  rows: 100 + seq,
  anomalies: 0,
  hash: 'b'.repeat(64),
  kid: KID,
  archived: true,
  signingDelaySeconds: 600,
  ...over,
});

export const archive = (over: Record<string, unknown> = {}) => ({
  latest: { seq: 3, cutoff: '2026-11-13T00:00:00Z' },
  latestArchived: { seq: 2, cutoff: '2026-11-12T00:00:00Z' },
  lagDays: 1,
  lagging: false,
  maxLagDays: 3,
  status: 'ok',
  breaks: [],
  fingerprints: [{ kid: KID, fingerprint: FINGERPRINT }],
  retentionPending: { pendingDays: null, purgeNotBefore: null },
  checkpoints: [checkpoint(3), checkpoint(2)],
  nextBefore: null,
  ...over,
});

export const ARCHIVE = 'GET /api/admin/audit/archive?limit=20';
