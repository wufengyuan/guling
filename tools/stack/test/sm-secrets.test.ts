// Spec 021 AC9 / AC11 / AC12 (REQ-OPS-004): the sm secrets commands against an in-memory KV — init-sm is idempotent and
// never overwrites; rotation aborts (alert, state unchanged) when v<N+1> exists; retirement destroys old versions;
// model-token-sm2 retirement is refused while an sm2 instance uses an older version. Synthetic keys only.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Sm2PublicKey } from '@guling/crypto';
import { initSm, retireModelTokenSm2, retireSoftKek, rotateSm2, rotateSoftKey, seriesPath, type KvData, type OpsKv } from '../src/sm-secrets.ts';

class MemKv implements OpsKv {
  readonly m = new Map<string, KvData | null>();
  readonly destroyed: string[] = [];
  get(p: string) {
    const v = this.m.get(p);
    return v === undefined || v === null ? null : { ...v };
  }
  create(p: string, d: KvData) {
    if (this.m.has(p)) return false;
    this.m.set(p, { ...d });
    return true;
  }
  put(p: string, d: KvData) {
    this.m.set(p, { ...d });
  }
  destroyAll(p: string) {
    this.m.set(p, null);
    this.destroyed.push(p);
  }
}
const seed = (kv: MemKv, series: 'columns' | 'handles' | 'instructions', t: string) => {
  kv.put(`${seriesPath(series, t)}/v1`, { key: 'AAAAAAAAAAAAAAAAAAAAAA==' });
  kv.put(`${seriesPath(series, t)}/state`, { current: '1', minDecryptionVersion: '1', active: '1' });
};

describe('REQ-OPS-004 secrets:init-sm', () => {
  it('writes the SM2 keys and every public copy once; a second run writes nothing and keeps the keys', () => {
    const kv = new MemKv();
    kv.put('server/peer-keys', { dataPlanePublicKeyPem: 'ed25519-synthetic' });
    const first = initSm(kv);
    expect(first).toEqual(expect.arrayContaining(['server/service-token-sm2', 'data-plane/service-token-sm2', 'server/model-token-sm2/v1', 'server/model-token-sm2/state', 'model-gateway/model-token-sm2-public', 'archiver/checkpoint-sm2/v1', 'archiver/checkpoint-sm2/state', 'server/audit-public-sm2']));
    expect(kv.get('server/peer-keys')).toMatchObject({ dataPlanePublicKeyPem: 'ed25519-synthetic', dataPlaneSm2PublicKeyPem: expect.stringContaining('BEGIN PUBLIC KEY') });
    expect(kv.get('archiver/peer-public-keys')).toMatchObject({ serverSm2PublicKeyPem: expect.any(String), dataPlaneSm2PublicKeyPem: expect.any(String) });
    expect(kv.get('model-gateway/model-token-sm2-public')).toEqual({ publicKeysPem: kv.get('server/model-token-sm2/state')!.publicKeysPem, versions: '1' });
    expect(Sm2PublicKey.fromPem(kv.get('server/audit-public-sm2')!.publicKeysPem!)).toBeDefined();
    const pem = kv.get('server/service-token-sm2')!.privateKeyPem;
    expect(initSm(kv)).toEqual([]);
    expect(kv.get('server/service-token-sm2')!.privateKeyPem).toBe(pem);
  });
});

describe('REQ-OPS-004 轮换时 v<N+1> 已存在即中止、告警、不更新 state', () => {
  it('rotate writes v2 create-only and moves state.current / active', () => {
    const kv = new MemKv();
    const t = randomUUID();
    seed(kv, 'columns', t);
    expect(rotateSoftKey(kv, 'columns', t, () => undefined)).toBe(2);
    expect(kv.get(`${seriesPath('columns', t)}/state`)).toEqual({ current: '2', minDecryptionVersion: '1', active: '1,2' });
    expect(Buffer.from(kv.get(`${seriesPath('columns', t)}/v2`)!.key!, 'base64').length).toBe(16);
  });

  it('an existing v<N+1> (planted, or destroyed and unreadable) aborts with crypto.kek-version-conflict; state unchanged', () => {
    for (const planted of [{ key: 'BBBBBBBBBBBBBBBBBBBBBB==' }, null]) {
      const kv = new MemKv();
      const t = randomUUID();
      seed(kv, 'instructions', t);
      kv.m.set(`${seriesPath('instructions', t)}/v2`, planted);
      const logs: Record<string, unknown>[] = [];
      expect(() => rotateSoftKey(kv, 'instructions', t, (e) => logs.push(e))).toThrow(/篡改/);
      expect(logs).toEqual([expect.objectContaining({ level: 'alert', event: 'crypto.kek-version-conflict', version: 2 })]);
      expect(kv.get(`${seriesPath('instructions', t)}/state`)).toEqual({ current: '1', minDecryptionVersion: '1', active: '1' });
      expect(kv.m.get(`${seriesPath('instructions', t)}/v2`)).toEqual(planted);
    }
  });
});

describe('REQ-OPS-004 退役即销毁', () => {
  it('retire tenant-kek-sm --below 2: minimum raised, v1 destroyed (reads as no data); bounds checked', () => {
    const kv = new MemKv();
    const t = randomUUID();
    seed(kv, 'handles', t);
    rotateSoftKey(kv, 'handles', t, () => undefined);
    expect(() => retireSoftKek(kv, 'handles', t, 3)).toThrow();
    expect(() => retireSoftKek(kv, 'handles', t, 1)).toThrow();
    expect(retireSoftKek(kv, 'handles', t, 2)).toEqual([1]);
    expect(kv.get(`${seriesPath('handles', t)}/v1`)).toBeNull();
    expect(kv.get(`${seriesPath('handles', t)}/state`)).toEqual({ current: '2', minDecryptionVersion: '2', active: '2' });
  });

  it('model-token-sm2: rotation publishes the key first; retirement refused while an sm2 instance runs an old version; ed25519 instances ignored', () => {
    const kv = new MemKv();
    initSm(kv);
    expect(rotateSm2(kv, 'model-token')).toBe(2);
    expect(kv.get('model-gateway/model-token-sm2-public')!.versions).toBe('1,2');
    expect(() => retireModelTokenSm2(kv, [{ alg: 'sm2', version: 1 }], 2)).toThrow(/refused: 1 running/);
    expect(retireModelTokenSm2(kv, [{ alg: 'ed25519', version: 1 }, { alg: 'sm2', version: 2 }], 2)).toEqual([1]);
    expect(kv.get('server/model-token-sm2/v1')).toBeNull();
    expect(kv.get('model-gateway/model-token-sm2-public')!.versions).toBe('2');
    expect(kv.get('server/model-token-sm2/state')).toMatchObject({ current: '2', versions: '2' });
  });
});
