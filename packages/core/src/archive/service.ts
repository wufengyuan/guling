// The archiver's round (spec 018, ADR-0023): per tenant, under a session-level advisory lock — signed checkpoints,
// WORM archiving, reconciliation, then retention purge when everything is healthy. Fail closed: any doubt skips the
// archiving or the purge and raises an alert; nothing is ever overwritten.
import { createHash } from 'node:crypto';
import { INTL, verifiersFor, type CryptoSuite, type HashName } from '@guling/crypto';
import { auditAlgStep, auditHash, GENESIS_HASH } from '../audit.ts';
import {
  type AckRef,
  type CheckpointBody,
  type CheckpointBreak,
  type DekKeyRecord,
  type SessionAnomaly,
  breaksAfter,
  isDekBreak,
  reconcileDeks,
  byteOrder,
  checkpointBody,
  checkpointHash,
  checkpointHashAlg,
  coverageProblem,
  dateToMicros,
  eventsRoot,
  firstGap,
  historyAfter,
  LOOKBACK_MS,
  MAX_ANOMALIES,
  microsLess,
  nextUtcMidnight,
  parseCheckpointBody,
  segmentOf,
  sessionSegmentProblem,
  type Segment,
} from './checkpoint.ts';
import { archivedLeaves, auditRecord, checkpointRecord, LEAVES_PER_RECORD, leavesRecord, MAX_PARTS, objectKey, PART_HEADER_BYTES, PART_LIMIT, parseObjectKey, partHeader, publicKeyObjectKey, tenantPrefix, type ArchiveLeaf } from './format.ts';
import type {
  ArchiveStore,
  ArchiveTenants,
  AuditRangeReader,
  CheckpointKeysPort,
  CheckpointSignerPort,
  CheckpointStore,
  DekLedger,
  ObjectHead,
  PurgeOutcome,
  Receipt,
  RetentionStore,
  SessionEventSource,
  StoredAck,
  StoredCheckpoint,
  TenantLock,
} from './ports.ts';

export const DAY_MS = 86_400_000;
const SETTLE_MS = 10 * 60_000;
const PROBE_CACHE_MS = 3_600_000;
const PURGE_BATCH = 500;
const STALL_MS = 7 * DAY_MS;

export interface ArchiveConfig {
  /** Object-lock retention (≥ 186 days). */
  retentionDays: number;
  /** Purge refused when the newest archived checkpoint is older than this (1–30). */
  maxLagDays: number;
  /** Part size limit (tests shrink it). */
  partLimit?: number;
}

export interface TenantRound {
  tenantId: string;
  code: string;
  skipped?: 'locked';
  checkpoints: number[];
  archived: number[];
  healthy: boolean;
  purged: number;
  notPurged: Partial<Record<PurgeOutcome | 'mismatch' | 'failed', number>>;
}

export interface RoundResult {
  probe: 'ok' | 'failed' | 'cached';
  tenants: TenantRound[];
  alerts: string[];
}

export type ArchiveLog = (event: Record<string, unknown>) => void;

const sha256b64 = (b: Buffer) => createHash('sha256').update(b).digest('base64');
const iso = (d: Date) => d.toISOString();
/** S3 retention dates have whole seconds. */
const ceilSeconds = (ms: number) => new Date(Math.ceil(ms / 1000) * 1000);
const floorSeconds = (ms: number) => new Date(Math.floor(ms / 1000) * 1000);
const errorText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 300);

const sameLeaf = (a: ArchiveLeaf, b: ArchiveLeaf) => a.sessionId === b.sessionId && a.from === b.from && a.to === b.to && a.segmentHash === b.segmentHash && a.leaf === b.leaf;

class Mismatch extends Error {
  override name = 'ArchiveMismatch';
}

const INTL_CHECKPOINT_VERSIONS = verifiersFor(INTL).checkpointVersions;

/**
 * Problems of a stored checkpoint: body/hash/signature/columns/link (AC2 "签名前校验"). `versions`: the body versions the
 * deployment's suite accepts (`verifiersFor(suite).checkpointVersions`; default intl {1, 2}: v 3 exists only after a switch).
 */
export function checkpointProblems(cp: StoredCheckpoint, keys: CheckpointKeysPort, previous: StoredCheckpoint | undefined, versions: ReadonlySet<number> = INTL_CHECKPOINT_VERSIONS): string[] {
  const problems: string[] = [];
  const body = parseCheckpointBody(cp.body);
  // The body declares its hash algorithm (spec 021 AC7); the stored hash_alg must agree with it.
  const alg: HashName = body === undefined ? cp.hashAlg : checkpointHashAlg(body);
  if (cp.hashAlg !== alg || checkpointHash(cp.body, alg) !== cp.hash) problems.push('body-hash');
  if (body === undefined) return [...problems, 'body-format'];
  if (!versions.has(body.v)) problems.push('version');
  // A kid verifies only with its own key's algorithm; the body's sig.alg must name it (no other algorithm is tried).
  if (keys.alg !== undefined && keys.alg(cp.kid) !== body.sig.alg) problems.push('signature');
  let sig: Buffer;
  try {
    sig = Buffer.from(cp.signature, 'base64url');
  } catch {
    sig = Buffer.alloc(0);
  }
  if (body.sig.kid !== cp.kid || !keys.verify(cp.kid, Buffer.from(cp.body, 'utf8'), sig)) problems.push('signature');
  const columns =
    body.seq === cp.seq &&
    body.cutoff === iso(cp.cutoff) &&
    body.status === cp.status &&
    body.audit.seq === cp.auditSeq &&
    body.audit.head === cp.auditHead &&
    body.sessionEvents.root === cp.eventsRoot &&
    body.sessionEvents.leaves === cp.eventsLeaves &&
    body.sessionEvents.rows === cp.eventsRows &&
    body.sessionEvents.anomalies.length === cp.anomalies &&
    body.prevHash === cp.prevHash;
  if (!columns) problems.push('columns');
  const expectedPrev = previous === undefined ? GENESIS_HASH : previous.hash;
  if ((previous !== undefined || cp.seq === 1) && body.prevHash !== expectedPrev) problems.push('link');
  if (previous !== undefined && previous.seq !== cp.seq - 1) problems.push('link');
  // v never decreases (spec 021 AC5).
  const prevBody = previous === undefined ? undefined : parseCheckpointBody(previous.body);
  if (prevBody !== undefined && body.v < prevBody.v) problems.push('version');
  return problems;
}

