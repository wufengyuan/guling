// TenantKeyring (spec 020 "DEK 系列与密钥环", ADR-0025; REQ-OPS-004, NFR-SEC-003): one instance per process per DEK
// series. `prepare` (async, before the business transaction) secures a usable current version and a quota lease;
// `seal` (sync, no I/O) encrypts inside the transaction; `open` decrypts by the header's version. Fails closed: no
// usable version, a refusing KEK or any integrity failure throws — plaintext is never a fallback.
import { createSecretKey, timingSafeEqual, type KeyObject } from 'node:crypto';
import { ColumnCipherError, deriveKey, HANDLES_INFO, INTL, keyCheckValue, openColumn, parseColumnHeader, sealColumn, sessionColumnInfo, TENANT_COLUMN_INFO, type CryptoSuite } from '@guling/crypto';
import { systemClock, type Clock } from '../clock.ts';
import { DomainError } from '../errors.ts';
import type { EncryptedColumn } from './columns.ts';
import { cryptoIntegrity, cryptoUnavailable, type DekAlg, type DekPurpose, type DekRow, type DekStore, type DekWrapper } from './ports.ts';

export const RESERVE_LIMIT = 1_073_741_824; // 2^30 encryptions per version (random 96-bit nonces)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Wrapping prefix per DEK alg (0032 constraint): alg 1 Transit `vault:v<N>:`; alg 2 `smkek:v<N>:` or `hsm:<adapter>:v<N>:`. */
const WRAPPED: Record<DekAlg, RegExp> = { 1: /^vault:v([1-9][0-9]{0,8}):/, 2: /^(?:smkek:|hsm:[a-z0-9-]{1,32}:)v([1-9][0-9]{0,8}):/ };

/** The lease ran out (or the version passed not_after) inside a transaction: roll back, prepare again outside, retry. */
export class QuotaExceeded extends Error {
  constructor() {
    super('envelope lease exhausted');
    this.name = 'QuotaExceeded';
  }
}

/** A quota of `remaining` encryptions with one DEK version. The key is private (never serialised or logged). */
export class Lease {
  readonly tenantId: string;
  readonly purpose: DekPurpose;
  readonly version: number;
  readonly alg: DekAlg;
  readonly notAfter: Date;
  remaining: number;
  readonly #dek: KeyObject;
  readonly #cacheKey: string;
  constructor(tenantId: string, row: DekRow, dek: KeyObject, cacheKey: string, n: number) {
    this.tenantId = tenantId;
    this.purpose = row.purpose;
    this.version = row.version;
    this.alg = row.alg;
    this.notAfter = row.notAfter;
    this.remaining = n;
    this.#dek = dek;
    this.#cacheKey = cacheKey;
  }
  /** @internal */
  static key(l: Lease): { dek: KeyObject; cacheKey: string } {
    return { dek: l.#dek, cacheKey: l.#cacheKey };
  }
  toJSON(): Record<string, unknown> {
    return { tenantId: this.tenantId, purpose: this.purpose, version: this.version, remaining: this.remaining };
  }
}

export interface KeyringOptions {
  purpose: DekPurpose;
  store: DekStore;
  wrapper: DekWrapper;
  /** server: columns; data-plane: handles. Everyone else only uses versions created elsewhere. */
  canCreate: boolean;
  /** The deployment suite (spec 021): new DEKs get its column alg; the DEK cache key uses its hash. Default intl. */
  suite?: CryptoSuite;
  /** False only for the backfill identity (it must also process disabled tenants). */
  checkTenantStatus: boolean;
  clock?: Clock;
  log?: (e: Record<string, unknown>) => void;
  refreshMs?: number;
  dekTtlMs?: number;
  maxDeks?: number;
  maxDerived?: number;
  blockSize?: number;
}

interface TenantState {
  status: string | undefined;
  rows: Map<number, DekRow>;
  maxVersion: number;
  refreshedAt: number;
  minKek: number | undefined;
  minKekAt: number;
  block: { version: number; remaining: number } | undefined;
}

class Lru<V> {
  private readonly map = new Map<string, V>();
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  get(k: string): V | undefined {
    const v = this.map.get(k);
    if (v !== undefined) {
      this.map.delete(k);
      this.map.set(k, v);
    }
    return v;
  }
  set(k: string, v: V): void {
    this.map.delete(k);
    this.map.set(k, v);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
  }
  deleteWhere(pred: (k: string) => boolean): void {
    for (const k of this.map.keys()) if (pred(k)) this.map.delete(k);
  }
  get size(): number {
    return this.map.size;
  }
}

export class TenantKeyring {
  readonly purpose: DekPurpose;
  readonly canCreate: boolean;
  private readonly store: DekStore;
  private readonly wrapper: DekWrapper;
  private readonly suite: CryptoSuite;
  private readonly checkStatus: boolean;
  private readonly clock: Clock;
  readonly log: (e: Record<string, unknown>) => void;
  private readonly refreshMs: number;
  private readonly dekTtlMs: number;
  private readonly blockSize: number;
  private readonly tenants = new Map<string, TenantState>();
  private readonly deks: Lru<{ key: KeyObject; at: number }>;
  private readonly derived: Lru<KeyObject>;
  private readonly loading = new Map<string, Promise<TenantState>>();
  private readonly lastUnavailableLog = new Map<string, number>();

