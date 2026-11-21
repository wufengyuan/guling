// In-memory adapters for the archiver (spec 018 T006): a fake database (checkpoints, leaves, receipts, acks, audit and
// session rows) and a fake S3 with object-lock semantics. Synthetic data only.
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { CheckpointKeyring, Ed25519CheckpointSigner, hashByName, INTL, SM, Sm2CheckpointSigner, Sm2PrivateKey, verifiersFor, type CryptoSuite } from '@guling/crypto';
import {
  ArchiveService,
  auditHash,
  canonicalJson,
  eventsRoot,
  GENESIS_HASH,
  type ArchiveConfig,
  type ArchiveLeaf,
  type ArchiveStore,
  type AuditRow,
  type DekAuditEvent,
  type DekLedgerRow,
  type ObjectHead,
  type ObjectVersion,
  type ProbeResult,
  type PurgeOutcome,
  type Receipt,
  type SessionEventRow,
  type StoredAck,
  type StoredCheckpoint,
  type StoredLeaf,
} from '../src/index.ts';

export const TENANT = '00000000-0000-4000-8000-0000000000a1';
export const TENANT_B = '00000000-0000-4000-8000-0000000000b2';
const DAY = 86_400_000;
const micros = (d: Date) => (BigInt(d.getTime()) * 1000n).toString();

interface EventRow extends SessionEventRow {
  at: Date;
}

interface SessionInfo {
  createdAt: Date;
  closedAt: Date | null;
}

export class FakeDb {
  now = new Date('2026-11-10T08:00:00.000Z');
  /** The platform record (spec 021); the fake audit trigger follows the database's rules. */
  suite: CryptoSuite = INTL;
  platformSuite: string | undefined = undefined;
  tenants: { id: string; code: string }[] = [{ id: TENANT, code: 'synth-a' }];
  audit = new Map<string, AuditRow[]>();
  events = new Map<string, Map<string, EventRow[]>>();
  sessions = new Map<string, SessionInfo>();
  checkpoints = new Map<string, StoredCheckpoint[]>();
  leaves = new Map<string, StoredLeaf[]>();
  receiptsOf = new Map<string, Receipt[]>();
  acksOf = new Map<string, StoredAck[]>();
  locks = new Set<string>();
  purgeOutcome: (sessionId: string) => PurgeOutcome = () => 'purged';
  purged: string[] = [];
  failInsert = false;
  /** tenant_data_keys as the archiver sees it, and the DEK audits (spec 020 AC12). */
  dekRows = new Map<string, DekLedgerRow[]>();
  dekAudits = new Map<string, DekAuditEvent[]>();

  advance(ms: number): void {
    this.now = new Date(this.now.getTime() + ms);
  }

  /** Appends an audit row computed exactly like the database trigger (v1 hash). */
  addAudit(tenantId: string, type = 'test.event', at = new Date(this.now.getTime() - 5 * 60_000)): AuditRow {
    const rows = this.audit.get(tenantId) ?? [];
    const prev = rows.at(-1);
    // The 0032 trigger: sm3 after an sm3 head or for a new sm tenant; under sm a sha256 head accepts only alg-switched.
    let alg = 'sha256';
    if (prev?.alg === 'sm3' || (this.suite.id === 'sm' && prev === undefined)) alg = 'sm3';
    else if (this.suite.id === 'sm') {
      if (type !== 'audit.alg-switched') throw new Error('audit_events: chain must switch to sm3 first');
      alg = 'sm3';
    }
    const base = { seq: rows.length + 1, atMicros: micros(at), type, actor: 'system', target: `t-${rows.length + 1}`, payload: canonicalJson({ after: { n: rows.length + 1 } }), alg, prevHash: prev?.hash ?? GENESIS_HASH };
    const row = { ...base, hash: auditHash(tenantId, base) };
    rows.push(row);
    this.audit.set(tenantId, rows);
    return row;
  }

