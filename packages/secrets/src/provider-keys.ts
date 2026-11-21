// The core envelope ports over a CryptoProvider (spec 021 AC9): `ProviderDekWrapper` (one per DEK series; alg 2 DEKs,
// wrappings `smkek:v<N>:` or `hsm:<adapter>:v<N>:`) and `ProviderTenantHmac` (HMAC-SM3 with the instruction HMAC key).
// Provider failures map to crypto-unavailable / crypto-integrity; never a fallback to Transit.
import { createSecretKey, randomBytes, type KeyObject } from 'node:crypto';
import { dekWrapAad, ProviderError, type CryptoProvider } from '@guling/crypto';
import { cryptoIntegrity, cryptoUnavailable, type DekPurpose, type DekWrapper, type TenantHmac } from '@guling/core';

function mapError(error: unknown): Error {
  if (error instanceof ProviderError && error.code === 'integrity') return cryptoIntegrity(error);
  return cryptoUnavailable(error);
}

export class ProviderDekWrapper implements DekWrapper {
  readonly purpose: DekPurpose;
  private readonly provider: CryptoProvider;
  constructor(provider: CryptoProvider, purpose: DekPurpose) {
    if (purpose !== 'columns' && purpose !== 'handles') throw new Error('unknown DEK series');
    this.provider = provider;
    this.purpose = purpose;
  }

  async generate(tenantId: string): Promise<{ plaintext: Buffer; wrapped: string; kekVersion: number }> {
    const plaintext = randomBytes(32);
    try {
      const { kekVersion, wrapped } = await this.provider.wrap({ tenantId, purpose: this.purpose }, dekWrapAad(tenantId, this.purpose), plaintext);
      return { plaintext, wrapped, kekVersion };
    } catch (error) {
      plaintext.fill(0);
      throw mapError(error);
    }
  }

  async unwrap(tenantId: string, wrapped: string): Promise<KeyObject> {
    let raw: Buffer;
    try {
      raw = await this.provider.unwrap({ tenantId, purpose: this.purpose }, dekWrapAad(tenantId, this.purpose), wrapped);
    } catch (error) {
      throw mapError(error);
    }
    try {
      return createSecretKey(raw);
    } finally {
      raw.fill(0);
    }
  }

  async minDecryptionVersion(tenantId: string): Promise<number> {
    try {
      return await this.provider.minKekVersion({ tenantId, purpose: this.purpose });
    } catch (error) {
      throw mapError(error);
    }
  }
}

export class ProviderTenantHmac implements TenantHmac {
  private readonly provider: CryptoProvider;
  constructor(provider: CryptoProvider) {
    this.provider = provider;
  }
  async hmac(tenantId: string, data: Uint8Array): Promise<{ mac: Buffer; kekVersion: number; alg: 'sm3' }> {
    try {
      const { keyVersion, mac } = await this.provider.instructionHmac(tenantId, data);
      return { mac, kekVersion: keyVersion, alg: 'sm3' };
    } catch (error) {
      throw mapError(error);
    }
  }
}