  constructor(o: KeyringOptions) {
    if (o.wrapper.purpose !== o.purpose) throw new Error('keyring: wrapper series differs');
    this.purpose = o.purpose;
    this.store = o.store;
    this.wrapper = o.wrapper;
    this.suite = o.suite ?? INTL;
    this.canCreate = o.canCreate;
    this.checkStatus = o.checkTenantStatus;
    this.clock = o.clock ?? systemClock;
    this.log = o.log ?? (() => undefined);
    this.refreshMs = o.refreshMs ?? 60_000;
    this.dekTtlMs = o.dekTtlMs ?? 3_600_000;
    this.blockSize = o.blockSize ?? 4096;
    this.deks = new Lru(o.maxDeks ?? 10_000);
    this.derived = new Lru(o.maxDerived ?? 50_000);
  }

  private now(): number {
    return this.clock.now().getTime();
  }

  private checkTenant(tenantId: string): void {
    if (!UUID.test(tenantId)) throw new DomainError('invalid', '租户标识无效');
  }

  private unavailable(tenantId: string, event: string, cause?: unknown): DomainError {
    const last = this.lastUnavailableLog.get(`${tenantId}:${event}`) ?? 0;
    if (this.now() - last > 60_000) {
      this.lastUnavailableLog.set(`${tenantId}:${event}`, this.now());
      this.log({ level: 'alert', event, tenantId, purpose: this.purpose });
    }
    return cryptoUnavailable(cause);
  }

  private integrity(tenantId: string, where: { table?: string; column?: string; rowKey?: string; namespace?: string }, reason: string, cause?: unknown): DomainError {
    this.log({ level: 'alert', event: this.purpose === 'handles' && where.table === 'entity_handles' && reason === 'handle-mismatch' ? 'handle.integrity-failed' : 'crypto.integrity-failed', tenantId, purpose: this.purpose, ...where, reason });
    return cryptoIntegrity(cause);
  }

  /** Drops every cached key and state of the tenant (tenant disabled; 5.3 erasure). */
  evictTenant(tenantId: string): void {
    this.tenants.delete(tenantId);
    this.deks.deleteWhere((k) => k.startsWith(`${tenantId}|`));
    this.derived.deleteWhere((k) => k.startsWith(`${tenantId}|`));
  }

  /**
   * The series state, refreshed when older than 60 s (or `force`). A tenant that is not active is evicted and refused
   * unless `allowInactive` (maintenance: the backfill needs disabled tenants' current versions too).
   */
  async state(tenantId: string, force = false, allowInactive = false): Promise<TenantState> {
    this.checkTenant(tenantId);
    const cached = this.tenants.get(tenantId);
    const st = cached && !force && this.now() - cached.refreshedAt < this.refreshMs ? cached : await this.load(tenantId);
    if (this.checkStatus && !allowInactive && st.status !== 'active') {
      this.evictTenant(tenantId);
      throw new DomainError('forbidden', '租户已停用');
    }
    return st;
  }