export class ArchiveService {
  private readonly tenants: ArchiveTenants;
  private readonly lock: TenantLock;
  private readonly checkpoints: CheckpointStore;
  private readonly audit: AuditRangeReader;
  private readonly events: SessionEventSource;
  private readonly deks: DekLedger;
  private readonly retention: RetentionStore;
  private readonly archive: ArchiveStore;
  private readonly signer: CheckpointSignerPort;
  private readonly keys: CheckpointKeysPort;
  private readonly publicKeysPem: Map<string, string>;
  private readonly config: Required<ArchiveConfig>;
  private readonly suite: CryptoSuite;
  private readonly log: ArchiveLog;
  private probeAt = -Infinity;
  private probeOk = false;
  /** session → first time a stalling outcome was seen (in-process; reset on restart). */
  private readonly stalls = new Map<string, number>();
  private stopping = false;

  constructor(deps: {
    tenants: ArchiveTenants;
    lock: TenantLock;
    checkpoints: CheckpointStore;
    audit: AuditRangeReader;
    events: SessionEventSource;
    deks: DekLedger;
    retention: RetentionStore;
    archive: ArchiveStore;
    signer: CheckpointSignerPort;
    keys: CheckpointKeysPort;
    /** kid → SPKI PEM, written as `audit/v1/keys/<kid>.pem`. */
    publicKeysPem: Map<string, string>;
    config: ArchiveConfig;
    /** The deployment's suite (spec 021): checkpoint version, digests and signature algorithm. Default intl. */
    suite?: CryptoSuite;
    log: ArchiveLog;
  }) {
    this.tenants = deps.tenants;
    this.lock = deps.lock;
    this.checkpoints = deps.checkpoints;
    this.audit = deps.audit;
    this.events = deps.events;
    this.deks = deps.deks;
    this.retention = deps.retention;
    this.archive = deps.archive;
    this.signer = deps.signer;
    this.keys = deps.keys;
    this.publicKeysPem = deps.publicKeysPem;
    if (!Number.isInteger(deps.config.retentionDays) || deps.config.retentionDays < 186) throw new Error('retentionDays must be at least 186');
    if (!Number.isInteger(deps.config.maxLagDays) || deps.config.maxLagDays < 1 || deps.config.maxLagDays > 30) throw new Error('maxLagDays must be 1–30');
    this.config = { partLimit: PART_LIMIT, ...deps.config };
    this.suite = deps.suite ?? INTL;
    if (deps.signer.alg !== this.suite.checkpoint.sigAlg) throw new Error(`checkpoint signer ${deps.signer.alg} does not match the ${this.suite.id} suite (${this.suite.checkpoint.sigAlg})`);
    this.log = deps.log;
  }

  /** SIGTERM: the current tenant finishes, no further tenant starts. */
  stop(): void {
    this.stopping = true;
  }

  async runOnce(opts: { cutoffNow?: boolean } = {}): Promise<RoundResult> {
    const alerts: string[] = [];
    const alert = (event: string, fields: Record<string, unknown> = {}) => {
      alerts.push(event);
      this.log({ level: 'alert', event, ...fields });
    };
    let probe: RoundResult['probe'] = 'cached';
    if (Date.now() - this.probeAt >= PROBE_CACHE_MS || !this.probeOk) {
      const r = await this.archive.probe().catch((error: unknown) => ({ ok: false as const, step: errorText(error) }));
      this.probeAt = Date.now();
      this.probeOk = r.ok;
      probe = r.ok ? 'ok' : 'failed';
      if (!r.ok) alert('audit.worm-probe-failed', { step: r.step });
    }
    if (this.probeOk) {
      try {
        await this.archivePublicKeys();
      } catch (error) {
        this.probeOk = false;
        alert(error instanceof Mismatch ? 'audit.archive-mismatch' : 'audit.archive-failed', { object: 'public-keys', error: errorText(error) });
      }
    }
    // Spec 021: the platform suite is read every round; a missing record or another suite stops the round (fail closed).
    let platform: string;
    try {
      platform = await this.checkpoints.platformSuite();
    } catch (error) {
      alert('crypto.suite-mismatch', { error: errorText(error) });
      return { probe, tenants: [], alerts };
    }
    if (platform !== this.suite.id) {
      alert('crypto.suite-mismatch', { platform, process: this.suite.id });
      return { probe, tenants: [], alerts };
    }
    const results: TenantRound[] = [];
    for (const t of await this.tenants.list()) {
      if (this.stopping) break;
      results.push(await this.tenantRound(t, opts.cutoffNow === true, alert));
    }
    if (this.probeOk) await this.archive.cleanupExpiredProbes().catch((error: unknown) => this.log({ level: 'warn', event: 'audit.probe-cleanup-failed', error: errorText(error) }));
    return { probe, tenants: results, alerts };
  }

