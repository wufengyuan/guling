// CryptoProvider port contract (spec 021 AC9, REQ-OPS-004): run by every implementation — SoftSmProvider
// (packages/secrets/test/soft-sm-provider.test.ts) and the cipher-machine test double (fake-hsm-provider.test.ts).
import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { dekWrapAad, ProviderError, type CryptoProvider, type KekRef, type Sm2KeyRef } from '../src/provider.ts';
import { SM2_ID } from '../src/sm2.ts';

export interface ProviderHarness {
  provider: CryptoProvider;
  /** The prefix every wrapping starts with (`smkek:` / `hsm:<adapter>:`). */
  prefix: string;
  /** Operator rotation: a new current version. */
  rotate(kek: KekRef): Promise<void>;
  /** Operator retirement: minimum = below, and the older versions destroyed. */
  retire(kek: KekRef, below: number): Promise<void>;
  /** Operator SM2 rotation. */
  rotateSm2(keyRef: Sm2KeyRef): Promise<void>;
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof ProviderError ? e.code : `other:${(e as Error).message}`;
  }
};

export function providerContract(name: string, make: () => Promise<ProviderHarness>): void {
  describe(`REQ-OPS-004 CryptoProvider 端口契约（${name}）`, () => {
    it('wrap / unwrap round trip, the version prefix, a fresh nonce each time', async () => {
      const h = await make();
      const kek: KekRef = { tenantId: randomUUID(), purpose: 'columns' };
      await h.provider.createTenantKeys(kek.tenantId, 'columns');
      const dek = randomBytes(32);
      const a = await h.provider.wrap(kek, dekWrapAad(kek.tenantId, 'columns'), dek);
      const b = await h.provider.wrap(kek, dekWrapAad(kek.tenantId, 'columns'), dek);
      expect(a.wrapped.startsWith(`${h.prefix}v${a.kekVersion}:`)).toBe(true);
      expect(a.wrapped).not.toBe(b.wrapped);
      expect((await h.provider.unwrap(kek, dekWrapAad(kek.tenantId, 'columns'), a.wrapped)).equals(dek)).toBe(true);
      expect(await h.provider.minKekVersion(kek)).toBe(1);
    });

    it('a wrapping pasted into another tenant or series, or tampered with, fails (integrity)', async () => {
      const h = await make();
      const t = randomUUID();
      const other = randomUUID();
      for (const p of ['columns', 'handles'] as const) await h.provider.createTenantKeys(t, p);
      await h.provider.createTenantKeys(other, 'columns');
      const w = (await h.provider.wrap({ tenantId: t, purpose: 'columns' }, dekWrapAad(t, 'columns'), randomBytes(32))).wrapped;
      expect(await code(h.provider.unwrap({ tenantId: t, purpose: 'columns' }, dekWrapAad(other, 'columns'), w))).toBe('integrity');
      expect(await code(h.provider.unwrap({ tenantId: t, purpose: 'columns' }, dekWrapAad(t, 'handles'), w))).toBe('integrity');
      expect(await code(h.provider.unwrap({ tenantId: other, purpose: 'columns' }, dekWrapAad(other, 'columns'), w))).toBe('integrity');
      expect(await code(h.provider.unwrap({ tenantId: t, purpose: 'handles' }, dekWrapAad(t, 'handles'), w))).toBe('integrity');
      const raw = Buffer.from(w.slice(w.lastIndexOf(':') + 1), 'base64');
      raw[raw.length - 1]! ^= 1;
      expect(await code(h.provider.unwrap({ tenantId: t, purpose: 'columns' }, dekWrapAad(t, 'columns'), `${w.slice(0, w.lastIndexOf(':') + 1)}${raw.toString('base64')}`))).toBe('integrity');
      expect(await code(h.provider.unwrap({ tenantId: t, purpose: 'columns' }, dekWrapAad(t, 'columns'), 'vault:v1:AAAA'))).toBe('integrity');
      expect(await code(h.provider.wrap({ tenantId: t, purpose: 'columns' }, dekWrapAad(t, 'columns'), randomBytes(16)))).toBe('integrity');
    });

    it('rotation: new wrappings use v2, v1 still unwraps; retirement: v1 refused (unavailable), minimum raised', async () => {
      const h = await make();
      const kek: KekRef = { tenantId: randomUUID(), purpose: 'handles' };
      await h.provider.createTenantKeys(kek.tenantId, 'handles');
      const aad = dekWrapAad(kek.tenantId, 'handles');
      const dek1 = randomBytes(32);
      const w1 = await h.provider.wrap(kek, aad, dek1);
      await h.rotate(kek);
      const w2 = await h.provider.wrap(kek, aad, randomBytes(32));
      expect([w1.kekVersion, w2.kekVersion]).toEqual([1, 2]);
      expect((await h.provider.unwrap(kek, aad, w1.wrapped)).equals(dek1)).toBe(true);
      await h.retire(kek, 2);
      expect(await h.provider.minKekVersion(kek)).toBe(2);
      expect(await code(h.provider.unwrap(kek, aad, w1.wrapped))).toBe('unavailable');
      expect((await h.provider.unwrap(kek, aad, w2.wrapped)).length).toBe(32);
    });

    it('instruction HMAC: HMAC-SM3, 32 bytes, deterministic per tenant, different across tenants', async () => {
      const h = await make();
      const [a, b] = [randomUUID(), randomUUID()];
      await h.provider.createTenantKeys(a, 'columns');
      await h.provider.createTenantKeys(b, 'columns');
      const m1 = await h.provider.instructionHmac(a, Buffer.from('合成指令'));
      const m2 = await h.provider.instructionHmac(a, Buffer.from('合成指令'));
      const m3 = await h.provider.instructionHmac(b, Buffer.from('合成指令'));
      expect(m1.mac.length).toBe(32);
      expect(m1.keyVersion).toBe(1);
      expect(m1.mac.equals(m2.mac)).toBe(true);
      expect(m1.mac.equals(m3.mac)).toBe(false);
    });

    it('createTenantKeys is idempotent (the existing version stays)', async () => {
      const h = await make();
      const kek: KekRef = { tenantId: randomUUID(), purpose: 'columns' };
      await h.provider.createTenantKeys(kek.tenantId, 'columns');
      const dek = randomBytes(32);
      const w = await h.provider.wrap(kek, dekWrapAad(kek.tenantId, 'columns'), dek);
      await h.provider.createTenantKeys(kek.tenantId, 'columns');
      expect((await h.provider.unwrap(kek, dekWrapAad(kek.tenantId, 'columns'), w.wrapped)).equals(dek)).toBe(true);
    });

    it('SM2 signatures verify with the published key of their version; rotation keeps the old public key', async () => {
      const h = await make();
      for (const ref of ['model-token', 'checkpoint'] as const) {
        const msg = Buffer.from(`guling-${ref}-test`);
        const s1 = await h.provider.sm2Sign(ref, Buffer.from(SM2_ID.modelToken), msg);
        expect(s1.signature.length).toBe(64);
        expect((await h.provider.sm2PublicKeys(ref)).get(s1.version)!.verify(Buffer.from(SM2_ID.modelToken), msg, s1.signature)).toBe(true);
        await h.rotateSm2(ref);
        const s2 = await h.provider.sm2Sign(ref, Buffer.from(SM2_ID.modelToken), msg);
        const keys = await h.provider.sm2PublicKeys(ref);
        expect(s2.version).toBe(s1.version + 1);
        expect(keys.get(s2.version)!.verify(Buffer.from(SM2_ID.modelToken), msg, s2.signature)).toBe(true);
        expect(keys.get(s1.version)!.verify(Buffer.from(SM2_ID.modelToken), msg, s1.signature)).toBe(true);
        expect(keys.get(s1.version)!.verify(Buffer.from(SM2_ID.modelToken), msg, s2.signature)).toBe(false);
      }
    });
  });
}