  private async load(tenantId: string): Promise<TenantState> {
    const inflight = this.loading.get(tenantId);
    if (inflight) return inflight;
    const p = (async () => {
      let s;
      try {
        s = await this.store.state(tenantId, this.purpose);
      } catch (error) {
        throw this.unavailable(tenantId, 'crypto.unavailable', error);
      }
      const prev = this.tenants.get(tenantId);
      const rows = new Map(s.rows.map((r) => [r.version, r]));
      const maxVersion = s.rows.reduce((m, r) => Math.max(m, r.version), 0);
      const next: TenantState = { status: s.tenantStatus, rows, maxVersion, refreshedAt: this.now(), minKek: prev?.minKek, minKekAt: prev?.minKekAt ?? 0, block: prev?.block };
      // A newer current version invalidates the remaining quota of the old one.
      const cur = current(next);
      if (next.block && (cur === undefined || next.block.version !== cur.version)) next.block = undefined;
      this.tenants.set(tenantId, next);
      return next;
    })();
    this.loading.set(tenantId, p);
    try {
      return await p;
    } finally {
      this.loading.delete(tenantId);
    }
  }

  private async minKek(tenantId: string, st: TenantState): Promise<number> {
    if (st.minKek !== undefined && this.now() - st.minKekAt < this.refreshMs) return st.minKek;
    try {
      st.minKek = await this.wrapper.minDecryptionVersion(tenantId);
      st.minKekAt = this.now();
      return st.minKek;
    } catch (error) {
      throw this.unavailable(tenantId, 'crypto.unavailable', error);
    }
  }

  /** The current version if it may encrypt n more times: unretired, before not_after, KEK version ≥ the KEK minimum. */
  private usable(st: TenantState, min: number, n: number): DekRow | undefined {
    const cur = current(st);
    if (cur === undefined) return undefined;
    if (this.now() >= cur.notAfter.getTime() || cur.kekVersion < min || cur.reserved + BigInt(n) > BigInt(RESERVE_LIMIT)) return undefined;
    return cur;
  }

  private cacheKey(tenantId: string, row: DekRow): string {
    return `${tenantId}|${row.purpose}|${row.version}|${this.suite.hash.hex(row.wrapped)}`;
  }

  /** Unwraps (cached 1 h by tenant / series / version / hash(wrapped)) and checks the KCV (by the row's alg). */
  private async unwrap(tenantId: string, row: DekRow): Promise<{ key: KeyObject; cacheKey: string }> {
    const cacheKey = this.cacheKey(tenantId, row);
    const hit = this.deks.get(cacheKey);
    if (hit && this.now() - hit.at < this.dekTtlMs) return { key: hit.key, cacheKey };
    let key: KeyObject;
    try {
      key = await this.wrapper.unwrap(tenantId, row.wrapped);
    } catch (error) {
      if (error instanceof DomainError && error.publicCode === 'crypto-integrity') throw this.integrity(tenantId, {}, 'unwrap', error);
      throw this.unavailable(tenantId, 'crypto.unavailable', error);
    }
    const kcv = keyCheckValue(key, row.alg);
    if (kcv.length !== row.kcv.length || !timingSafeEqual(kcv, row.kcv)) throw this.integrity(tenantId, { table: 'tenant_data_keys', rowKey: `${row.purpose}:${row.version}` }, 'kcv');
    this.derived.deleteWhere((k) => k.startsWith(`${tenantId}|${row.purpose}|${row.version}|`) && !k.startsWith(cacheKey));
    this.deks.set(cacheKey, { key, at: this.now() });
    return { key, cacheKey };
  }

  /**
   * Creates the next version (observed maximum + 1, L1): generate → checks (32 bytes; the KEK version equals the
   * wrapping prefix, L10) → KCV → dek_insert (audits itself, N1). Whoever lost a race drops its own plaintext.
   */
  async createNext(tenantId: string, observedMax: number): Promise<boolean> {
    if (!this.canCreate) return false;
    let g;
    try {
      g = await this.wrapper.generate(tenantId);
    } catch (error) {
      throw this.unavailable(tenantId, 'crypto.dek-create-failed', error);
    }
    try {
      const alg = this.suite.columnAlg;
      const m = WRAPPED[alg].exec(g.wrapped);
      if (g.plaintext.length !== 32 || m === null || Number(m[1]) !== g.kekVersion) throw this.integrity(tenantId, {}, 'datakey-malformed');
      const kcv = keyCheckValue(createSecretKey(g.plaintext), alg);
      try {
        return await this.store.insert(tenantId, { purpose: this.purpose, version: observedMax + 1, alg, wrapped: g.wrapped, kekVersion: g.kekVersion, kcv });
      } catch (error) {
        throw this.unavailable(tenantId, 'crypto.dek-create-failed', error);
      }
    } finally {
      g.plaintext.fill(0);
    }
  }

