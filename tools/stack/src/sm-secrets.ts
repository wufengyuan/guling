// Spec 021 operations on the software SM provider's KV entries (AC9, AC11, AC12; operations manual): `secrets:init-sm`,
// `secrets:rotate tenant-kek-sm | instruction-hmac-sm`, `secrets:retire tenant-kek-sm` (destroy), `secrets:retire
// model-token-sm2`. Run with a guling-ops token (local: issued with the root token). Never prints a key: paths,
// versions and counts only. Every version path is written once (`cas = 0`); a version path that already exists when a
// rotation wants to write it is treated as tampering (abort, alert, state unchanged).
import { Sm2PrivateKey, Sm2PublicKey } from '@guling/crypto';
import { randomBytes } from 'node:crypto';
import { BaoError, type Bao } from './openbao.ts';

export type KvData = Record<string, string>;
export type SoftSeries = 'columns' | 'handles' | 'instructions';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The operator's view of the `platform` KV v2 mount. */
export interface OpsKv {
  /** null: missing or destroyed. */
  get(path: string): KvData | null;
  /** Create-only (cas = 0); false when the path exists (destroyed versions included: their metadata remains). */
  create(path: string, data: KvData): boolean;
  /** A new version of a mutable entry (state, public key sets). */
  put(path: string, data: KvData): void;
  /** Destroys every KV version of the path (KV v2 destroy). */
  destroyAll(path: string): void;
}

/** OpsKv over the `bao` CLI (JSON bodies on stdin). */
export function baoKv(bao: Pick<Bao, 'run' | 'write' | 'json'>): OpsKv {
  return {
    get(path) {
      const r = bao.run(['kv', 'get', '-mount=platform', '-format=json', path]);
      if (r.code !== 0) return null;
      const data = (JSON.parse(r.stdout) as { data?: { data?: KvData | null } }).data?.data;
      return data === null || data === undefined ? null : data;
    },
    create(path, data) {
      const r = bao.run(['write', '-format=json', `platform/data/${path}`, '-'], JSON.stringify({ options: { cas: 0 }, data }));
      return r.code === 0;
    },
    put(path, data) {
      bao.write(`platform/data/${path}`, { data });
    },
    destroyAll(path) {
      const meta = bao.run(['read', '-format=json', `platform/metadata/${path}`]);
      if (meta.code !== 0) return;
      const current = (JSON.parse(meta.stdout) as { data: { current_version: number } }).data.current_version;
      bao.write(`platform/destroy/${path}`, { versions: Array.from({ length: current }, (_, i) => i + 1) });
    },
  };
}

export function seriesPath(series: SoftSeries, tenantId: string): string {
  if (!UUID.test(tenantId)) throw new BaoError('invalid tenant id');
  if (series === 'columns') return `server/kek-sm/columns/${tenantId}`;
  if (series === 'instructions') return `server/hmac-sm/instructions/${tenantId}`;
  return `data-plane/kek-sm/handles/${tenantId}`;
}
const KEY_BYTES: Record<SoftSeries, number> = { columns: 16, handles: 16, instructions: 32 };

function versionedPems(keys: Map<number, Sm2PublicKey>): { publicKeysPem: string; versions: string } {
  const sorted = [...keys].toSorted(([a], [b]) => a - b);
  return { publicKeysPem: sorted.map(([, k]) => k.pem()).join(''), versions: sorted.map(([v]) => String(v)).join(',') };
}
function parsePems(d: KvData | null): Map<number, Sm2PublicKey> {
  const blocks = [...(d?.publicKeysPem ?? '').matchAll(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g)].map((m) => m[0]);
  const versions = (d?.versions ?? '').split(',').filter(Boolean).map(Number);
  if (blocks.length !== versions.length) throw new BaoError('SM2 public key set is malformed (versions do not match the PEM blocks)');
  return new Map(versions.map((v, i) => [v, Sm2PublicKey.fromPem(blocks[i]!)]));
}