  private async tenantRound(t: { id: string; code: string }, cutoffNow: boolean, alert: (e: string, f?: Record<string, unknown>) => void): Promise<TenantRound> {
    const round: TenantRound = { tenantId: t.id, code: t.code, checkpoints: [], archived: [], healthy: false, purged: 0, notPurged: {} };
    const release = await this.lock.tryLock(t.id);
    if (release === undefined) return { ...round, skipped: 'locked' };
    try {
      try {
        round.checkpoints = await this.makeCheckpoints(t.id, cutoffNow, alert);
      } catch (error) {
        alert('audit.checkpoint-failed', { tenantId: t.id, error: errorText(error) });
      }
      let archiveOk = false;
      if (this.probeOk) {
        try {
          round.archived = await this.archiveTenant(t.id);
          await this.reconcile(t.id);
          archiveOk = true;
        } catch (error) {
          alert(error instanceof Mismatch ? 'audit.archive-mismatch' : 'audit.archive-failed', { tenantId: t.id, error: errorText(error) });
        }
      }
      const lagging = await this.lagging(t.id);
      if (lagging !== undefined) alert('audit.archive-lagging', { tenantId: t.id, lagDays: lagging });
      const latest = (await this.checkpoints.latest(t.id, 1))[0];
      round.healthy = archiveOk && lagging === undefined && latest !== undefined && latest.status === 'ok';
      if (round.healthy) await this.purge(t.id, round, alert);
    } finally {
      await release();
    }
    return round;
  }

  // ── checkpoints ─────────────────────────────────────────────────

  private async makeCheckpoints(tenantId: string, cutoffNow: boolean, alert: (e: string, f?: Record<string, unknown>) => void): Promise<number[]> {
    const now = await this.checkpoints.now();
    let prev = (await this.checkpoints.latest(tenantId, 1))[0];
    let start: Date;
    if (prev !== undefined) start = nextUtcMidnight(prev.cutoff);
    else {
      const first = await this.audit.firstAt(tenantId);
      if (first === undefined) return [];
      start = nextUtcMidnight(first);
    }
    const cutoffs: Date[] = [];
    for (let t = start; t.getTime() + SETTLE_MS < now.getTime(); t = new Date(t.getTime() + DAY_MS)) cutoffs.push(t);
    if (cutoffNow) {
      const instant = new Date(now.getTime() - 60_000);
      const last = cutoffs.at(-1) ?? prev?.cutoff;
      if (last === undefined || instant.getTime() > last.getTime()) cutoffs.push(instant);
    }
    const made: number[] = [];
    for (const cutoff of cutoffs) {
      if (this.stopping) break;
      prev = await this.makeCheckpoint(tenantId, prev, cutoff, alert);
      made.push(prev.seq);
    }
    return made;
  }

  /** The newest parseable body at or before `cp` (history and anomalies carry over from it). */
  private async lastGoodBody(tenantId: string, cp: StoredCheckpoint): Promise<CheckpointBody | undefined> {
    let c: StoredCheckpoint | undefined = cp;
    while (c !== undefined) {
      const body = parseCheckpointBody(c.body);
      if (body !== undefined && checkpointHash(c.body, checkpointHashAlg(body)) === c.hash) return body;
      c = c.seq > 1 ? await this.checkpoints.get(tenantId, c.seq - 1) : undefined;
    }
    return undefined;
  }