  /**
   * Secures `n` encryptions with the current version, before the business transaction (M5). No usable version: a
   * creating process creates one (once), others refuse. `reserve` returning null refreshes and retries once (L1).
   */
  async prepare(tenantId: string, n: number): Promise<Lease> {
    if (!Number.isInteger(n) || n < 1 || n > 1_048_576) throw new DomainError('invalid', '加密次数无效');
    let st = await this.state(tenantId);
    let created = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const min = await this.minKek(tenantId, st);
      let cur = this.usable(st, min, n);
      if (cur === undefined && this.canCreate && !created) {
        created = true;
        await this.createNext(tenantId, st.maxVersion);
        st = await this.state(tenantId, true);
        cur = this.usable(st, min, n);
      }
      if (cur === undefined) {
        if (attempt === 0) {
          st = await this.state(tenantId, true);
          continue;
        }
        throw this.unavailable(tenantId, 'crypto.dek-unavailable');
      }
      const { key, cacheKey } = await this.unwrap(tenantId, cur);
      if (st.block && st.block.version === cur.version && st.block.remaining >= n) {
        st.block.remaining -= n;
        return new Lease(tenantId, cur, key, cacheKey, n);
      }
      const size = Math.max(this.blockSize, n);
      let total: bigint | null;
      try {
        total = await this.store.reserve(tenantId, this.purpose, cur.version, size);
      } catch (error) {
        throw this.unavailable(tenantId, 'crypto.unavailable', error);
      }
      if (total !== null) {
        cur.reserved = total;
        st.block = { version: cur.version, remaining: size - n };
        return new Lease(tenantId, cur, key, cacheKey, n);
      }
      // Retired elsewhere, expired or over budget: refresh, never create on this path unless nothing is usable.
      st = await this.state(tenantId, true);
    }
    throw this.unavailable(tenantId, 'crypto.dek-unavailable');
  }

  private derive(cacheKey: string, dek: KeyObject, info: string, alg: DekAlg): KeyObject {
    const k = `${cacheKey}|${info}`;
    let d = this.derived.get(k);
    if (d === undefined) {
      d = deriveKey(dek, info, alg);
      this.derived.set(k, d);
    }
    return d;
  }

  private info(col: EncryptedColumn, sessionId: string | null): string {
    if (col.purpose !== this.purpose) throw new Error(`keyring: ${col.table}.${col.column} belongs to the ${col.purpose} series`);
    if (col.scope === 'tenant') return TENANT_COLUMN_INFO;
    if (col.scope === 'handles') return HANDLES_INFO;
    if (sessionId === null) throw new Error(`keyring: ${col.table}.${col.column} needs its session`);
    return sessionColumnInfo(sessionId.toLowerCase());
  }

  /** Encrypts one value with the lease (sync, no I/O). Throws QuotaExceeded when the lease is used up or expired. */
  seal(lease: Lease, col: EncryptedColumn, rowKey: string, sessionId: string | null, plaintext: Uint8Array): Buffer {
    if (lease.purpose !== this.purpose) throw new Error('keyring: lease of another series');
    if (lease.remaining < 1 || this.now() >= lease.notAfter.getTime()) throw new QuotaExceeded();
    if (plaintext.length > col.maxPlaintext) throw new DomainError('too-large', '内容过长，无法保存');
    const { dek, cacheKey } = Lease.key(lease);
    const key = this.derive(cacheKey, dek, this.info(col, sessionId), lease.alg);
    lease.remaining -= 1;
    return sealColumn(key, { alg: lease.alg, dekVersion: lease.version, tenantId: lease.tenantId, table: col.table, column: col.column, rowKey }, plaintext);
  }