  addEvent(tenantId: string, sessionId: string, at = new Date(this.now.getTime() - 5 * 60_000), seq?: number): EventRow {
    const bySession = this.events.get(tenantId) ?? new Map<string, EventRow[]>();
    const rows = bySession.get(sessionId) ?? [];
    const row: EventRow = { seq: String(seq ?? rows.length + 1), atMicros: micros(at), at, type: 'message.delta', payloadText: canonicalJson({ text: `合成内容 ${rows.length + 1}` }) };
    rows.push(row);
    bySession.set(sessionId, rows);
    this.events.set(tenantId, bySession);
    if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, { createdAt: at, closedAt: null });
    return row;
  }

  cps(tenantId: string): StoredCheckpoint[] {
    return this.checkpoints.get(tenantId) ?? [];
  }

  /** A DEK row created through dek_insert (row + its crypto.dek-created audit). */
  addDek(tenantId: string, row: DekLedgerRow, audited = true): void {
    this.dekRows.set(tenantId, [...(this.dekRows.get(tenantId) ?? []), row]);
    if (audited) {
      const a = this.addAudit(tenantId, 'crypto.dek-created');
      this.dekAudits.set(tenantId, [...(this.dekAudits.get(tenantId) ?? []), { type: 'crypto.dek-created', seq: a.seq, purpose: row.purpose, version: row.version, alg: row.alg, kcv: row.kcv, kekVersion: row.kekVersion }]);
    }
  }

  addAck(
    tenantId: string,
    ack: Omit<StoredAck, 'id' | 'seq' | 'hash' | 'createdAt' | 'code' | 'ticket' | 'dekPurpose' | 'dekVersion' | 'dekAlg' | 'dekKcv'> & Partial<Pick<StoredAck, 'dekPurpose' | 'dekVersion' | 'dekAlg' | 'dekKcv'>> & { code?: string; ticket?: string },
  ): StoredAck {
    const list = this.acksOf.get(tenantId) ?? [];
    const full: StoredAck = { id: randomUUID(), seq: list.length + 1, hash: createHash('sha256').update(randomUUID()).digest('hex'), createdAt: this.now, code: 'restored-from-backup', ticket: 'OPS-1', dekPurpose: null, dekVersion: null, dekAlg: null, dekKcv: null, ...ack };
    list.push(full);
    this.acksOf.set(tenantId, list);
    return full;
  }

  // ── ports ──
  tenantsPort = { list: async () => this.tenants };
  deksPort = {
    rows: async (t: string, _before: Date) => (this.dekRows.get(t) ?? []).map((r) => ({ ...r })),
    audits: async (t: string) => this.dekAudits.get(t) ?? [],
  };
  lockPort = {
    tryLock: async (tenantId: string) => {
      if (this.locks.has(tenantId)) return undefined;
      this.locks.add(tenantId);
      return async () => void this.locks.delete(tenantId);
    },
  };
  checkpointPort = {
    now: async () => this.now,
    platformSuite: async () => {
      const s = this.platformSuite ?? this.suite.id;
      if (s === 'missing') throw new Error('platform_crypto_suite is missing');
      return s;
    },
    latest: async (t: string, n: number) => this.cps(t).toReversed().slice(0, n),
    get: async (t: string, seq: number) => this.cps(t).find((c) => c.seq === seq),
    inCutoffRange: async (t: string, from: Date, to: Date) => this.cps(t).filter((c) => c.cutoff >= from && c.cutoff <= to),
    leavesOf: async (t: string, seq: number): Promise<ArchiveLeaf[]> =>
      (this.leaves.get(t) ?? []).filter((l) => l.checkpointSeq === seq).map(({ checkpointSeq: _c, ...l }) => l).toSorted((a, b) => Buffer.compare(Buffer.from(a.leaf), Buffer.from(b.leaf))),
    segmentsOf: async (t: string, s: string) => (this.leaves.get(t) ?? []).filter((l) => l.sessionId === s).toSorted((a, b) => a.checkpointSeq - b.checkpointSeq),
    watermarks: async (t: string, ids: readonly string[]) => {
      const out = new Map<string, number>();
      for (const id of ids) {
        const fromLeaves = Math.max(0, ...(this.leaves.get(t) ?? []).filter((l) => l.sessionId === id).map((l) => l.to));
        const fromAcks = Math.max(0, ...(this.acksOf.get(t) ?? []).filter((a) => a.kind === 'session' && a.sessionId === id).map((a) => a.watermark ?? 0));
        out.set(id, Math.max(fromLeaves, fromAcks));
      }
      return out;
    },
    insert: async (t: string, make: (createdAt: Date) => { checkpoint: Omit<StoredCheckpoint, 'createdAt'>; leaves: ArchiveLeaf[] } | Promise<{ checkpoint: Omit<StoredCheckpoint, 'createdAt'>; leaves: ArchiveLeaf[] }>) => {
      if (this.failInsert) throw new Error('synthetic insert failure');
      const { checkpoint, leaves } = await make(this.now);
      const list = this.cps(t);
      const prev = list.at(-1);
      // The database trigger's checks.
      if (checkpoint.seq !== (prev?.seq ?? 0) + 1) throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      if (checkpoint.prevHash !== (prev?.hash ?? GENESIS_HASH)) throw new Error('prev_hash does not link');
      if (prev !== undefined && checkpoint.cutoff <= prev.cutoff) throw new Error('cutoff must increase');
      if (checkpoint.hash !== hashByName(checkpoint.hashAlg)!.hex(checkpoint.body)) throw new Error('hash');
      if (this.suite.id === 'sm' && checkpoint.hashAlg !== 'sm3') throw new Error('audit_checkpoints: the sm suite accepts only v 3 (sm3) checkpoints');
      if (eventsRoot(leaves.map((l) => l.leaf), checkpoint.hashAlg) !== checkpoint.eventsRoot || leaves.length !== checkpoint.eventsLeaves) throw new Error('root');
      // The leaf guard of migration 0017: from = max(last leaf to, session acknowledgement watermark).
      const marks = await this.checkpointPort.watermarks(t, leaves.map((l) => l.sessionId));
      for (const l of leaves) if (l.from !== (marks.get(l.sessionId) ?? 0)) throw new Error('audit_checkpoint_leaves: from_seq must equal the session\'s covered sequence');
      const stored = { ...checkpoint, createdAt: this.now };
      list.push(stored);
      this.checkpoints.set(t, list);
      this.leaves.set(t, [...(this.leaves.get(t) ?? []), ...leaves.map((l) => ({ ...l, checkpointSeq: checkpoint.seq }))]);
      return stored;
    },
    bodies: async (t: string) => this.cps(t).map((c) => c.body),
    receipts: async (t: string) => this.receiptsOf.get(t) ?? [],
    addReceipt: async (t: string, r: Receipt) => void this.receiptsOf.set(t, [...(this.receiptsOf.get(t) ?? []), r]),
    acks: async (t: string) => this.acksOf.get(t) ?? [],
  };
  auditPort = {
    firstAt: async (t: string) => {
      const first = (this.audit.get(t) ?? [])[0];
      return first === undefined ? undefined : new Date(Number(BigInt(first.atMicros) / 1000n));
    },
    rowAt: async (t: string, seq: number) => (this.audit.get(t) ?? []).find((r) => r.seq === seq),
    algs: async (t: string, after: number, through: number) => [...new Set((this.audit.get(t) ?? []).filter((r) => r.seq > after && r.seq <= through).map((r) => r.alg))],
    rows: (t: string, after: number, through: number) => {
      const rows = (this.audit.get(t) ?? []).filter((r) => r.seq > after && r.seq <= through);
      return (async function* () {
        yield* rows;
      })();
    },
    headAtCutoff: async (t: string, cutoff: Date) => {
      const rows = (this.audit.get(t) ?? []).filter((r) => BigInt(r.atMicros) < BigInt(micros(cutoff)));
      const last = rows.at(-1);
      return { seq: last?.seq ?? 0, head: last?.hash ?? GENESIS_HASH, boundaryOk: true };
    },
  };
  eventsPort = {
    candidates: async (t: string, since: Date | undefined, cutoff: Date) =>
      [...(this.events.get(t) ?? new Map<string, EventRow[]>()).entries()].filter(([, rows]) => rows.some((r) => r.at < cutoff && (since === undefined || r.at >= since))).map(([id]) => id),
    rows: async (t: string, s: string, after: number, cutoff: Date) => ((this.events.get(t) ?? new Map()).get(s) ?? []).filter((r: EventRow) => Number(r.seq) > after && r.at < cutoff),
    stale: async (t: string, before: Date) => {
      const out: { sessionId: string; seq: number }[] = [];
      const marks = await this.checkpointPort.watermarks(t, [...(this.events.get(t) ?? new Map()).keys()]);
      for (const [id, rows] of this.events.get(t) ?? new Map<string, EventRow[]>()) {
        const r = rows.find((x) => Number(x.seq) > (marks.get(id) ?? 0) && x.at < before);
        if (r !== undefined) out.push({ sessionId: id, seq: Number(r.seq) });
      }
      return out;
    },
    all: async (t: string, s: string) => (this.events.get(t) ?? new Map()).get(s) ?? [],
    session: async (_t: string, s: string) => this.sessions.get(s),
  };
  retentionPort = {
    candidates: async (_t: string, limit: number) => [...this.sessions.entries()].filter(([, s]) => s.closedAt !== null).map(([id]) => id).slice(0, limit),
    purge: async (t: string, s: string) => {
      const outcome = this.purgeOutcome(s);
      if (outcome === 'purged') {
        this.purged.push(t + s);
        this.sessions.delete(s);
      }
      return { outcome };
    },
  };
}