  private async makeCheckpoint(tenantId: string, prev: StoredCheckpoint | undefined, cutoff: Date, alert: (e: string, f?: Record<string, unknown>) => void): Promise<StoredCheckpoint> {
    const seq = (prev?.seq ?? 0) + 1;
    const detected: CheckpointBreak[] = [];
    let prevBody: CheckpointBody | undefined;
    if (prev !== undefined) {
      const before = prev.seq > 1 ? await this.checkpoints.get(tenantId, prev.seq - 1) : undefined;
      if (checkpointProblems(prev, this.keys, before, verifiersFor(this.suite).checkpointVersions).length > 0) detected.push({ detectedAt: seq, auditSeq: prev.auditSeq, reason: 'signature' });
      prevBody = await this.lastGoodBody(tenantId, prev);
    }
    const head = await this.audit.headAtCutoff(tenantId, cutoff);
    if (!head.boundaryOk) throw new Error('audit rows around the cutoff are out of time order');
    if (prev !== undefined && head.seq < prev.auditSeq) throw new Error('the audit chain is shorter than the previous checkpoint (truncated?)');
    const allAcks = await this.checkpoints.acks(tenantId);
    const newAcks = allAcks.filter((a) => a.seq > (prevBody?.history.acks ?? 0));
    const ackRefs = newAcks.map(ackRef);

    // Incremental verification from the previous head, or from a newer rebase point.
    let anchor = prev === undefined ? { seq: 0, head: GENESIS_HASH } : { seq: prev.auditSeq, head: prev.auditHead };
    for (const a of newAcks) if (a.kind === 'chain' && a.rebaseSeq !== null && a.rebaseHead !== null && a.rebaseSeq >= anchor.seq) anchor = { seq: a.rebaseSeq, head: a.rebaseHead };
    let anchorAlg: string | undefined;
    if (anchor.seq > 0) {
      const row = await this.audit.rowAt(tenantId, anchor.seq);
      anchorAlg = row?.alg;
      if (row === undefined || row.hash !== anchor.head) detected.push({ detectedAt: seq, auditSeq: anchor.seq, reason: 'head-mismatch' });
    }
    const allowed = verifiersFor(this.suite).auditAlgs as ReadonlySet<string>;
    if (head.seq > anchor.seq) {
      let expectSeq = anchor.seq + 1;
      let expectPrev = anchor.head;
      let prevAlg = anchorAlg;
      let problem: CheckpointBreak | undefined;
      for await (const row of this.audit.rows(tenantId, anchor.seq, head.seq)) {
        if (row.seq !== expectSeq) {
          problem = { detectedAt: seq, auditSeq: expectSeq, reason: 'gap' };
          break;
        }
        // Spec 021 AC5: the row's own alg (allowed set, switch row, no downgrade) selects the hash; never another.
        if (auditAlgStep(prevAlg, row, allowed) !== undefined || row.prevHash !== expectPrev || auditHash(tenantId, row) !== row.hash) {
          problem = { detectedAt: seq, auditSeq: row.seq, reason: 'chain-mismatch' };
          break;
        }
        expectPrev = row.hash;
        prevAlg = row.alg;
        expectSeq++;
      }
      if (problem === undefined && expectSeq <= head.seq) problem = { detectedAt: seq, auditSeq: expectSeq, reason: 'gap' };
      if (problem !== undefined && !detected.some((d) => d.reason === 'head-mismatch' && d.auditSeq === problem.auditSeq - 1)) detected.push(problem);
    }

    // Spec 021 AC5 coverage rule: audit.alg (the suite's hash) equals the alg of every covered row and of the head row.
    const auditAlg = this.suite.checkpoint.hashAlg;
    const coverage = coverageProblem(
      { v: this.suite.checkpoint.version, audit: { alg: auditAlg, seq: head.seq, head: head.head } },
      prevBody,
      await this.audit.algs(tenantId, prev?.auditSeq ?? 0, head.seq),
      head.seq === 0 ? undefined : (await this.audit.rowAt(tenantId, head.seq))?.alg,
      auditAlg,
    );
    if (coverage !== undefined) throw new Error(`${coverage}: the rows up to audit seq ${head.seq} do not all use ${auditAlg}`);
    const digest = await this.sessionDigest(tenantId, prev, prevBody, cutoff, newAcks);
    if (digest.anomalies.length > MAX_ANOMALIES) {
      detected.push({ detectedAt: seq, auditSeq: head.seq, reason: 'too-many-anomalies' });
      digest.anomalies = digest.anomalies.slice(0, MAX_ANOMALIES);
    }
    // Spec 020 AC12: DEK reconciliation in the same round (baseline from earlier v2 bodies and dek acknowledgements).
    const recorded: { keys: DekKeyRecord[] }[] = [];
    for (const text of await this.checkpoints.bodies(tenantId)) {
      const b = parseCheckpointBody(text);
      if (b !== undefined && b.v >= 2 && b.keys !== undefined) recorded.push({ keys: b.keys });
    }
    const dek = reconcileDeks({
      seq,
      auditSeq: head.seq,
      recorded,
      acks: allAcks.filter((a) => a.kind === 'dek').map(ackRef),
      newAckIds: new Set(newAcks.map((a) => a.id)),
      previousBreaks: (prevBody?.breaks ?? []).filter(isDekBreak),
      rows: await this.deks.rows(tenantId, cutoff),
      audits: await this.deks.audits(tenantId),
    });
    const chain = breaksAfter((prevBody?.breaks ?? []).filter((b) => !isDekBreak(b)), detected, ackRefs);
    const breaks = [...chain.breaks, ...dek.breaks];
    const status = breaks.length > 0 ? 'broken' : 'ok';
    const history = historyAfter(prevBody?.history, seq, detected.length + dek.detected.length, ackRefs.length);
    const prevHash = prev?.hash ?? GENESIS_HASH;
    await this.signer.prepare?.();
    const v = this.suite.checkpoint.version;
    const stored = await this.checkpoints.insert(tenantId, async (createdAt) => {
      const body = checkpointBody({
        v,
        kind: 'guling-audit-checkpoint',
        tenantId,
        seq,
        cutoff: iso(cutoff),
        createdAt: iso(createdAt),
        ...(v === 3 ? { hashAlg: 'sm3' as const } : {}),
        prevHash,
        audit: { alg: auditAlg, seq: head.seq, head: head.head },
        sessionEvents: { alg: auditAlg, leaves: digest.leaves.length, rows: digest.rows, root: digest.root, anomalies: digest.anomalies },
        status,
        breaks,
        acks: ackRefs,
        history,
        keys: dek.keys,
        resolved: dek.resolved,
        sig: { alg: this.signer.alg, kid: this.signer.kid },
      });
      const signature = (await this.signer.sign(Buffer.from(body, 'utf8'))).toString('base64url');
      return {
        checkpoint: {
          seq,
          cutoff,
          status,
          auditSeq: head.seq,
          auditHead: head.head,
          eventsRoot: digest.root,
          eventsLeaves: digest.leaves.length,
          eventsRows: digest.rows,
          anomalies: digest.anomalies.length,
          prevHash,
          body,
          hash: checkpointHash(body, auditAlg),
          kid: this.signer.kid,
          signature,
          hashAlg: auditAlg,
        },
        leaves: digest.leaves,
      };
    });
    if (dek.detected.length > 0) alert('crypto.dek-mismatch', { tenantId, checkpointSeq: seq, breaks: dek.detected.map((d) => ({ purpose: d.dekPurpose, version: d.dekVersion, reason: d.reason })) });
    if (detected.length > 0) alert('audit.chain-broken', { tenantId, checkpointSeq: seq, breaks: detected.map((d) => ({ auditSeq: d.auditSeq, reason: d.reason })) });
    if (newAcks.length > 0) alert('audit.break-acked', { tenantId, checkpointSeq: seq, acks: newAcks.map((a) => ({ seq: a.seq, kind: a.kind, code: a.code, ticket: a.ticket })) });
    return stored;
  }