/**
 * `secrets:init-sm`: the sm suite's SM2 keys (service tokens, model tokens, checkpoints) and the public key copies their
 * verifiers read. Idempotent: an existing entry is never overwritten (a missing public copy is derived from the stored
 * private key). Returns the paths written.
 */
export function initSm(kv: OpsKv): string[] {
  const written: string[] = [];
  const once = (path: string, data: () => KvData) => {
    if (kv.get(path) !== null) return;
    if (!kv.create(path, data())) throw new BaoError(`platform/${path} exists but is not readable (destroyed?): refusing to continue`);
    written.push(path);
  };
  const privateOf = (path: string): Sm2PrivateKey => {
    once(path, () => ({ privateKeyPem: Sm2PrivateKey.generate().pem() }));
    return Sm2PrivateKey.fromPem(kv.get(path)!.privateKeyPem!);
  };
  /** Adds fields to a mutable entry when absent (other fields unchanged). */
  const addFields = (path: string, fields: KvData) => {
    const cur = kv.get(path) ?? {};
    const missing = Object.entries(fields).filter(([k]) => cur[k] === undefined);
    if (missing.length === 0) return;
    kv.put(path, { ...cur, ...Object.fromEntries(missing) });
    written.push(`${path}#${missing.map(([k]) => k).join(',')}`);
  };
  const server = privateOf('server/service-token-sm2');
  const dataPlane = privateOf('data-plane/service-token-sm2');
  addFields('server/peer-keys', { dataPlaneSm2PublicKeyPem: dataPlane.publicKey.pem() });
  addFields('data-plane/peer-keys', { serverSm2PublicKeyPem: server.publicKey.pem() });
  addFields('archiver/peer-public-keys', { serverSm2PublicKeyPem: server.publicKey.pem(), dataPlaneSm2PublicKeyPem: dataPlane.publicKey.pem() });
  // Spec 022: the model gateway verifies data-plane review and server doc-review tokens.
  addFields('model-gateway/peer-public-keys', { sm2: dataPlane.publicKey.pem(), serverSm2: server.publicKey.pem() });
  for (const [base, extra] of [
    ['server/model-token-sm2', 'model-gateway/model-token-sm2-public'],
    ['archiver/checkpoint-sm2', 'server/audit-public-sm2'],
  ] as const) {
    const v1 = privateOf(`${base}/v1`);
    once(`${base}/state`, () => ({ current: '1', ...versionedPems(new Map([[1, v1.publicKey]])) }));
    const state = kv.get(`${base}/state`)!;
    once(extra, () => ({ publicKeysPem: state.publicKeysPem!, versions: state.versions! }));
  }
  return written;
}

/**
 * `secrets:rotate tenant-kek-sm | instruction-hmac-sm`: writes v<N+1> create-only, then moves `state.current`. If v<N+1>
 * already exists (whatever its content, destroyed included) the rotation aborts with a `crypto.kek-version-conflict`
 * alert and the state stays: handle as a compromised server (operations manual).
 */
export function rotateSoftKey(kv: OpsKv, series: SoftSeries, tenantId: string, log: (e: Record<string, unknown>) => void): number {
  const base = seriesPath(series, tenantId);
  const st = kv.get(`${base}/state`);
  if (st === null || !/^[1-9][0-9]*$/.test(st.current ?? '')) throw new BaoError(`${series}：该租户尚无软件密钥（state 不存在）`);
  const next = Number(st.current) + 1;
  const key = randomBytes(KEY_BYTES[series]);
  let created: boolean;
  try {
    created = kv.get(`${base}/v${next}`) === null && kv.create(`${base}/v${next}`, { key: key.toString('base64') });
  } finally {
    key.fill(0);
  }
  if (!created) {
    log({ level: 'alert', event: 'crypto.kek-version-conflict', series, tenantId, version: next });
    throw new BaoError(`v${next} 已存在：视为篡改，已中止且未更新 state（按"server 被攻破"手册处置）`);
  }
  kv.put(`${base}/state`, { ...st, current: String(next), active: [...(st.active ?? st.current!).split(',').filter(Boolean), String(next)].join(',') });
  return next;
}