interface Version {
  versionId: string;
  bytes: Buffer;
  etag: string;
  checksum: string;
  lockMode: string | undefined;
  retainUntil: Date | undefined;
  deleteMarker: boolean;
}

export class FakeS3 implements ArchiveStore {
  objects = new Map<string, Version[]>();
  probeResult: ProbeResult = { ok: true };
  puts: string[] = [];
  /** Hooks for failure injection. */
  headOverride: ((key: string, h: ObjectHead | undefined) => ObjectHead | undefined) | undefined;
  failPut: ((key: string) => boolean) | undefined;
  private n = 0;
  async probe(): Promise<ProbeResult> {
    return this.probeResult;
  }
  async head(key: string, versionId?: string): Promise<ObjectHead | undefined> {
    const vs = (this.objects.get(key) ?? []).filter((v) => !v.deleteMarker);
    const v = versionId === undefined ? vs.at(-1) : vs.find((x) => x.versionId === versionId);
    const h = v === undefined ? undefined : { versionId: v.versionId, etag: v.etag, checksum: v.checksum, lockMode: v.lockMode, retainUntil: v.retainUntil };
    return this.headOverride ? this.headOverride(key, h) : h;
  }
  async put(key: string, bytes: Buffer, opts: { retainUntil: Date; checksum: string }): Promise<{ versionId: string; etag: string } | 'exists'> {
    if (this.failPut?.(key)) throw new Error('S3 PUT HTTP 500');
    if ((this.objects.get(key) ?? []).some((v) => !v.deleteMarker)) return 'exists';
    if (createHash('sha256').update(bytes).digest('base64') !== opts.checksum) throw new Error('BadDigest');
    return this.write(key, bytes, opts.retainUntil);
  }
  /** Writes a version regardless (an owner overwriting through another path). */
  write(key: string, bytes: Buffer, retainUntil: Date | undefined = new Date(Date.now() + 200 * 86_400_000), lockMode: string | undefined = 'COMPLIANCE'): { versionId: string; etag: string } {
    const v: Version = { versionId: `v${++this.n}`, bytes, etag: `"${createHash('md5').update(bytes).digest('hex')}"`, checksum: createHash('sha256').update(bytes).digest('base64'), lockMode, retainUntil, deleteMarker: false };
    this.objects.set(key, [...(this.objects.get(key) ?? []), v]);
    this.puts.push(key);
    return { versionId: v.versionId, etag: v.etag };
  }
  async listVersions(prefix: string): Promise<ObjectVersion[]> {
    return [...this.objects.entries()].filter(([k]) => k.startsWith(prefix)).flatMap(([key, vs]) => vs.map((v) => ({ key, versionId: v.versionId, etag: v.etag, deleteMarker: v.deleteMarker })));
  }
  async get(key: string, versionId: string): Promise<Buffer> {
    const v = (this.objects.get(key) ?? []).find((x) => x.versionId === versionId);
    if (v === undefined) throw new Error('NoSuchVersion');
    return v.bytes;
  }
  async cleanupExpiredProbes(): Promise<number> {
    return 0;
  }
  tenantKeys(tenantId: string): string[] {
    return [...this.objects.keys()].filter((k) => k.startsWith(`audit/v1/${tenantId}/`)).toSorted();
  }
}