  /** AC3: per-session watermarks, a 1-hour lookback, anomalies that only affect their session. */
  private async sessionDigest(
    tenantId: string,
    prev: StoredCheckpoint | undefined,
    prevBody: CheckpointBody | undefined,
    cutoff: Date,
    newAcks: readonly StoredAck[],
  ): Promise<{ leaves: Segment[]; rows: number; root: string; anomalies: SessionAnomaly[] }> {
    const acked = new Set(newAcks.filter((a) => a.kind === 'session' && a.sessionId !== null).map((a) => a.sessionId!));
    const anomalies: SessionAnomaly[] = (prevBody?.sessionEvents.anomalies ?? []).filter((a) => !acked.has(a.sessionId));
    const flagged = new Set(anomalies.map((a) => a.sessionId));
    const lower = prev === undefined ? undefined : new Date(prev.cutoff.getTime() - LOOKBACK_MS);
    const candidates = new Set((await this.events.candidates(tenantId, lower, cutoff)).map((s) => s.toLowerCase()));
    for (const s of acked) candidates.add(s);
    const ids = [...candidates].filter((s) => !flagged.has(s)).toSorted();
    const marks = await this.checkpoints.watermarks(tenantId, ids);
    const leaves: Segment[] = [];
    let rows = 0;
    for (const id of ids) {
      const w = marks.get(id) ?? 0;
      const found = await this.events.rows(tenantId, id, w, cutoff);
      if (found.length === 0) continue;
      if (lower !== undefined) {
        const lowerMicros = dateToMicros(lower);
        const stale = found.find((r) => microsLess(r.atMicros, lowerMicros));
        if (stale !== undefined) {
          anomalies.push({ sessionId: id, reason: 'session-stale', seq: Number(stale.seq) });
          flagged.add(id);
          continue;
        }
      }
      const gap = firstGap(w, found);
      if (gap !== undefined) {
        anomalies.push({ sessionId: id, reason: 'session-gap', seq: gap });
        flagged.add(id);
        continue;
      }
      leaves.push(segmentOf(tenantId, id, w, found, this.suite.checkpoint.hashAlg));
      rows += found.length;
    }
    if (lower !== undefined) {
      for (const s of await this.events.stale(tenantId, lower)) {
        const id = s.sessionId.toLowerCase();
        if (flagged.has(id) || leaves.some((l) => l.sessionId === id)) continue;
        anomalies.push({ sessionId: id, reason: 'session-stale', seq: s.seq });
        flagged.add(id);
      }
    }
    anomalies.sort((a, b) => byteOrder(a.sessionId, b.sessionId));
    return { leaves, rows, root: eventsRoot(leaves.map((l) => l.leaf), this.suite.checkpoint.hashAlg), anomalies };
  }

  // ── archiving ───────────────────────────────────────────────────

  private async archivePublicKeys(): Promise<void> {
    for (const [kid, pem] of this.publicKeysPem) {
      const key = publicKeyObjectKey(kid);
      const bytes = Buffer.from(pem, 'utf8');
      const existing = await this.archive.head(key);
      if (existing !== undefined) {
        if (existing.checksum !== undefined && existing.checksum !== sha256b64(bytes)) throw new Mismatch(`public key object ${kid} differs`);
        continue;
      }
      const put = await this.archive.put(key, bytes, { retainUntil: ceilSeconds((await this.checkpoints.now()).getTime() + this.config.retentionDays * DAY_MS), checksum: sha256b64(bytes) });
      if (put === 'exists') continue;
    }
  }

