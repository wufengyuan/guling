// Spec 021 AC9 (REQ-OPS-004): SoftSmProvider passes the CryptoProvider port contract; its KV layout (one path per
// version, state in the entry's data, no metadata), the principals' create rights, destroyed versions, and the core
// envelope ports over it (ProviderDekWrapper, ProviderTenantHmac). Synthetic keys only.
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { dekWrapAad, hmacSm3, keyCheckValue, SM2_ID, Sm2PrivateKey } from '@guling/crypto';
import { providerContract } from '../../crypto/test/provider-contract.ts';
import { MemoryKv } from '../src/kv-store.ts';
import { ProviderDekWrapper, ProviderTenantHmac } from '../src/provider-keys.ts';
import { SM2_PATHS, softPath, SoftSmProvider, versionedPems, type SoftSeries } from '../src/soft-sm-provider.ts';

/** The operator's side: what secrets:rotate / secrets:retire do to the KV entries. */
function operator(kv: MemoryKv) {
  return {
    rotate(series: SoftSeries, tenantId: string): void {
      const base = softPath(series, tenantId);
      const st = kv.entries.get(`${base}/state`)!;
      const next = Number(st.current) + 1;
      kv.put(`${base}/v${next}`, { key: randomBytes(series === 'instructions' ? 32 : 16).toString('base64') });
      kv.put(`${base}/state`, { ...st, current: String(next), active: `${st.active},${next}` });
    },
    retire(series: SoftSeries, tenantId: string, below: number): void {
      const base = softPath(series, tenantId);
      const st = kv.entries.get(`${base}/state`)!;
      kv.put(`${base}/state`, { ...st, minDecryptionVersion: String(below), active: st.active!.split(',').filter((v) => Number(v) >= below).join(',') });
      for (let v = 1; v < below; v++) kv.destroy(`${base}/v${v}`);
    },
    initSm2(ref: keyof typeof SM2_PATHS): Map<number, Sm2PrivateKey> {
      const keys = new Map([[1, Sm2PrivateKey.generate()]]);
      kv.put(`${SM2_PATHS[ref]}/v1`, { privateKeyPem: keys.get(1)!.pem() });
      kv.put(`${SM2_PATHS[ref]}/state`, { current: '1', ...versionedPems(new Map([[1, keys.get(1)!.publicKey]])) });
      return keys;
    },
    rotateSm2(ref: keyof typeof SM2_PATHS, keys: Map<number, Sm2PrivateKey>): void {
      const v = Math.max(...keys.keys()) + 1;
      keys.set(v, Sm2PrivateKey.generate());
      kv.put(`${SM2_PATHS[ref]}/v${v}`, { privateKeyPem: keys.get(v)!.pem() });
      kv.put(`${SM2_PATHS[ref]}/state`, { current: String(v), ...versionedPems(new Map([...keys].map(([n, k]) => [n, k.publicKey]))) });
    },
  };
}

let clock = 0;
providerContract('SoftSmProvider', async () => {
  const kv = new MemoryKv();
  const op = operator(kv);
  const sm2 = { 'model-token': op.initSm2('model-token'), checkpoint: op.initSm2('checkpoint') };
  // stateTtl 0: the operator's changes are visible at once (the 60-second cache is tested below).
  const provider = new SoftSmProvider({ kv, creates: ['columns', 'instructions', 'handles'], stateTtlMs: 0, now: () => clock++ });
  return {
    provider,
    prefix: 'smkek:',
    rotate: async (kek) => op.rotate(kek.purpose, kek.tenantId),
    retire: async (kek, below) => op.retire(kek.purpose, kek.tenantId, below),
    rotateSm2: async (ref) => op.rotateSm2(ref, sm2[ref]),
  };
});

