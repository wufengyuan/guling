// Ports of the archiver (spec 018 design "领域"): PostgreSQL adapters in packages/db, the S3 adapter in apps/server.
import type { HashName } from '@guling/crypto';
import type { AuditRow } from '../audit.ts';
import type { AckKind, DekAuditEvent, DekLedgerRow, DekPurposeName, SessionEventRow } from './checkpoint.ts';
import type { ArchiveLeaf } from './format.ts';

export interface CheckpointSignerPort {
  /** Key id of the key the next `sign` uses (stable between `prepare` and `sign`). */
  readonly kid: string;
  readonly alg: 'Ed25519' | 'SM2';
  /** Spec 019: a Transit signer learns the current key version (and its kid) here, before each checkpoint. */
  prepare?(): Promise<void>;
  /** May be async (Transit, spec 019 AC7); the implementation verifies its own result before returning it. */
  sign(bytes: Buffer): Buffer | Promise<Buffer>;
}

export interface CheckpointKeysPort {
  verify(kid: string, bytes: Buffer, signature: Buffer): boolean;
  /** Algorithm of a registered key (spec 021: must equal the body's sig.alg). */
  alg?(kid: string): 'Ed25519' | 'SM2' | undefined;
  fingerprints(): { kid: string; fingerprint: string; alg: 'Ed25519' | 'SM2'; fingerprintAlg: 'sha256' | 'sm3' }[];
  spki(kid: string): Buffer | undefined;
}

export interface StoredCheckpoint {
  seq: number;
  cutoff: Date;
  status: 'ok' | 'broken';
  auditSeq: number;
  auditHead: string;
  eventsRoot: string;
  eventsLeaves: number;
  eventsRows: number;
  anomalies: number;
  prevHash: string;
  body: string;
  hash: string;
  kid: string;
  signature: string;
  /** `hash_alg` (spec 021): sha256 for v ≤ 2, sm3 for v 3; must agree with the body's declaration. */
  hashAlg: HashName;
  createdAt: Date;
}

export type NewCheckpoint = Omit<StoredCheckpoint, 'createdAt'>;

export interface StoredLeaf extends ArchiveLeaf {
  checkpointSeq: number;
}

export interface StoredAck {
  id: string;
  seq: number;
  kind: AckKind;
  checkpointSeq: number | null;
  sessionId: string | null;
  watermark: number | null;
  objects: { key: string; versionId: string }[] | null;
  code: string;
  ticket: string;
  rebaseSeq: number | null;
  rebaseHead: string | null;
  /** dek acknowledgements (spec 020): the version and its acknowledged alg / KCV (hex), null when absent. */
  dekPurpose: DekPurposeName | null;
  dekVersion: number | null;
  dekAlg: 1 | 2 | null;
  dekKcv: string | null;
  hash: string;
  createdAt: Date;
}

export interface Receipt {
  checkpointSeq: number;
  part: number;
  parts: number;
  attempt: number;
  objectKey: string;
  versionId: string;
  etag: string;
  checksum: string;
  retainUntil: Date;
}

export interface CheckpointStore {
  /** Database `now()`. */
  now(): Promise<Date>;
  /** The platform crypto suite as the database records it (spec 021: read every round; a missing record throws). */
  platformSuite(): Promise<string>;
  /** Newest first. */
  latest(tenantId: string, n: number): Promise<StoredCheckpoint[]>;
  get(tenantId: string, seq: number): Promise<StoredCheckpoint | undefined>;
  /** Checkpoints whose cutoff lies in [from, to], ascending. */
  inCutoffRange(tenantId: string, from: Date, to: Date): Promise<StoredCheckpoint[]>;
  /** Leaves of one checkpoint in byte order of `leaf`. */
  leavesOf(tenantId: string, seq: number): Promise<ArchiveLeaf[]>;
  /** Leaves of one session, ascending by checkpoint. */
  segmentsOf(tenantId: string, sessionId: string): Promise<StoredLeaf[]>;
  /** Covered sequence per session: max leaf `to`, or a later session-acknowledgement watermark. */
  watermarks(tenantId: string, sessionIds: readonly string[]): Promise<Map<string, number>>;
  /**
   * One transaction: `make` receives the transaction's `now()` (the trigger forces `created_at` to it) and returns the
   * signed checkpoint and its leaves. Rejects on any trigger failure (nothing is written then).
   */
  insert(tenantId: string, make: (createdAt: Date) => { checkpoint: NewCheckpoint; leaves: ArchiveLeaf[] } | Promise<{ checkpoint: NewCheckpoint; leaves: ArchiveLeaf[] }>): Promise<StoredCheckpoint>;
  /** Every checkpoint body, ascending by seq (the DEK baseline is rebuilt from the v2 `keys` records each round). */
  bodies(tenantId: string): Promise<string[]>;
  receipts(tenantId: string): Promise<Receipt[]>;
  addReceipt(tenantId: string, receipt: Receipt): Promise<void>;
  acks(tenantId: string): Promise<StoredAck[]>;
}

