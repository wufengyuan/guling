// In-memory DekStore / DekWrapper for the envelope tests (spec 020). The store mirrors migration 0019's rules: versions
// contiguous, insert only max + 1 (ON CONFLICT DO NOTHING), a new version retires the older ones, reserve only on the
// current unexpired version within 2^30. The wrapper wraps with a local AES key in the Transit `vault:v<N>:` format.
import { createCipheriv, createDecipheriv, createSecretKey, randomBytes, type KeyObject } from 'node:crypto';
import { cryptoUnavailable, type DekAlg, type DekPurpose, type DekRow, type DekState, type DekStore, type DekWrapper } from '../src/index.ts';

export class MemoryDekStore implements DekStore {
  rows = new Map<string, DekRow[]>();
  status = new Map<string, string>();
  now: () => Date = () => new Date();
  inserts = 0;
  reserves = 0;
  failState = false;
  /** Called before every insert (to simulate a concurrent writer). */
  beforeInsert: ((tenantId: string, purpose: DekPurpose) => void) | undefined;

  private list(tenantId: string, purpose: DekPurpose): DekRow[] {
    const k = `${tenantId}:${purpose}`;
    let l = this.rows.get(k);
    if (!l) this.rows.set(k, (l = []));
    return l;
  }
  async state(tenantId: string, purpose: DekPurpose): Promise<DekState> {
    if (this.failState) throw new Error('db down');
    return { tenantStatus: this.status.get(tenantId) ?? 'active', rows: this.list(tenantId, purpose).map((r) => ({ ...r })) };
  }
  async insert(tenantId: string, row: { purpose: DekPurpose; version: number; alg: DekAlg; wrapped: string; kekVersion: number; kcv: Buffer }): Promise<boolean> {
    this.beforeInsert?.(tenantId, row.purpose);
    this.inserts++;
    const l = this.list(tenantId, row.purpose);
    const max = l.reduce((m, r) => Math.max(m, r.version), 0);
    if (row.version <= max) return false;
    if (row.version !== max + 1) throw new Error('version must be max + 1');
    const now = this.now();
    for (const r of l) if (r.retiredAt === null) r.retiredAt = now;
    l.push({ ...row, verifiedKekVersion: row.kekVersion, reserved: 0n, createdAt: now, notAfter: new Date(now.getTime() + 90 * 86_400_000), retiredAt: null });
    return true;
  }
  async reserve(tenantId: string, purpose: DekPurpose, version: number, count: number): Promise<bigint | null> {
    this.reserves++;
    const r = this.list(tenantId, purpose).find((x) => x.version === version);
    if (!r || r.retiredAt !== null || this.now() >= r.notAfter || r.reserved + BigInt(count) > 1_073_741_824n) return null;
    r.reserved += BigInt(count);
    return r.reserved;
  }
  async markVerified(tenantId: string, purpose: DekPurpose, version: number, kekVersion: number): Promise<boolean> {
    const r = this.list(tenantId, purpose).find((x) => x.version === version && x.kekVersion === kekVersion);
    if (!r || r.verifiedKekVersion === r.kekVersion) return false;
    r.verifiedKekVersion = r.kekVersion;
    return true;
  }
  rowsOf(tenantId: string, purpose: DekPurpose = 'columns'): DekRow[] {
    return this.list(tenantId, purpose);
  }
  /** What the switch procedure does (ops_dek_retire_current, spec 021). */
  retireAll(tenantId: string, purpose: DekPurpose = 'columns'): void {
    for (const r of this.list(tenantId, purpose)) if (r.retiredAt === null) r.retiredAt = this.now();
  }
}

export class MemoryDekWrapper implements DekWrapper {
  readonly purpose: DekPurpose;
  kek = new Map<number, Buffer>([[1, randomBytes(32)]]);
  latest = 1;
  min = 1;
  generates = 0;
  unwraps = 0;
  fail: 'none' | 'refuse' = 'none';
  /** Tamper hooks for the L10 checks. */
  plaintextLength = 32;
  versionSkew = 0;
  /** `vault:` (Transit, alg 1) or `smkek:` (spec 021 software provider, alg 2). */
  prefix = 'vault:';
  constructor(purpose: DekPurpose = 'columns') {
    this.purpose = purpose;
  }
  rotate(): void {
    this.latest++;
    this.kek.set(this.latest, randomBytes(32));
  }
  private wrap(v: number, pt: Buffer): string {
    const n = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.kek.get(v)!, n);
    return `${this.prefix}v${v}:${Buffer.concat([n, c.update(pt), c.final(), c.getAuthTag()]).toString('base64')}`;
  }
  rewrap(wrapped: string): string {
    return this.wrap(this.latest, this.raw(wrapped));
  }
  private raw(wrapped: string): Buffer {
    const m = /^(?:vault|smkek):v(\d+):(.+)$/.exec(wrapped)!;
    const b = Buffer.from(m[2]!, 'base64');
    const d = createDecipheriv('aes-256-gcm', this.kek.get(Number(m[1]))!, b.subarray(0, 12));
    d.setAuthTag(b.subarray(b.length - 16));
    return Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]);
  }
  async generate(_tenantId: string): Promise<{ plaintext: Buffer; wrapped: string; kekVersion: number }> {
    if (this.fail === 'refuse') throw cryptoUnavailable(new Error('403'));
    this.generates++;
    const pt = randomBytes(this.plaintextLength);
    return { plaintext: pt, wrapped: this.wrap(this.latest, pt), kekVersion: this.latest + this.versionSkew };
  }
  async unwrap(_tenantId: string, wrapped: string): Promise<KeyObject> {
    if (this.fail === 'refuse') throw cryptoUnavailable(new Error('403'));
    this.unwraps++;
    const m = /^(?:vault|smkek):v(\d+):/.exec(wrapped);
    if (!m || Number(m[1]) < this.min) throw cryptoUnavailable(new Error('400 too old'));
    return createSecretKey(this.raw(wrapped));
  }
  async minDecryptionVersion(): Promise<number> {
    if (this.fail === 'refuse') throw cryptoUnavailable(new Error('403'));
    return this.min;
  }
}

export class StepClock {
  t: number;
  constructor(iso = '2026-12-01T00:00:00Z') {
    this.t = Date.parse(iso);
  }
  now(): Date {
    return new Date(this.t);
  }
  advance(ms: number): void {
    this.t += ms;
  }
}
