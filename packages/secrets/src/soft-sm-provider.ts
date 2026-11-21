// SoftSmProvider (spec 021 AC9, ADR-0026): the sm suite's keys as KV v2 entries in each service's own subtree of the
// `platform` mount — one path per version, the version state in the `state` entry's data, never metadata:
//   server/kek-sm/columns/<tenant>/{state, v<N>}          16-byte SM4 KEK   (server create + read; data plane read)
//   server/hmac-sm/instructions/<tenant>/{state, v<N>}    32-byte HMAC key  (server only)
//   data-plane/kek-sm/handles/<tenant>/{state, v<N>}      16-byte SM4 KEK   (data plane only)
//   server/model-token-sm2/{state, v<N>}, archiver/checkpoint-sm2/{state, v<N>}   SM2 private keys (operator-written)
// state = { current, minDecryptionVersion, active } (KEKs) or { current, publicKeysPem } (SM2). Keys are cached for an hour
// and the state re-read every 60 s; a version below minDecryptionVersion, a destroyed (data: null) or missing version is
// refused. Fail closed: no fallback to Transit or another algorithm. Residual risk R30: these keys can be carried off.
import { randomBytes } from 'node:crypto';
import { checkKekRef, hmacSm3, kekUnwrap, kekWrap, parseWrapped, ProviderError, Sm2PrivateKey, Sm2PublicKey, type CryptoProvider, type KekPurpose, type KekRef, type Sm2KeyRef } from '@guling/crypto';
import type { KvData, KvStore } from './kv-store.ts';

export type SoftSeries = KekPurpose | 'instructions';

export interface SoftSmProviderOptions {
  kv: KvStore;
  /** Series this principal creates on first use (server: columns + instructions; data plane: handles). */
  creates: readonly SoftSeries[];
  now?: () => number;
  stateTtlMs?: number;
  keyTtlMs?: number;
  log?: (e: Record<string, unknown>) => void;
}

interface SeriesState {
  current: number;
  min: number;
  at: number;
}

const VERSION = /^[1-9][0-9]{0,8}$/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function softPath(series: SoftSeries, tenantId: string): string {
  if (series === 'columns') return `server/kek-sm/columns/${tenantId}`;
  if (series === 'instructions') return `server/hmac-sm/instructions/${tenantId}`;
  return `data-plane/kek-sm/handles/${tenantId}`;
}
export const SM2_PATHS: Record<Sm2KeyRef, string> = { 'model-token': 'server/model-token-sm2', checkpoint: 'archiver/checkpoint-sm2' };
/** Key length per series: SM4 KEKs 16 bytes, the instruction HMAC key 32 bytes. */
export const SOFT_KEY_BYTES: Record<SoftSeries, number> = { columns: 16, handles: 16, instructions: 32 };

function parseState(d: KvData | null): { current: number; min: number } | undefined {
  if (d === null) return undefined;
  const { current, minDecryptionVersion } = d;
  if (current === undefined || minDecryptionVersion === undefined || !VERSION.test(current) || !VERSION.test(minDecryptionVersion) || Number(minDecryptionVersion) > Number(current)) {
    throw new ProviderError('integrity', 'soft provider: malformed state');
  }
  return { current: Number(current), min: Number(minDecryptionVersion) };
}

export class SoftSmProvider implements CryptoProvider {
  readonly name = 'soft';
  private readonly kv: KvStore;
  private readonly creates: ReadonlySet<SoftSeries>;
  private readonly now: () => number;
  private readonly stateTtl: number;
  private readonly keyTtl: number;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly states = new Map<string, SeriesState>();
  private readonly keys = new Map<string, { key: Buffer; at: number }>();
  private readonly sm2 = new Map<Sm2KeyRef, { version: number; key: Sm2PrivateKey; at: number }>();

  constructor(o: SoftSmProviderOptions) {
    this.kv = o.kv;
    this.creates = new Set(o.creates);
    this.now = o.now ?? Date.now;
    this.stateTtl = o.stateTtlMs ?? 60_000;
    this.keyTtl = o.keyTtlMs ?? 3_600_000;
    this.log = o.log ?? (() => undefined);
  }

  private async get(path: string): Promise<KvData | null> {
    try {
      return await this.kv.get(path);
    } catch {
      throw new ProviderError('unavailable', 'soft provider: key store unavailable');
    }
  }