export interface AuditRangeReader {
  firstAt(tenantId: string): Promise<Date | undefined>;
  rowAt(tenantId: string, seq: number): Promise<AuditRow | undefined>;
  /** Rows (afterSeq, throughSeq] ascending, read in batches. */
  rows(tenantId: string, afterSeq: number, throughSeq: number): AsyncIterable<AuditRow>;
  /** Distinct `alg` values of rows (afterSeq, throughSeq] (spec 021 coverage rule). */
  algs(tenantId: string, afterSeq: number, throughSeq: number): Promise<string[]>;
  /**
   * Under the tenant's `audit:` advisory lock (no write in flight): the last row before `cutoff` and whether the boundary
   * holds (that row is before the cutoff, the next row — if any — not before it).
   */
  headAtCutoff(tenantId: string, cutoff: Date): Promise<{ seq: number; head: string; boundaryOk: boolean }>;
}

export interface SessionEventSource {
  /** Sessions with events created in [since, cutoff) (since absent: everything before the cutoff). */
  candidates(tenantId: string, since: Date | undefined, cutoff: Date): Promise<string[]>;
  /** Rows with seq > afterSeq and created_at < cutoff, ascending. */
  rows(tenantId: string, sessionId: string, afterSeq: number, cutoff: Date): Promise<SessionEventRow[]>;
  /** First row per session with seq above its watermark and created_at < before (late or back-dated rows). */
  stale(tenantId: string, before: Date): Promise<{ sessionId: string; seq: number }[]>;
  all(tenantId: string, sessionId: string): Promise<SessionEventRow[]>;
  session(tenantId: string, sessionId: string): Promise<{ createdAt: Date; closedAt: Date | null } | undefined>;
}

/** DEK reconciliation inputs (spec 020 AC12): the archiver's column-level view of tenant_data_keys and the DEK audits. */
export interface DekLedger {
  /** Rows created before the cutoff (their crypto.dek-created audit then lies within the checkpoint's head). */
  rows(tenantId: string, before: Date): Promise<DekLedgerRow[]>;
  /** crypto.dek-created / crypto.dek-rewrapped, ascending by audit seq (rewraps after the head included). */
  audits(tenantId: string): Promise<DekAuditEvent[]>;
}

export type PurgeOutcome =
  | 'purged'
  | 'not-found'
  | 'not-ended'
  | 'not-expired'
  | 'retention-off'
  | 'cooling'
  | 'pending'
  | 'review-pending'
  | 'not-covered'
  | 'not-archived'
  | 'lagging'
  | 'chain-broken'
  /** The session has an acknowledged anomaly: rows before the reset watermark were never signed (kept). */
  | 'acknowledged';

export interface RetentionStore {
  candidates(tenantId: string, limit: number): Promise<string[]>;
  purge(tenantId: string, sessionId: string, maxLagDays: number): Promise<{ outcome: PurgeOutcome; events?: number; checkpointSeq?: number }>;
}

export interface ObjectHead {
  versionId: string;
  etag: string;
  checksum: string | undefined;
  lockMode: string | undefined;
  retainUntil: Date | undefined;
}

export interface ObjectVersion {
  key: string;
  versionId: string;
  etag: string;
  deleteMarker: boolean;
}

export type ProbeResult = { ok: true } | { ok: false; step: string };

export interface ArchiveStore {
  /** The WORM probe of AC5 (bucket lock and versioning, locked write, refused delete / shorten / bucket delete). */
  probe(): Promise<ProbeResult>;
  head(key: string, versionId?: string): Promise<ObjectHead | undefined>;
  /** COMPLIANCE lock until `retainUntil`, `x-amz-checksum-sha256`, `If-None-Match: *`. 'exists' when the key is taken. */
  put(key: string, bytes: Buffer, opts: { retainUntil: Date; checksum: string }): Promise<{ versionId: string; etag: string } | 'exists'>;
  listVersions(prefix: string): Promise<ObjectVersion[]>;
  get(key: string, versionId: string): Promise<Buffer>;
  /** Deletes probe versions whose retention has passed; returns how many. */
  cleanupExpiredProbes(): Promise<number>;
}

export interface TenantLock {
  /** Session-level `pg_try_advisory_lock('archiver:' || tenant)`: a release function, or undefined when held elsewhere. */
  tryLock(tenantId: string): Promise<(() => Promise<void>) | undefined>;
}

export interface ArchiveTenants {
  list(): Promise<{ id: string; code: string }[]>;
}