export function keyMaterial(alg: 'Ed25519' | 'SM2' = 'Ed25519', extraPub = ''): { keyring: CheckpointKeyring; signer: Ed25519CheckpointSigner | Sm2CheckpointSigner; pub: string } {
  if (alg === 'SM2') {
    const k = Sm2PrivateKey.generate();
    const pub = k.publicKey.pem();
    // An SM2 checkpoint key exists only under the sm suite (its keyring accepts Ed25519 history and SM2).
    const keyring = CheckpointKeyring.fromPemBundle(`${extraPub}${pub}`, [], undefined, verifiersFor(SM).checkpointSigAlgs);
    return { keyring, signer: Sm2CheckpointSigner.fromPem(k.pem(), keyring, []), pub };
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const keyring = CheckpointKeyring.fromPemBundle(`${extraPub}${pub}`);
  const signer = Ed25519CheckpointSigner.fromPem(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), keyring, []);
  return { keyring, signer, pub };
}

export function makeService(db: FakeDb, s3: FakeS3, opts: { config?: Partial<ArchiveConfig>; logs?: Record<string, unknown>[]; keys?: ReturnType<typeof keyMaterial>; suite?: CryptoSuite } = {}) {
  const keys = opts.keys ?? keyMaterial(db.suite.checkpoint.sigAlg);
  const logs = opts.logs ?? [];
  const service = new ArchiveService({
    tenants: db.tenantsPort,
    lock: db.lockPort,
    checkpoints: db.checkpointPort,
    audit: db.auditPort,
    events: db.eventsPort,
    deks: db.deksPort,
    retention: db.retentionPort,
    archive: s3,
    signer: keys.signer,
    keys: keys.keyring,
    publicKeysPem: new Map([[keys.signer.kid, keys.pub]]),
    config: { retentionDays: 186, maxLagDays: 3, ...opts.config },
    suite: opts.suite ?? db.suite,
    log: (e) => logs.push(e),
  });
  return { service, logs, keys };
}

export const alertsOf = (logs: Record<string, unknown>[]) => logs.filter((l) => l.level === 'alert').map((l) => l.event as string);
export { DAY };