  /** Version 1 and the state, create-only. A lost race (or a crash after v1) re-reads and proceeds with what exists. */
  private async create(series: SoftSeries, tenantId: string): Promise<void> {
    const base = softPath(series, tenantId);
    if ((await this.get(`${base}/state`)) !== null) return;
    if (!this.creates.has(series)) throw new ProviderError('unavailable', `soft provider: ${series} key missing`);
    const key = randomBytes(SOFT_KEY_BYTES[series]);
    try {
      let created = false;
      try {
        created = await this.kv.create(`${base}/v1`, { key: key.toString('base64') });
      } catch {
        throw new ProviderError('unavailable', 'soft provider: key store unavailable');
      }
      if (!created && (await this.get(`${base}/v1`)) === null) throw new ProviderError('unavailable', `soft provider: ${series} v1 not writable`);
      try {
        await this.kv.create(`${base}/state`, { current: '1', minDecryptionVersion: '1', active: '1' });
      } catch {
        throw new ProviderError('unavailable', 'soft provider: key store unavailable');
      }
      if ((await this.get(`${base}/state`)) === null) throw new ProviderError('unavailable', `soft provider: ${series} state not writable`);
      this.log({ level: 'info', event: 'crypto.soft-key-created', series, tenantId });
    } finally {
      key.fill(0);
    }
  }

  private async state(series: SoftSeries, tenantId: string, force = false): Promise<SeriesState> {
    const base = softPath(series, tenantId);
    const cached = this.states.get(base);
    if (cached && !force && this.now() - cached.at < this.stateTtl) return cached;
    let s = parseState(await this.get(`${base}/state`));
    if (s === undefined && this.creates.has(series)) {
      await this.create(series, tenantId);
      s = parseState(await this.get(`${base}/state`));
    }
    if (s === undefined) throw new ProviderError('unavailable', `soft provider: ${series} key missing`);
    const st = { ...s, at: this.now() };
    this.states.set(base, st);
    // Versions now below the minimum leave the cache at once.
    for (const k of this.keys.keys()) {
      const m = k.startsWith(`${base}/v`) ? Number(k.slice(base.length + 2)) : Number.NaN;
      if (m < st.min) this.drop(k);
    }
    return st;
  }

  private drop(k: string): void {
    this.keys.get(k)?.key.fill(0);
    this.keys.delete(k);
  }

  private async key(series: SoftSeries, tenantId: string, version: number): Promise<Buffer> {
    const st = await this.state(series, tenantId);
    if (version < st.min || version > st.current) {
      // A version newer than the cached state: re-read once (rotation by the operator).
      const fresh = version > st.current ? await this.state(series, tenantId, true) : st;
      if (version < fresh.min || version > fresh.current) throw new ProviderError('unavailable', `soft provider: ${series} version not usable`);
    }
    const path = `${softPath(series, tenantId)}/v${version}`;
    const hit = this.keys.get(path);
    if (hit && this.now() - hit.at < this.keyTtl) return hit.key;
    const d = await this.get(path);
    const b64 = d?.key;
    if (b64 === undefined || !B64.test(b64)) throw new ProviderError('unavailable', `soft provider: ${series} version destroyed or missing`);
    const key = Buffer.from(b64, 'base64');
    if (key.length !== SOFT_KEY_BYTES[series] || key.toString('base64') !== b64) {
      key.fill(0);
      throw new ProviderError('integrity', `soft provider: ${series} key malformed`);
    }
    if (hit) this.drop(path);
    this.keys.set(path, { key, at: this.now() });
    return key;
  }

  async createTenantKeys(tenantId: string, purpose: KekPurpose): Promise<void> {
    checkKekRef({ tenantId, purpose });
    await this.create(purpose, tenantId);
    if (purpose === 'columns' && this.creates.has('instructions')) await this.create('instructions', tenantId);
  }

  async wrap(kek: KekRef, aad: Uint8Array, dek: Uint8Array): Promise<{ kekVersion: number; wrapped: string }> {
    checkKekRef(kek);
    const st = await this.state(kek.purpose, kek.tenantId);
    return { kekVersion: st.current, wrapped: kekWrap(await this.key(kek.purpose, kek.tenantId, st.current), 'smkek:', st.current, aad, dek) };
  }

  async unwrap(kek: KekRef, aad: Uint8Array, wrapped: string): Promise<Buffer> {
    checkKekRef(kek);
    const { version, blob } = parseWrapped('smkek:', wrapped);
    return kekUnwrap(await this.key(kek.purpose, kek.tenantId, version), aad, blob);
  }

