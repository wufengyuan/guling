// Test double of a cipher-machine CryptoProvider (spec 021 AC9): in-memory keys, `hsm:fake:v<N>:` wrappings, SM2 keys per
// reference. Only the tests use it; it runs the same port contract as SoftSmProvider (provider-contract.ts).
import { randomBytes } from 'node:crypto';
import { checkKekRef, kekUnwrap, kekWrap, parseWrapped, ProviderError, type CryptoProvider, type KekPurpose, type KekRef, type Sm2KeyRef } from '../src/provider.ts';
import { hmacSm3 } from '../src/sm-primitives.ts';
import { Sm2PrivateKey, type Sm2PublicKey } from '../src/sm2.ts';

interface Series {
  current: number;
  min: number;
  keys: Map<number, Buffer>;
}

export class FakeHsmProvider implements CryptoProvider {
  readonly name = 'fake';
  private readonly series = new Map<string, Series>();
  private readonly sm2 = new Map<Sm2KeyRef, { current: number; keys: Map<number, Sm2PrivateKey> }>();

  private key(k: string, create: boolean): Series {
    let s = this.series.get(k);
    if (s === undefined) {
      if (!create) throw new ProviderError('unavailable', 'fake hsm: no such key');
      s = { current: 1, min: 1, keys: new Map([[1, randomBytes(16)]]) };
      this.series.set(k, s);
    }
    return s;
  }

  async createTenantKeys(tenantId: string, purpose: KekPurpose): Promise<void> {
    checkKekRef({ tenantId, purpose });
    this.key(`${purpose}/${tenantId}`, true);
    if (purpose === 'columns') this.key(`instructions/${tenantId}`, true);
  }

  async wrap(kek: KekRef, aad: Uint8Array, dek: Uint8Array): Promise<{ kekVersion: number; wrapped: string }> {
    checkKekRef(kek);
    const s = this.key(`${kek.purpose}/${kek.tenantId}`, true);
    return { kekVersion: s.current, wrapped: kekWrap(s.keys.get(s.current)!, 'hsm:fake:', s.current, aad, dek) };
  }

  async unwrap(kek: KekRef, aad: Uint8Array, wrapped: string): Promise<Buffer> {
    checkKekRef(kek);
    const { version, blob } = parseWrapped('hsm:fake:', wrapped);
    const s = this.key(`${kek.purpose}/${kek.tenantId}`, false);
    const k = s.keys.get(version);
    if (version < s.min || k === undefined) throw new ProviderError('unavailable', 'fake hsm: version retired or unknown');
    return kekUnwrap(k, aad, blob);
  }

  async minKekVersion(kek: KekRef): Promise<number> {
    checkKekRef(kek);
    return this.key(`${kek.purpose}/${kek.tenantId}`, false).min;
  }

  async instructionHmac(tenantId: string, data: Uint8Array): Promise<{ keyVersion: number; mac: Buffer }> {
    checkKekRef({ tenantId, purpose: 'columns' });
    const s = this.key(`instructions/${tenantId}`, false);
    return { keyVersion: s.current, mac: hmacSm3(s.keys.get(s.current)!, data) };
  }

  private sm2Key(ref: Sm2KeyRef) {
    let s = this.sm2.get(ref);
    if (s === undefined) this.sm2.set(ref, (s = { current: 1, keys: new Map([[1, Sm2PrivateKey.generate()]]) }));
    return s;
  }

  async sm2Sign(keyRef: Sm2KeyRef, id: Uint8Array, message: Uint8Array): Promise<{ version: number; signature: Buffer }> {
    const s = this.sm2Key(keyRef);
    return { version: s.current, signature: s.keys.get(s.current)!.sign(id, message) };
  }

  async sm2PublicKeys(keyRef: Sm2KeyRef): Promise<Map<number, Sm2PublicKey>> {
    return new Map([...this.sm2Key(keyRef).keys].map(([v, k]) => [v, k.publicKey]));
  }

  // Operator-side controls for the contract harness.
  rotate(kek: KekRef | { tenantId: string; purpose: 'instructions' }): void {
    const s = this.key(`${kek.purpose}/${kek.tenantId}`, false);
    s.current += 1;
    s.keys.set(s.current, randomBytes(16));
  }
  retire(kek: KekRef, below: number): void {
    const s = this.key(`${kek.purpose}/${kek.tenantId}`, false);
    s.min = below;
    for (const v of s.keys.keys()) {
      if (v < below) {
        s.keys.get(v)!.fill(0);
        s.keys.delete(v);
      }
    }
  }
  rotateSm2(keyRef: Sm2KeyRef): void {
    const s = this.sm2Key(keyRef);
    s.current += 1;
    s.keys.set(s.current, Sm2PrivateKey.generate());
  }
}