  /** Archives every checkpoint without a complete receipt set, in order (re-sends first where acknowledged). */
  private async archiveTenant(tenantId: string): Promise<number[]> {
    const receipts = await this.checkpoints.receipts(tenantId);
    const acks = (await this.checkpoints.acks(tenantId)).filter((a) => a.kind === 'archive' && a.checkpointSeq !== null);
    const latest = (await this.checkpoints.latest(tenantId, 1))[0];
    if (latest === undefined) return [];
    const complete = (seq: number, attempt?: number) => {
      const rs = receipts.filter((r) => r.checkpointSeq === seq && (attempt === undefined || r.attempt === attempt));
      const byAttempt = new Map<number, Receipt[]>();
      for (const r of rs) byAttempt.set(r.attempt, [...(byAttempt.get(r.attempt) ?? []), r]);
      return [...byAttempt.values()].some((list) => list.length === list[0]!.parts);
    };
    const work: { seq: number; attempt: number }[] = [];
    for (const a of acks) if (!complete(a.checkpointSeq!, a.seq)) work.push({ seq: a.checkpointSeq!, attempt: a.seq });
    for (let s = 1; s <= latest.seq; s++) if (!complete(s) && !work.some((w) => w.seq === s)) work.push({ seq: s, attempt: 0 });
    work.sort((a, b) => a.seq - b.seq || a.attempt - b.attempt);
    const done: number[] = [];
    for (const w of work) {
      const cp = await this.checkpoints.get(tenantId, w.seq);
      if (cp === undefined) throw new Error(`checkpoint ${w.seq} missing`);
      const written = await this.archiveCheckpoint(tenantId, cp, w.attempt);
      await this.compareLeaves(tenantId, cp, written);
      done.push(w.seq);
    }
    return done;
  }

  /** Record lines of one checkpoint's archive, in order: checkpoint, leaves, audit rows (prev audit.seq, audit.seq]. */
  private async *records(tenantId: string, cp: StoredCheckpoint): AsyncGenerator<string> {
    yield checkpointRecord(cp.body, cp.signature);
    const leaves = await this.checkpoints.leavesOf(tenantId, cp.seq);
    for (let i = 0; i < leaves.length; i += LEAVES_PER_RECORD) yield leavesRecord(leaves.slice(i, i + LEAVES_PER_RECORD));
    const prevAuditSeq = cp.seq > 1 ? ((await this.checkpoints.get(tenantId, cp.seq - 1))?.auditSeq ?? 0) : 0;
    if (cp.auditSeq > prevAuditSeq) for await (const row of this.audit.rows(tenantId, prevAuditSeq, cp.auditSeq)) yield auditRecord(row);
  }

  /** Two passes (sizes, then bytes): deterministic parts, memory bounded by one part. */
  private async archiveCheckpoint(tenantId: string, cp: StoredCheckpoint, attempt: number): Promise<{ key: string; versionId: string }[]> {
    const room = this.config.partLimit - PART_HEADER_BYTES;
    const counts: number[] = [0];
    let used = 0;
    for await (const rec of this.records(tenantId, cp)) {
      const n = Buffer.byteLength(rec, 'utf8');
      if (n > room) throw new Error('an archive record exceeds the part size');
      if (used + n > room) {
        counts.push(0);
        used = 0;
      }
      counts[counts.length - 1]!++;
      used += n;
    }
    const parts = counts.length;
    if (parts > MAX_PARTS) throw new Error('checkpoint needs more than 1000 parts');
    const written: { key: string; versionId: string }[] = [];
    let part = 0;
    let chunks: Buffer[] = [Buffer.from(partHeader(cp.seq, 0, parts), 'utf8')];
    let inPart = 0;
    const flush = async () => {
      const key = objectKey(tenantId, cp.seq, part, attempt);
      const bytes = Buffer.concat(chunks);
      const receipt = await this.putPart(key, bytes, cp);
      await this.checkpoints.addReceipt(tenantId, { ...receipt, checkpointSeq: cp.seq, part, parts, attempt, objectKey: key });
      written.push({ key, versionId: receipt.versionId });
    };
    for await (const rec of this.records(tenantId, cp)) {
      if (inPart === counts[part]) {
        await flush();
        part++;
        chunks = [Buffer.from(partHeader(cp.seq, part, parts), 'utf8')];
        inPart = 0;
      }
      chunks.push(Buffer.from(rec, 'utf8'));
      inPart++;
    }
    await flush();
    if (part !== parts - 1) throw new Error('archive records changed between the two passes');
    return written;
  }

  private async putPart(key: string, bytes: Buffer, cp: StoredCheckpoint): Promise<Omit<Receipt, 'checkpointSeq' | 'part' | 'parts' | 'attempt' | 'objectKey'>> {
    const checksum = sha256b64(bytes);
    const existing = await this.archive.head(key);
    if (existing !== undefined) return this.adopt(key, checksum, cp);
    const retainUntil = ceilSeconds((await this.checkpoints.now()).getTime() + this.config.retentionDays * DAY_MS);
    const put = await this.archive.put(key, bytes, { retainUntil, checksum });
    if (put === 'exists') return this.adopt(key, checksum, cp);
    const head = await this.archive.head(key, put.versionId);
    if (head === undefined || head.lockMode !== 'COMPLIANCE' || head.retainUntil === undefined || head.retainUntil.getTime() < floorSeconds(retainUntil.getTime()).getTime() || head.checksum !== checksum) {
      throw new Error(`object ${key}: lock mode, retention or checksum not as written (no receipt)`);
    }
    return { versionId: put.versionId, etag: head.etag, checksum, retainUntil: head.retainUntil };
  }

