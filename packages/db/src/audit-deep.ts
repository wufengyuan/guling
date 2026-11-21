// pnpm audit:verify --deep (spec 018 AC7): beyond the full chain recomputation — every checkpoint's signature, link
// and head; every checkpoint's root and leaf count from the database leaves; every unpurged session's segments and the
// time rule; "leaves without rows" without a `session.purged` audit; optionally the archived leaves.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { suiteById, verifiersFor, type CryptoSuite } from '@guling/crypto';
import {
  archivedLeaves,
  auditAlgStep,
  auditHash,
  checkpointProblems,
  eventsRoot,
  GENESIS_HASH,
  parseCheckpointBody,
  sessionSegmentProblem,
  type CheckpointBody,
  type AlgReason,
  type CheckpointKeysPort,
  type StoredAck,
  type StoredCheckpoint,
} from '@guling/core';
import { AUDIT_COLS, CHECKPOINT_COLS, PgSessionEventSource, readAcks, toAuditRow, toCheckpoint } from './archive.ts';
import type { Database } from './pool.ts';

export interface ChainSummary {
  ok: boolean;
  count: number;
  head: string;
  firstType: string | undefined;
  failure?: { seq: number; reason: 'gap' | 'prev-mismatch' | 'hash-mismatch' | AlgReason };
}

/** The platform record's suite (`guling_crypto_suite()`); a missing record throws. */
export async function platformSuite(db: Database): Promise<CryptoSuite> {
  return suiteById((await db.withPlatform((tx) => tx.query<{ s: string }>('select guling_crypto_suite() as s'))).rows[0]!.s);
}

/** Streams the chain in batches (no full read into memory). */
export async function verifyChainStreaming(db: Database, tenantId: string): Promise<ChainSummary> {
  let prev = GENESIS_HASH;
  let expect = 1;
  let firstType: string | undefined;
  let prevAlg: string | undefined;
  // Spec 021 AC5: the platform suite decides the allowed set (intl {sha256}; sm {sha256, sm3}); a missing record throws.
  const allowed = verifiersFor(await platformSuite(db)).auditAlgs as ReadonlySet<string>;
  for (;;) {
    const { rows } = await db.withTenant(tenantId, (tx) => tx.query<Parameters<typeof toAuditRow>[0]>(`select ${AUDIT_COLS} from audit_events where seq >= $1 order by audit_events.seq limit 5000`, [expect]));
    if (rows.length === 0) break;
    for (const raw of rows) {
      const row = toAuditRow(raw);
      firstType ??= row.type;
      if (row.seq !== expect) return { ok: false, count: expect - 1, head: prev, firstType, failure: { seq: expect, reason: 'gap' } };
      const step = auditAlgStep(prevAlg, row, allowed);
      if (step !== undefined) return { ok: false, count: expect - 1, head: prev, firstType, failure: { seq: row.seq, reason: step } };
      prevAlg = row.alg;
      if (row.prevHash !== prev) return { ok: false, count: expect - 1, head: prev, firstType, failure: { seq: row.seq, reason: 'prev-mismatch' } };
      if (auditHash(tenantId, row) !== row.hash) return { ok: false, count: expect - 1, head: prev, firstType, failure: { seq: row.seq, reason: 'hash-mismatch' } };
      prev = row.hash;
      expect++;
    }
  }
  return { ok: true, count: expect - 1, head: prev, firstType };
}

/** A tenant's chain starts with tenant.created (API) or tenant.bootstrapped (bootstrap CLI). */
export const truncationHint = (c: Pick<ChainSummary, 'count' | 'firstType'>) => c.count === 0 || (c.firstType !== 'tenant.created' && c.firstType !== 'tenant.bootstrapped');

export interface DeepReport {
  problems: string[];
  notes: string[];
  checkpoints: number;
  sessions: number;
  acks: StoredAck[];
  history: CheckpointBody['history'] | undefined;
  archiveCompared: boolean;
}

/** Archived leaves per checkpoint seq from a directory of downloaded objects (`<seq>-<part>[-r<n>].<version>.ndjson`). */
function archiveLeavesFrom(dir: string): Map<number, Map<string, string[]>> {
  const out = new Map<number, Map<string, string[]>>();
  const groups = new Map<string, { seq: number; files: { part: number; path: string }[] }>();
  for (const f of readdirSync(dir)) {
    const m = /^(\d{10})-(\d{3})((?:-r\d+)?)\.([^/]+)\.ndjson$/.exec(f);
    if (m === null) continue;
    const id = `${m[1]}${m[3]}.${m[4]}`;
    const g = groups.get(id) ?? { seq: Number(m[1]), files: [] };
    g.files.push({ part: Number(m[2]), path: join(dir, f) });
    groups.set(id, g);
  }
  for (const [id, g] of groups) {
    const leaves = archivedLeaves(g.files.toSorted((a, b) => a.part - b.part).map((f) => readFileSync(f.path)));
    const bySeq = out.get(g.seq) ?? new Map<string, string[]>();
    bySeq.set(id, (leaves ?? []).map((l) => l.leaf).toSorted());
    out.set(g.seq, bySeq);
  }
  return out;
}

