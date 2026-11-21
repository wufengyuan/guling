// Console side of spec 018 (AC7, AC10): checkpoint-aware chain verification, archive status, session retention.
import { auditAlgStep, auditHash, GENESIS_HASH, INTL_AUDIT_ALGS, type AuditRow } from '../audit.ts';
import { authorize, type Principal } from '../authz.ts';
import { DomainError } from '../errors.ts';
import { checkpointHash, checkpointHashAlg, parseCheckpointBody, type CheckpointBreak } from './checkpoint.ts';
import type { CheckpointKeysPort, StoredCheckpoint } from './ports.ts';

export type VerifyMode = 'incremental' | 'full';
export type VerifyReason = 'gap' | 'prev-mismatch' | 'hash-mismatch' | 'unknown-alg' | 'alg-switch-missing' | 'alg-downgrade' | 'checkpoint-signature' | 'checkpoint-link' | 'checkpoint-anchor' | 'checkpoint-broken';

export interface AuditVerificationResult {
  ok: boolean;
  mode: VerifyMode;
  count: number;
  head: string;
  seq?: number;
  reason?: VerifyReason;
  checkpoint: { seq: number; cutoff: string; status: 'ok' | 'broken'; signature: 'ok' } | null;
  unsignedRows: number;
  truncationHint: boolean;
}

export interface RetentionView {
  sessionRetentionDays: number | null;
  pendingDays: number | null;
  purgeNotBefore: string | null;
}

export interface ArchiveStatusStore {
  now(): Promise<Date>;
  /** All checkpoints ascending (bodies included). */
  allCheckpoints(tenantId: string): Promise<StoredCheckpoint[]>;
  page(tenantId: string, before: number | undefined, limit: number): Promise<StoredCheckpoint[]>;
  /** Newest checkpoint seq whose parts all have receipts (archiving is a prefix), 0 when none. */
  archivedThrough(tenantId: string): Promise<number>;
  retention(tenantId: string): Promise<RetentionView>;
  /** `set_tenant_session_retention` (audit written inside the function). */
  setRetention(tenantId: string, days: number | null, actor: string): Promise<RetentionView>;
  rowAt(tenantId: string, seq: number): Promise<AuditRow | undefined>;
  /** Rows after `afterSeq` ascending, streamed in batches. */
  rowsAfter(tenantId: string, afterSeq: number): AsyncIterable<AuditRow>;
  firstType(tenantId: string): Promise<string | undefined>;
}

const ref = (c: StoredCheckpoint | undefined) => (c === undefined ? null : { seq: c.seq, cutoff: c.cutoff.toISOString() });
const VERIFY_TIMEOUT_MS = 120_000;
const DAY_MS = 86_400_000;

export class ArchiveConsoleService {
  private readonly store: ArchiveStatusStore;
  private readonly keys: CheckpointKeysPort;
  private readonly maxLagDays: number;
  private readonly auditAlgs: ReadonlySet<string>;
  private readonly verifying = new Map<string, Promise<AuditVerificationResult>>();

  /** `auditAlgs`: audit-row algorithms the deployment's suite accepts (spec 021 AC5; default intl). */
  constructor(deps: { store: ArchiveStatusStore; keys: CheckpointKeysPort; maxLagDays: number; auditAlgs?: ReadonlySet<string> }) {
    this.store = deps.store;
    this.keys = deps.keys;
    this.maxLagDays = deps.maxLagDays;
    this.auditAlgs = deps.auditAlgs ?? INTL_AUDIT_ALGS;
  }