  /**
   * The key already exists: a crash after PUT is adopted only when there is exactly one version whose checksum, lock mode
   * and retention match what regenerating the part gives; anything else is an archive mismatch (never overwritten).
   */
  private async adopt(key: string, checksum: string, cp: StoredCheckpoint): Promise<Omit<Receipt, 'checkpointSeq' | 'part' | 'parts' | 'attempt' | 'objectKey'>> {
    const versions = (await this.archive.listVersions(key)).filter((v) => v.key === key);
    if (versions.length !== 1 || versions[0]!.deleteMarker) throw new Mismatch(`object ${key} exists with ${versions.length} versions`);
    const head: ObjectHead | undefined = await this.archive.head(key, versions[0]!.versionId);
    const earliest = floorSeconds(cp.createdAt.getTime() + this.config.retentionDays * DAY_MS);
    if (head === undefined || head.checksum !== checksum || head.lockMode !== 'COMPLIANCE' || head.retainUntil === undefined || head.retainUntil.getTime() < earliest.getTime()) {
      throw new Mismatch(`object ${key} exists with different content or lock`);
    }
    return { versionId: head.versionId, etag: head.etag, checksum, retainUntil: head.retainUntil };
  }

  /** AC5: read the archived leaves back once and compare them with the database's. */
  private async compareLeaves(tenantId: string, cp: StoredCheckpoint, written: { key: string; versionId: string }[]): Promise<void> {
    const parts: Buffer[] = [];
    for (const w of written) parts.push(await this.archive.get(w.key, w.versionId));
    const archived = archivedLeaves(parts);
    const db = await this.checkpoints.leavesOf(tenantId, cp.seq);
    if (archived === undefined || archived.length !== db.length || archived.some((l, i) => !sameLeaf(l, db[i]!))) throw new Mismatch(`archived leaves of checkpoint ${cp.seq} differ from the database`);
  }

  /** AC5 reconciliation: LIST versions under the tenant prefix against the receipts. */
  private async reconcile(tenantId: string): Promise<void> {
    const receipts = await this.checkpoints.receipts(tenantId);
    const acks = (await this.checkpoints.acks(tenantId)).filter((a) => a.kind === 'archive');
    const tolerated = new Set(acks.flatMap((a) => (a.objects ?? []).map((o) => `${o.key}#${o.versionId}`)));
    const all = await this.archive.listVersions(tenantPrefix(tenantId));
    const present = new Set(all.filter((v) => !v.deleteMarker).map((v) => v.key));
    const versions = all.filter((v) => !tolerated.has(`${v.key}#${v.versionId}`));
    const problems: string[] = [];
    const byKey = new Map<string, typeof versions>();
    for (const v of versions) byKey.set(v.key, [...(byKey.get(v.key) ?? []), v]);
    const now = (await this.checkpoints.now()).getTime();
    let maxObjectSeq = 0;
    for (const [key, vs] of byKey) {
      const parsed = parseObjectKey(tenantId, key);
      if (parsed === undefined) {
        problems.push(`unexpected key ${key}`);
        continue;
      }
      maxObjectSeq = Math.max(maxObjectSeq, parsed.seq);
      if (vs.length > 1 || vs.some((v) => v.deleteMarker)) problems.push(`${key}: ${vs.length} versions`);
      const r = receipts.find((x) => x.objectKey === key);
      if (r === undefined) problems.push(`${key}: no receipt`);
      else if (!vs.some((v) => v.versionId === r.versionId && v.etag === r.etag)) problems.push(`${key}: version or etag differs from the receipt`);
    }
    for (const r of receipts) {
      if (r.retainUntil.getTime() <= now) continue; // retention passed: allowed to be gone
      if (!present.has(r.objectKey)) problems.push(`${r.objectKey}: missing`);
    }
    const maxReceiptSeq = Math.max(0, ...receipts.map((r) => r.checkpointSeq));
    if (maxObjectSeq !== maxReceiptSeq && !(maxObjectSeq === 0 && receipts.every((r) => r.retainUntil.getTime() <= now))) problems.push(`newest archived checkpoint ${maxObjectSeq}, newest receipt ${maxReceiptSeq}`);
    // Checksums of the newest checkpoint's parts (older ones: version id and ETag, above).
    for (const r of receipts.filter((x) => x.checkpointSeq === maxReceiptSeq && x.retainUntil.getTime() > now)) {
      const h = await this.archive.head(r.objectKey, r.versionId);
      if (h === undefined || h.checksum !== r.checksum) problems.push(`${r.objectKey}: checksum differs from the receipt`);
    }
    if (problems.length > 0) throw new Mismatch(problems.slice(0, 5).join('; '));
  }

  /** Days the newest archived checkpoint lags behind now, when beyond the threshold. */
  private async lagging(tenantId: string): Promise<number | undefined> {
    const latest = (await this.checkpoints.latest(tenantId, 1))[0];
    if (latest === undefined) return undefined;
    const receipts = await this.checkpoints.receipts(tenantId);
    let archived = 0;
    for (let s = 1; s <= latest.seq; s++) {
      const rs = receipts.filter((r) => r.checkpointSeq === s);
      const attempts = new Set(rs.map((r) => r.attempt));
      if (![...attempts].some((a) => rs.filter((r) => r.attempt === a).length === rs.find((r) => r.attempt === a)!.parts)) break;
      archived = s;
    }
    const now = await this.checkpoints.now();
    const reference = archived > 0 ? (await this.checkpoints.get(tenantId, archived))!.cutoff : (await this.checkpoints.get(tenantId, 1))!.cutoff;
    const lag = (now.getTime() - reference.getTime()) / DAY_MS;
    return lag > this.config.maxLagDays ? Math.floor(lag) : undefined;
  }