  async minKekVersion(kek: KekRef): Promise<number> {
    checkKekRef(kek);
    return (await this.state(kek.purpose, kek.tenantId)).min;
  }

  async instructionHmac(tenantId: string, data: Uint8Array): Promise<{ keyVersion: number; mac: Buffer }> {
    checkKekRef({ tenantId, purpose: 'columns' });
    const st = await this.state('instructions', tenantId);
    return { keyVersion: st.current, mac: hmacSm3(await this.key('instructions', tenantId, st.current), data) };
  }

  private async sm2Current(ref: Sm2KeyRef): Promise<{ version: number; key: Sm2PrivateKey }> {
    const hit = this.sm2.get(ref);
    if (hit && this.now() - hit.at < this.stateTtl) return hit;
    const st = await this.get(`${SM2_PATHS[ref]}/state`);
    const v = st?.current;
    if (v === undefined || !VERSION.test(v)) throw new ProviderError('unavailable', `soft provider: ${ref} state missing`);
    if (hit && hit.version === Number(v)) {
      hit.at = this.now();
      return hit;
    }
    const pem = (await this.get(`${SM2_PATHS[ref]}/v${v}`))?.privateKeyPem;
    if (pem === undefined) throw new ProviderError('unavailable', `soft provider: ${ref} version destroyed or missing`);
    let key: Sm2PrivateKey;
    try {
      key = Sm2PrivateKey.fromPem(pem);
    } catch {
      throw new ProviderError('integrity', `soft provider: ${ref} key malformed`);
    }
    const published = (await this.sm2PublicKeys(ref)).get(Number(v));
    if (published === undefined || !published.point.equals(key.publicKey.point)) throw new ProviderError('integrity', `soft provider: ${ref} key does not match its published public key`);
    const entry = { version: Number(v), key, at: this.now() };
    this.sm2.set(ref, entry);
    return entry;
  }

  async sm2Sign(keyRef: Sm2KeyRef, id: Uint8Array, message: Uint8Array): Promise<{ version: number; signature: Buffer }> {
    const { version, key } = await this.sm2Current(keyRef);
    return { version, signature: key.sign(id, message) };
  }

  /** Every published version (state `publicKeysPem` blocks, `versions` names them in the same order). */
  async sm2PublicKeys(keyRef: Sm2KeyRef): Promise<Map<number, Sm2PublicKey>> {
    const st = await this.get(`${SM2_PATHS[keyRef]}/state`);
    return parseVersionedPems(st?.publicKeysPem ?? '', st?.versions ?? '');
  }

  /** Tenant disabled (or erased): drop its cached keys and states. */
  evictTenant(tenantId: string): void {
    for (const k of this.keys.keys()) if (k.includes(`/${tenantId}/`)) this.drop(k);
    for (const k of this.states.keys()) if (k.endsWith(`/${tenantId}`)) this.states.delete(k);
  }
}

/**
 * The public key list of an SM2 state entry: `publicKeysPem` (PEM blocks only — the same text the checkpoint keyring
 * reads) and `versions` (comma-separated, one per block, same order). Every version stays until retirement completes
 * (model tokens) or forever (checkpoints). Anything malformed rejects the whole list.
 */
export function parseVersionedPems(pems: string, versions: string): Map<number, Sm2PublicKey> {
  const blocks = [...pems.matchAll(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g)].map((m) => m[0]);
  const vs = versions.split(',').map((v) => v.trim());
  if (blocks.length === 0) throw new ProviderError('unavailable', 'soft provider: no public keys');
  if (vs.length !== blocks.length || vs.some((v) => !VERSION.test(v)) || new Set(vs).size !== vs.length) throw new ProviderError('integrity', 'soft provider: public key versions malformed');
  const out = new Map<number, Sm2PublicKey>();
  blocks.forEach((b, i) => {
    try {
      out.set(Number(vs[i]), Sm2PublicKey.fromPem(b));
    } catch {
      throw new ProviderError('integrity', 'soft provider: malformed public key');
    }
  });
  return out;
}

/** The two state fields for a version → key map (version order). */
export function versionedPems(keys: Map<number, Sm2PublicKey>): { publicKeysPem: string; versions: string } {
  const sorted = [...keys].toSorted(([a], [b]) => a - b);
  return { publicKeysPem: sorted.map(([, k]) => k.pem()).join(''), versions: sorted.map(([v]) => String(v)).join(',') };
}