  /** Concurrent requests for one tenant and mode share a single run, bounded by a timeout. */
  async verifyAudit(p: Principal, mode: VerifyMode = 'incremental'): Promise<AuditVerificationResult> {
    authorize(p, 'audit.read');
    const key = `${p.tenantId}:${mode}`;
    const running = this.verifying.get(key);
    if (running !== undefined) return running;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DomainError('unavailable', '审计链校验超时，请稍后再试')), VERIFY_TIMEOUT_MS);
    });
    const run = Promise.race([this.verify(p.tenantId, mode), timeout]).finally(() => {
      clearTimeout(timer);
      this.verifying.delete(key);
    });
    this.verifying.set(key, run);
    return run;
  }

  private async verify(tenantId: string, mode: VerifyMode): Promise<AuditVerificationResult> {
    const first = await this.store.firstType(tenantId);
    const truncationHint = first !== 'tenant.created' && first !== 'tenant.bootstrapped';
    const cps = await this.store.allCheckpoints(tenantId);
    const latest = cps.at(-1);
    const base = { mode, truncationHint, checkpoint: null };
    // Checkpoint table: contiguous seqs, sha256(body) = hash, prevHash links (all rows; bodies only).
    let prev: StoredCheckpoint | undefined;
    for (const c of cps) {
      const body = parseCheckpointBody(c.body);
      if (body === undefined || c.hashAlg !== checkpointHashAlg(body) || checkpointHash(c.body, c.hashAlg) !== c.hash) return { ...base, ok: false, count: 0, head: GENESIS_HASH, seq: c.seq, reason: 'checkpoint-signature', unsignedRows: 0 };
      if (c.seq !== (prev?.seq ?? 0) + 1 || body.seq !== c.seq || body.prevHash !== (prev?.hash ?? GENESIS_HASH) || c.prevHash !== body.prevHash) {
        return { ...base, ok: false, count: 0, head: GENESIS_HASH, seq: c.seq, reason: 'checkpoint-link', unsignedRows: 0 };
      }
      prev = c;
    }
    let anchor = { seq: 0, head: GENESIS_HASH };
    let anchorAlg: string | undefined;
    let checkpoint: AuditVerificationResult['checkpoint'] = null;
    if (latest !== undefined) {
      const body = parseCheckpointBody(latest.body)!;
      let sig: Buffer;
      try {
        sig = Buffer.from(latest.signature, 'base64url');
      } catch {
        sig = Buffer.alloc(0);
      }
      if (body.sig.kid !== latest.kid || !this.keys.verify(latest.kid, Buffer.from(latest.body, 'utf8'), sig)) {
        return { ...base, ok: false, count: 0, head: GENESIS_HASH, seq: latest.seq, reason: 'checkpoint-signature', unsignedRows: 0 };
      }
      checkpoint = { seq: latest.seq, cutoff: latest.cutoff.toISOString(), status: body.status, signature: 'ok' };
      anchor = { seq: body.audit.seq, head: body.audit.head };
      if (anchor.seq > 0) {
        const row = await this.store.rowAt(tenantId, anchor.seq);
        if (row === undefined || row.hash !== anchor.head) return { ...base, checkpoint, ok: false, count: 0, head: GENESIS_HASH, seq: anchor.seq, reason: 'checkpoint-anchor', unsignedRows: 0 };
        anchorAlg = row.alg;
      }
    }
    // Recompute: from the anchor (incremental) or from genesis (full; the anchor must then lie on the chain).
    const start = mode === 'full' ? { seq: 0, head: GENESIS_HASH } : anchor;
    let expect = start.seq + 1;
    let head = start.head;
    let count = 0;
    let unsignedRows = 0;
    let prevAlg = mode === 'full' ? undefined : anchorAlg;
    for await (const row of this.store.rowsAfter(tenantId, start.seq)) {
      const fail = (reason: VerifyReason) => ({ ...base, checkpoint, ok: false, count, head, seq: row.seq, reason, unsignedRows });
      if (row.seq !== expect) return { ...fail('gap'), seq: expect };
      const step = auditAlgStep(prevAlg, row, this.auditAlgs);
      if (step !== undefined) return fail(step);
      prevAlg = row.alg;
      if (row.prevHash !== head) return fail('prev-mismatch');
      if (auditHash(tenantId, row) !== row.hash) return fail('hash-mismatch');
      if (mode === 'full' && row.seq === anchor.seq && row.hash !== anchor.head) return fail('checkpoint-anchor');
      head = row.hash;
      expect++;
      count++;
      if (row.seq > anchor.seq) unsignedRows++;
    }
    if (checkpoint?.status === 'broken') return { ...base, checkpoint, ok: false, count, head, seq: anchor.seq, reason: 'checkpoint-broken', unsignedRows };
    return { ...base, checkpoint, ok: true, count, head, unsignedRows };
  }

  async archiveStatus(p: Principal, before: number | undefined, limit = 20) {
    authorize(p, 'audit.read');
    const n = Math.min(Math.max(limit, 1), 100);
    const [cps, archivedThrough, now, retention, page] = await Promise.all([
      this.store.allCheckpoints(p.tenantId),
      this.store.archivedThrough(p.tenantId),
      this.store.now(),
      this.store.retention(p.tenantId),
      this.store.page(p.tenantId, before, n),
    ]);
    const latest = cps.at(-1);
    const archived = archivedThrough > 0 ? cps.find((c) => c.seq === archivedThrough) : undefined;
    const reference = archived ?? cps[0];
    const lagDays = reference === undefined ? null : Math.max(0, Math.round(((now.getTime() - reference.cutoff.getTime()) / DAY_MS) * 10) / 10);
    const latestBody = latest === undefined ? undefined : parseCheckpointBody(latest.body);
    const breaks: CheckpointBreak[] = latestBody?.breaks ?? [];
    return {
      latest: ref(latest),
      latestArchived: ref(archived),
      lagDays,
      lagging: lagDays !== null && lagDays > this.maxLagDays,
      maxLagDays: this.maxLagDays,
      status: latest === undefined ? ('none' as const) : latest.status,
      breaks,
      fingerprints: this.keys.fingerprints(),
      retentionPending: { pendingDays: retention.pendingDays, purgeNotBefore: retention.purgeNotBefore },
      checkpoints: page.map((c) => ({
        seq: c.seq,
        cutoff: c.cutoff.toISOString(),
        status: c.status,
        auditSeq: c.auditSeq,
        auditHead: c.auditHead,
        leaves: c.eventsLeaves,
        rows: c.eventsRows,
        anomalies: c.anomalies,
        hash: c.hash,
        kid: c.kid,
        archived: c.seq <= archivedThrough,
        signingDelaySeconds: Math.round((c.createdAt.getTime() - c.cutoff.getTime()) / 1000),
      })),
      nextBefore: page.length === n ? page.at(-1)!.seq : null,
    };
  }

  async getRetention(p: Principal): Promise<RetentionView> {
    authorize(p, 'tenant.retention.read');
    return this.store.retention(p.tenantId);
  }

  async setRetention(p: Principal, days: number | null): Promise<RetentionView> {
    authorize(p, 'tenant.retention.write');
    if (days !== null && (!Number.isInteger(days) || days < 186 || days > 3650)) throw new DomainError('invalid', '会话保留期须为 186–3650 天，或不清理');
    return this.store.setRetention(p.tenantId, days, p.memberId);
  }
}