  // ── retention ───────────────────────────────────────────────────

  private async purge(tenantId: string, round: TenantRound, alert: (e: string, f?: Record<string, unknown>) => void): Promise<void> {
    const candidates = (await this.retention.candidates(tenantId, PURGE_BATCH)).slice(0, PURGE_BATCH);
    if (candidates.length === 0) return;
    const acked = new Set((await this.checkpoints.acks(tenantId)).filter((a) => a.kind === 'session').map((a) => a.sessionId));
    const count = (k: keyof TenantRound['notPurged']) => (round.notPurged[k] = (round.notPurged[k] ?? 0) + 1);
    for (const sessionId of candidates) {
      if (this.stopping) break;
      // A session whose anomaly was acknowledged has uncovered rows: kept (the stricter reading of AC3).
      if (acked.has(sessionId)) {
        count('acknowledged');
        continue;
      }
      let consistent: boolean;
      try {
        consistent = await this.recomputeSession(tenantId, sessionId);
      } catch (error) {
        consistent = false;
        this.log({ level: 'warn', event: 'session.purge-recompute-error', tenantId, sessionId, error: errorText(error) });
      }
      if (!consistent) {
        alert('session.purge-mismatch', { tenantId, sessionId });
        count('mismatch');
        continue;
      }
      try {
        const r = await this.retention.purge(tenantId, sessionId, this.config.maxLagDays);
        if (r.outcome === 'purged') {
          round.purged++;
          this.stalls.delete(sessionId);
          continue;
        }
        count(r.outcome);
        if (r.outcome === 'pending' || r.outcome === 'review-pending' || r.outcome === 'not-covered') {
          const since = this.stalls.get(sessionId) ?? Date.now();
          this.stalls.set(sessionId, since);
          if (Date.now() - since >= STALL_MS) alert('session.purge-stalled', { tenantId, sessionId, outcome: r.outcome });
        }
      } catch (error) {
        count('failed');
        alert('session.purge-failed', { tenantId, sessionId, error: errorText(error) });
      }
    }
    if (Object.keys(round.notPurged).length > 0) this.log({ level: 'info', event: 'session.purge-skipped', tenantId, counts: round.notPurged });
  }

  /**
   * AC11 pre-check: the session's segments recomputed from its rows (contiguous from 0, same leaves, last `to` = max seq,
   * time rule), and every checkpoint with a cutoff in [created − 1 h, closed + 1 day] recomputed from the database leaves.
   */
  async recomputeSession(tenantId: string, sessionId: string): Promise<boolean> {
    const info = await this.events.session(tenantId, sessionId);
    if (info === undefined || info.closedAt === null) return false;
    const rows = await this.events.all(tenantId, sessionId);
    const segs = await this.checkpoints.segmentsOf(tenantId, sessionId);
    const cutoffs = new Map<number, Date>();
    const algs = new Map<number, HashName>();
    for (const seq of new Set(segs.flatMap((s) => [s.checkpointSeq, s.checkpointSeq - 1]))) {
      const cp = seq >= 1 ? await this.checkpoints.get(tenantId, seq) : undefined;
      if (cp !== undefined) {
        cutoffs.set(seq, cp.cutoff);
        algs.set(seq, cp.hashAlg);
      }
    }
    // Each segment is recomputed with its own checkpoint's algorithm (spec 021 AC7); an unknown checkpoint fails below.
    if (sessionSegmentProblem(tenantId, sessionId, rows, segs, cutoffs, (seq) => algs.get(seq) ?? 'sha256') !== undefined) return false;
    const window = await this.checkpoints.inCutoffRange(tenantId, new Date(info.createdAt.getTime() - LOOKBACK_MS), new Date(info.closedAt.getTime() + DAY_MS));
    for (const cp of window) {
      const leaves = await this.checkpoints.leavesOf(tenantId, cp.seq);
      const body = parseCheckpointBody(cp.body);
      const root = eventsRoot(leaves.map((l) => l.leaf), body === undefined ? cp.hashAlg : checkpointHashAlg(body));
      if (body === undefined || checkpointHashAlg(body) !== cp.hashAlg || root !== cp.eventsRoot || body.sessionEvents.root !== root || leaves.length !== cp.eventsLeaves || body.sessionEvents.leaves !== leaves.length) return false;
    }
    return true;
  }
}

function ackRef(a: StoredAck): AckRef {
  const ref: AckRef = { ackId: a.id, kind: a.kind, hash: a.hash };
  if (a.kind === 'chain') return { ...ref, checkpointSeq: a.checkpointSeq!, rebaseSeq: a.rebaseSeq!, rebaseHead: a.rebaseHead! };
  if (a.kind === 'session') return { ...ref, sessionId: a.sessionId!, watermark: a.watermark! };
  if (a.kind === 'dek') return { ...ref, dekPurpose: a.dekPurpose!, dekVersion: a.dekVersion!, alg: a.dekAlg, kcv: a.dekKcv };
  return { ...ref, checkpointSeq: a.checkpointSeq! };
}