describe('REQ-OPS-004 SoftSmProvider：KV 布局、各主体的创建权、销毁与缓存', () => {
  it('one path per version under the series subtree, state in the entry data; nothing else is written', async () => {
    const kv = new MemoryKv();
    const t = randomUUID();
    const server = new SoftSmProvider({ kv, creates: ['columns', 'instructions'] });
    await server.createTenantKeys(t, 'columns');
    expect([...kv.entries.keys()].toSorted()).toEqual([`server/hmac-sm/instructions/${t}/state`, `server/hmac-sm/instructions/${t}/v1`, `server/kek-sm/columns/${t}/state`, `server/kek-sm/columns/${t}/v1`]);
    expect(kv.entries.get(`server/kek-sm/columns/${t}/state`)).toEqual({ current: '1', minDecryptionVersion: '1', active: '1' });
    expect(Buffer.from(kv.entries.get(`server/kek-sm/columns/${t}/v1`)!.key!, 'base64').length).toBe(16);
    expect(Buffer.from(kv.entries.get(`server/hmac-sm/instructions/${t}/v1`)!.key!, 'base64').length).toBe(32);
    await expect(kv.get('server/metadata/x')).rejects.toThrow();
  });

  it('the data plane reads the columns KEK but never creates it; it creates its own handles KEK; the server has no handles right', async () => {
    const kv = new MemoryKv();
    const t = randomUUID();
    const dataPlane = new SoftSmProvider({ kv, creates: ['handles'] });
    const server = new SoftSmProvider({ kv, creates: ['columns', 'instructions'] });
    await expect(dataPlane.wrap({ tenantId: t, purpose: 'columns' }, dekWrapAad(t, 'columns'), randomBytes(32))).rejects.toMatchObject({ code: 'unavailable' });
    expect(kv.entries.size).toBe(0);
    const w = await server.wrap({ tenantId: t, purpose: 'columns' }, dekWrapAad(t, 'columns'), Buffer.alloc(32, 7));
    expect((await dataPlane.unwrap({ tenantId: t, purpose: 'columns' }, dekWrapAad(t, 'columns'), w.wrapped)).equals(Buffer.alloc(32, 7))).toBe(true);
    await dataPlane.wrap({ tenantId: t, purpose: 'handles' }, dekWrapAad(t, 'handles'), randomBytes(32));
    expect(kv.entries.has(`data-plane/kek-sm/handles/${t}/v1`)).toBe(true);
    await expect(server.instructionHmac(randomUUID(), Buffer.from('x'))).resolves.toMatchObject({ keyVersion: 1 });
    await expect(dataPlane.instructionHmac(t, Buffer.from('x'))).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('an existing version path is never overwritten by create; a destroyed version reads as no data and is refused', async () => {
    const kv = new MemoryKv();
    const t = randomUUID();
    const p = new SoftSmProvider({ kv, creates: ['handles'], stateTtlMs: 0 });
    const w = await p.wrap({ tenantId: t, purpose: 'handles' }, dekWrapAad(t, 'handles'), randomBytes(32));
    const before = kv.entries.get(`data-plane/kek-sm/handles/${t}/v1`);
    expect(await kv.create(`data-plane/kek-sm/handles/${t}/v1`, { key: randomBytes(16).toString('base64') })).toBe(false);
    expect(kv.entries.get(`data-plane/kek-sm/handles/${t}/v1`)).toEqual(before);
    kv.destroy(`data-plane/kek-sm/handles/${t}/v1`);
    expect(await kv.get(`data-plane/kek-sm/handles/${t}/v1`)).toBeNull();
    await expect(new SoftSmProvider({ kv, creates: ['handles'] }).unwrap({ tenantId: t, purpose: 'handles' }, dekWrapAad(t, 'handles'), w.wrapped)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('a replaced version path (different key) fails authentication: crypto-integrity, never plaintext', async () => {
    const kv = new MemoryKv();
    const t = randomUUID();
    const w = await new SoftSmProvider({ kv, creates: ['handles'] }).wrap({ tenantId: t, purpose: 'handles' }, dekWrapAad(t, 'handles'), randomBytes(32));
    kv.put(`data-plane/kek-sm/handles/${t}/v1`, { key: randomBytes(16).toString('base64') });
    await expect(new SoftSmProvider({ kv, creates: [] }).unwrap({ tenantId: t, purpose: 'handles' }, dekWrapAad(t, 'handles'), w.wrapped)).rejects.toMatchObject({ code: 'integrity' });
  });

  it('the state is re-read every 60 s: a retirement takes effect within a minute and evicts the cached key', async () => {
    const kv = new MemoryKv();
    const op = operator(kv);
    const t = randomUUID();
    let now = 0;
    const p = new SoftSmProvider({ kv, creates: ['handles'], now: () => now });
    const kek = { tenantId: t, purpose: 'handles' as const };
    const w1 = await p.wrap(kek, dekWrapAad(t, 'handles'), randomBytes(32));
    op.rotate('handles', t);
    op.retire('handles', t, 2);
    now = 59_000;
    expect((await p.unwrap(kek, dekWrapAad(t, 'handles'), w1.wrapped)).length).toBe(32); // cached state and key
    now = 61_000;
    await expect(p.unwrap(kek, dekWrapAad(t, 'handles'), w1.wrapped)).rejects.toMatchObject({ code: 'unavailable' });
    expect((await p.wrap(kek, dekWrapAad(t, 'handles'), randomBytes(32))).kekVersion).toBe(2);
  });

  it('SM2 keys: the private key must match its published public key (else integrity); signatures verify', async () => {
    const kv = new MemoryKv();
    const keys = operator(kv).initSm2('model-token');
    const p = new SoftSmProvider({ kv, creates: [] });
    const s = await p.sm2Sign('model-token', SM2_ID.modelToken, Buffer.from('m'));
    expect(keys.get(1)!.publicKey.verify(SM2_ID.modelToken, Buffer.from('m'), s.signature)).toBe(true);
    kv.put(`${SM2_PATHS['model-token']}/v1`, { privateKeyPem: Sm2PrivateKey.generate().pem() });
    await expect(new SoftSmProvider({ kv, creates: [] }).sm2Sign('model-token', SM2_ID.modelToken, Buffer.from('m'))).rejects.toMatchObject({ code: 'integrity' });
    kv.put(`${SM2_PATHS['model-token']}/state`, { current: '1', publicKeysPem: keys.get(1)!.publicKey.pem(), versions: '1,2' });
    await expect(new SoftSmProvider({ kv, creates: [] }).sm2PublicKeys('model-token')).rejects.toMatchObject({ code: 'integrity' });
  });
});

describe('REQ-OPS-004 ProviderDekWrapper 与 ProviderTenantHmac（规格 021 AC9）', () => {
  it('generate: 32-byte DEK, smkek wrapping whose version is the KEK version; unwrap returns the same key; errors are typed', async () => {
    const kv = new MemoryKv();
    const t = randomUUID();
    const w = new ProviderDekWrapper(new SoftSmProvider({ kv, creates: ['columns', 'instructions'] }), 'columns');
    const g = await w.generate(t);
    expect(g.plaintext.length).toBe(32);
    expect(g.wrapped).toMatch(new RegExp(`^smkek:v${g.kekVersion}:`));
    const k = await w.unwrap(t, g.wrapped);
    expect(keyCheckValue(k, 2).equals(keyCheckValue(await w.unwrap(t, g.wrapped), 2))).toBe(true);
    expect(k.export().equals(g.plaintext)).toBe(true);
    expect(await w.minDecryptionVersion(t)).toBe(1);
    await expect(w.unwrap(t, 'vault:v1:AAAA')).rejects.toMatchObject({ publicCode: 'crypto-integrity' });
    await expect(new ProviderDekWrapper(new SoftSmProvider({ kv, creates: [] }), 'handles').unwrap(t, g.wrapped)).rejects.toMatchObject({ publicCode: 'crypto-unavailable' });
  });

  it('instruction HMAC: HMAC-SM3 with the instruction key (not the columns KEK), alg sm3', async () => {
    const kv = new MemoryKv();
    const t = randomUUID();
    const h = await new ProviderTenantHmac(new SoftSmProvider({ kv, creates: ['columns', 'instructions'] })).hmac(t, Buffer.from('合成'));
    const key = Buffer.from(kv.entries.get(`server/hmac-sm/instructions/${t}/v1`)!.key!, 'base64');
    expect(h).toEqual({ mac: hmacSm3(key, Buffer.from('合成')), kekVersion: 1, alg: 'sm3' });
  });
});