/**
 * `secrets:retire tenant-kek-sm --below N`: the caller checked spec 020's precondition (no DEK row wrapped or verified
 * below N). Raises the minimum, then destroys every KV version of each older version path; afterwards they read as no data.
 */
export function retireSoftKek(kv: OpsKv, series: SoftSeries, tenantId: string, below: number): number[] {
  const base = seriesPath(series, tenantId);
  const st = kv.get(`${base}/state`);
  if (st === null) throw new BaoError(`${series}：state 不存在`);
  if (!Number.isInteger(below) || below < 2 || below > Number(st.current)) throw new BaoError(`--below 须在 2 与当前版本 ${st.current} 之间`);
  kv.put(`${base}/state`, { ...st, minDecryptionVersion: String(Math.max(below, Number(st.minDecryptionVersion ?? 1))), active: (st.active ?? '').split(',').filter((v) => Number(v) >= below).join(',') });
  const destroyed: number[] = [];
  for (let v = 1; v < below; v++) {
    kv.destroyAll(`${base}/v${v}`);
    destroyed.push(v);
  }
  return destroyed;
}

/**
 * `secrets:rotate model-token-sm2 | checkpoint-sm2`: a new SM2 version; its public key joins the sets (the gateway's /
 * the server's copy) before the state moves, so verifiers know it before anything is signed with it.
 */
export function rotateSm2(kv: OpsKv, which: 'model-token' | 'checkpoint'): number {
  const base = which === 'model-token' ? 'server/model-token-sm2' : 'archiver/checkpoint-sm2';
  const copy = which === 'model-token' ? 'model-gateway/model-token-sm2-public' : 'server/audit-public-sm2';
  const st = kv.get(`${base}/state`);
  if (st === null) throw new BaoError(`${base}：尚未执行 secrets:init-sm`);
  const next = Number(st.current) + 1;
  const key = Sm2PrivateKey.generate();
  if (kv.get(`${base}/v${next}`) !== null || !kv.create(`${base}/v${next}`, { privateKeyPem: key.pem() })) throw new BaoError(`${base}/v${next} 已存在：视为篡改，已中止`);
  const keys = parsePems(st);
  keys.set(next, key.publicKey);
  const pems = versionedPems(keys);
  kv.put(copy, pems);
  kv.put(`${base}/state`, { current: String(next), ...pems });
  return next;
}

/**
 * `secrets:retire model-token-sm2 --below N`: refused while a running `sm2` instance uses a lower version; otherwise the
 * older private keys are destroyed and their public keys leave both sets (gateway within 60 s).
 */
export function retireModelTokenSm2(kv: OpsKv, running: { alg: string; version: number }[], below: number): number[] {
  const st = kv.get('server/model-token-sm2/state');
  if (st === null) throw new BaoError('server/model-token-sm2：尚未执行 secrets:init-sm');
  if (!Number.isInteger(below) || below < 2 || below > Number(st.current)) throw new BaoError(`--below 须在 2 与当前版本 ${st.current} 之间`);
  const old = running.filter((r) => r.alg === 'sm2' && r.version < below);
  if (old.length > 0) throw new BaoError(`refused: ${old.length} running instance(s) still use a model-token-sm2 version below ${below} (restart them first)`);
  const keys = parsePems(st);
  for (const v of keys.keys()) if (v < below) keys.delete(v);
  const pems = versionedPems(keys);
  kv.put('model-gateway/model-token-sm2-public', pems);
  kv.put('server/model-token-sm2/state', { current: st.current!, ...pems });
  const destroyed: number[] = [];
  for (let v = 1; v < below; v++) {
    kv.destroyAll(`server/model-token-sm2/v${v}`);
    destroyed.push(v);
  }
  return destroyed;
}