export async function deepVerify(db: Database, tenantId: string, keys: CheckpointKeysPort, archiveDir?: string): Promise<DeepReport> {
  const problems: string[] = [];
  // Spec 021 AC5: the platform suite decides the checkpoint versions accepted (intl v ≤ 2; sm v ≤ 3).
  const allowedVersions = verifiersFor(await platformSuite(db)).checkpointVersions;
  const notes: string[] = [];
  const acks = await readAcks(db, tenantId);
  const ackedSessions = new Set(acks.filter((a) => a.kind === 'session').map((a) => a.sessionId));
  const cps = (await db.withTenant(tenantId, (tx) => tx.query<Parameters<typeof toCheckpoint>[0]>(`select ${CHECKPOINT_COLS} from audit_checkpoints order by audit_checkpoints.seq`))).rows.map(toCheckpoint);
  const leaves = (await db.withTenant(tenantId, (tx) =>
    tx.query<{ checkpoint_seq: string; session_id: string; from_seq: string; to_seq: string; segment_hash: string; leaf: string }>('select checkpoint_seq::text, session_id::text, from_seq::text, to_seq::text, segment_hash, leaf from audit_checkpoint_leaves order by audit_checkpoint_leaves.checkpoint_seq, audit_checkpoint_leaves.session_id'),
  )).rows.map((r) => ({ checkpointSeq: Number(r.checkpoint_seq), sessionId: r.session_id, from: Number(r.from_seq), to: Number(r.to_seq), segmentHash: r.segment_hash, leaf: r.leaf }));
  // Checkpoints: signature, link, columns, head row, root and leaf count.
  let previous: StoredCheckpoint | undefined;
  for (const cp of cps) {
    if (cp.seq !== (previous?.seq ?? 0) + 1) problems.push(`检查点 ${cp.seq}：序号不连续`);
    for (const p of checkpointProblems(cp, keys, previous, allowedVersions)) problems.push(`检查点 ${cp.seq}：${p}`);
    const head = cp.auditSeq === 0 ? GENESIS_HASH : (await db.withTenant(tenantId, (tx) => tx.query<{ hash: string }>('select hash from audit_events where seq = $1', [cp.auditSeq]))).rows[0]?.hash;
    if (head !== cp.auditHead) problems.push(`检查点 ${cp.seq}：链头 ${cp.auditSeq} 已不在或被改写`);
    const own = leaves.filter((l) => l.checkpointSeq === cp.seq);
    if (eventsRoot(own.map((l) => l.leaf), cp.hashAlg) !== cp.eventsRoot || own.length !== cp.eventsLeaves) problems.push(`检查点 ${cp.seq}：根或叶子数与数据库叶子不符`);
    const body = parseCheckpointBody(cp.body);
    if (body !== undefined && (body.sessionEvents.root !== cp.eventsRoot || body.sessionEvents.leaves !== own.length)) problems.push(`检查点 ${cp.seq}：签名正文中的根与叶子不符`);
    previous = cp;
  }
  // Sessions: recompute segments of every session that still has rows; leaves without rows need a session.purged audit.
  const cutoffs = new Map(cps.map((c) => [c.seq, c.cutoff]));
  const algs = new Map(cps.map((c) => [c.seq, c.hashAlg]));
  const sessions = [...new Set(leaves.map((l) => l.sessionId))];
  const events = new PgSessionEventSource(db);
  for (const sessionId of sessions) {
    // The archiver's own reader (v1 / v2 row hash chosen per row; spec 020 AC12): the same function as the pre-purge recompute.
    const rows = await events.all(tenantId, sessionId);
    if (rows.length === 0) {
      const purged = (await db.withTenant(tenantId, (tx) => tx.query("select 1 from audit_events where type = 'session.purged' and target = $1 limit 1", [sessionId]))).rows.length > 0;
      if (!purged) problems.push(`会话 ${sessionId}：叶子有、行无，且没有 session.purged 审计（疑似篡改）`);
      continue;
    }
    if (ackedSessions.has(sessionId)) {
      notes.push(`会话 ${sessionId}：会话异常已确认（水位重置），不做连续性重算`);
      continue;
    }
    const segs = leaves.filter((l) => l.sessionId === sessionId);
    const covered = rows.slice(0, segs.at(-1)!.to);
    const problem = sessionSegmentProblem(tenantId, sessionId, covered, segs, cutoffs, (seq) => algs.get(seq) ?? 'sha256');
    if (problem !== undefined) problems.push(`会话 ${sessionId}：${problem}`);
  }
  let archiveCompared = false;
  if (archiveDir !== undefined) {
    archiveCompared = true;
    const archived = archiveLeavesFrom(archiveDir);
    for (const cp of cps) {
      const versions = archived.get(cp.seq);
      if (versions === undefined) continue;
      const fromDb = leaves.filter((l) => l.checkpointSeq === cp.seq).map((l) => l.leaf).toSorted();
      for (const [id, list] of versions) if (JSON.stringify(list) !== JSON.stringify(fromDb)) problems.push(`检查点 ${cp.seq}：归档叶子（${id}）与数据库不符`);
    }
  }
  const latest = cps.at(-1);
  const latestBody = latest === undefined ? undefined : parseCheckpointBody(latest.body);
  if (latestBody?.status === 'broken') problems.push(`最新检查点 ${latest!.seq} 为 broken（未处置的断点）`);
  return { problems, notes, checkpoints: cps.length, sessions: sessions.length, acks, history: latestBody?.history, archiveCompared };
}