  /** Decrypts by the header's DEK version: length, ver, alg (= the DEK row's), KCV, GCM. Any failure: crypto-integrity. */
  async open(tenantId: string, col: EncryptedColumn, rowKey: string, sessionId: string | null, bytes: Uint8Array): Promise<Buffer> {
    // A handle row key (`<handle>:<namespace>`) is itself a pseudonymous identifier: logs carry its namespace only.
    const where: { table: string; column: string; rowKey?: string; namespace?: string } =
      col.rowKey === 'handle' ? { table: col.table, column: col.column, namespace: rowKey.slice(rowKey.indexOf(':') + 1) } : { table: col.table, column: col.column, rowKey };
    let header;
    try {
      header = parseColumnHeader(bytes);
    } catch (error) {
      throw this.integrity(tenantId, where, (error as ColumnCipherError).code ?? 'malformed', error);
    }
    let st = await this.state(tenantId);
    let row = st.rows.get(header.dekVersion);
    if (row === undefined) {
      st = await this.state(tenantId, true);
      row = st.rows.get(header.dekVersion);
    }
    if (row === undefined) throw this.integrity(tenantId, where, 'dek-missing');
    if (header.alg !== row.alg) throw this.integrity(tenantId, where, 'alg');
    const { key: dek, cacheKey } = await this.unwrap(tenantId, row);
    const key = this.derive(cacheKey, dek, this.info(col, sessionId), row.alg);
    try {
      return openColumn(key, { alg: row.alg, dekVersion: row.version, tenantId, table: col.table, column: col.column, rowKey }, bytes);
    } catch (error) {
      throw this.integrity(tenantId, where, error instanceof ColumnCipherError ? error.code : 'auth-failed', error);
    }
  }

  /** prepare → fn (which runs the transaction and calls seal) → on QuotaExceeded: prepare 2n outside it and run once more. */
  async run<T>(tenantId: string, n: number, fn: (lease: Lease) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.prepare(tenantId, n));
    } catch (error) {
      if (!(error instanceof QuotaExceeded)) throw error;
      return fn(await this.prepare(tenantId, Math.min(n * 2, 1_048_576)));
    }
  }

  /**
   * Maintenance (spec 020 "维护任务"): create ahead (no version, ≥ 80 % reserved, ≥ 80 days old, KEK below the minimum),
   * verify re-wrapped rows (verified_kek_version < kek_version) by unwrapping and checking the KCV (M10), and report
   * churn (> 3 versions in 24 h, L1). Returns what it did.
   */
  /**
   * Tenant creation (spec 020 AC3): makes sure the series has a current version, creating version 1 when there is none.
   * Idempotent; returns the current version and whether this call created it.
   */
  async ensureCurrent(tenantId: string): Promise<{ version: number; created: boolean }> {
    let st = await this.state(tenantId, true);
    let created = false;
    if (current(st) === undefined) {
      created = await this.createNext(tenantId, st.maxVersion);
      st = await this.state(tenantId, true);
    }
    const cur = current(st);
    if (cur === undefined) throw this.unavailable(tenantId, 'crypto.dek-unavailable');
    return { version: cur.version, created };
  }

  async maintain(tenantId: string): Promise<{ created: boolean; verified: number[]; churn: boolean }> {
    const out = { created: false, verified: [] as number[], churn: false };
    let st = await this.state(tenantId, true, true);
    if (this.canCreate) {
      const min = await this.minKek(tenantId, st);
      const cur = current(st);
      const due =
        cur === undefined ||
        cur.reserved >= 858_993_459n ||
        this.now() - cur.createdAt.getTime() >= 80 * 86_400_000 ||
        this.now() >= cur.notAfter.getTime() ||
        cur.kekVersion < min;
      if (due) {
        out.created = await this.createNext(tenantId, st.maxVersion);
        st = await this.state(tenantId, true, true);
      }
      for (const r of st.rows.values()) {
        if (r.verifiedKekVersion !== null && r.verifiedKekVersion >= r.kekVersion) continue;
        try {
          await this.unwrap(tenantId, r);
          if (await this.store.markVerified(tenantId, this.purpose, r.version, r.kekVersion)) out.verified.push(r.version);
        } catch (error) {
          this.log({ level: 'alert', event: 'crypto.integrity-failed', tenantId, purpose: this.purpose, rowKey: `${r.purpose}:${r.version}`, reason: 'verify', code: (error as DomainError).publicCode });
        }
      }
    }
    const recent = [...st.rows.values()].filter((r) => this.now() - r.createdAt.getTime() < 86_400_000).length;
    if (recent > 3) {
      out.churn = true;
      this.log({ level: 'alert', event: 'crypto.dek-churn', tenantId, purpose: this.purpose, versions24h: recent });
    }
    return out;
  }
}

function current(st: TenantState): DekRow | undefined {
  let best: DekRow | undefined;
  for (const r of st.rows.values()) if (r.retiredAt === null && (best === undefined || r.version > best.version)) best = r;
  return best;
}
