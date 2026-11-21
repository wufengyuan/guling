// File backend (spec 019 AC13): host-mode development and unit tests only — needs NODE_ENV exactly development / test
// (unset counts as production) and GULING_ALLOW_FILE_SECRETS=1 (config.ts). Layout: SECRETS_DIR/<mount>__<path with / → __>/<field>; Transit keys
// as SECRETS_DIR/transit__<key>/v<N>.pem (Ed25519 PKCS#8); database passwords as SECRETS_DIR/database__<role>.
// Spec 020 data keys: per tenant and series a local AES-256 KEK SECRETS_DIR/transit__guling-{tenant,handles}-<id>/aes-v1.key
// (created on first generate, 0600) wrapping exactly like Transit (`vault:v1:<base64(nonce‖ct‖tag)>`), and the tenant
// HMAC key SECRETS_DIR/transit__guling-tenant-<id>/hmac-v1.key (HMAC-SHA256, `vault:v1:<base64>`). KEK version is 1.
import { createCipheriv, createDecipheriv, createHmac, createPrivateKey, createPublicKey, createSecretKey, randomBytes, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DbPassword, DbRole, DekPurpose, DekWrapper, SecretMount, SecretsFatalReason, SecretsHealth, SecretSource, TenantHmac, TransitKeys, TransitSignature, TransitSigner } from '@guling/core';
import { cryptoIntegrity, cryptoUnavailable, handlesKeyName, tenantKeyName } from '@guling/core';
import { FileKv, type KvStore } from './kv-store.ts';
import { SecretsUnavailableError, type EnvelopeKeys } from './openbao.ts';
import { kekName, TRANSIT_WRAPPED } from './transit-data-keys.ts';

const PATH = /^[A-Za-z0-9][A-Za-z0-9_.\-/]{0,200}$/;
const KEY = /^guling-[a-z0-9-]{1,80}$/;

/** A 32-byte key file, created (exclusively, 0600) when `create` and absent; cryptoUnavailable when missing or unreadable. */
function keyFile(dir: string, key: string, file: string, create: boolean): Buffer {
  const d = join(dir, `transit__${key}`);
  const f = join(d, file);
  try {
    if (create && !existsSync(f)) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
      const k = randomBytes(32);
      try {
        writeFileSync(f, k, { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
      } finally {
        k.fill(0);
      }
    }
    const k = readFileSync(f);
    if (k.length !== 32) {
      k.fill(0);
      throw new Error('key file is not 32 bytes');
    }
    return k;
  } catch {
    // The path names the tenant: only the category travels on.
    throw cryptoUnavailable(new SecretsUnavailableError('missing', `file transit:${file.split('-')[0]}`));
  }
}

/** File-backend DekWrapper (host development and unit tests only): the Transit wrapping format with KEK version 1. */
export class FileDekWrapper implements DekWrapper {
  readonly purpose: DekPurpose;
  private readonly dir: string;
  constructor(dir: string, purpose: DekPurpose) {
    if (purpose !== 'columns' && purpose !== 'handles') throw new Error('unknown DEK series');
    this.dir = dir;
    this.purpose = purpose;
  }

  private kek(tenantId: string, create: boolean): KeyObject {
    const raw = keyFile(this.dir, kekName(this.purpose, tenantId), 'aes-v1.key', create);
    try {
      return createSecretKey(raw);
    } finally {
      raw.fill(0);
    }
  }

  async generate(tenantId: string): Promise<{ plaintext: Buffer; wrapped: string; kekVersion: number }> {
    const kek = this.kek(tenantId, true);
    const plaintext = randomBytes(32);
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', kek, nonce);
    const ct = Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
    return { plaintext, wrapped: `vault:v1:${Buffer.concat([nonce, ct]).toString('base64')}`, kekVersion: 1 };
  }

  async unwrap(tenantId: string, wrapped: string): Promise<KeyObject> {
    kekName(this.purpose, tenantId);
    const m = typeof wrapped === 'string' ? TRANSIT_WRAPPED.exec(wrapped) : null;
    if (!m) throw cryptoIntegrity(new Error(`file decrypt (${this.purpose}): malformed wrapping`));
    // Like Transit: an unknown version or a failed authentication is a refused decrypt (400), not a format error.
    if (m[1] !== '1') throw cryptoUnavailable(new SecretsUnavailableError('missing', `file transit:${this.purpose}`));
    const kek = this.kek(tenantId, false);
    const blob = Buffer.from(m[2]!, 'base64');
    let raw: Buffer;
    try {
      if (blob.length < 12 + 16) throw new Error('short');
      const d = createDecipheriv('aes-256-gcm', kek, blob.subarray(0, 12));
      d.setAuthTag(blob.subarray(blob.length - 16));
      raw = Buffer.concat([d.update(blob.subarray(12, blob.length - 16)), d.final()]);
    } catch {
      throw cryptoUnavailable(new SecretsUnavailableError('denied', `file transit:${this.purpose}`));
    }
    try {
      if (raw.length !== 32) throw cryptoIntegrity(new Error(`file decrypt (${this.purpose}): not a 32-byte key`));
      return createSecretKey(raw);
    } finally {
      raw.fill(0);
    }
  }

  async minDecryptionVersion(tenantId: string): Promise<number> {
    kekName(this.purpose, tenantId);
    return 1;
  }
}

/** File-backend tenant HMAC: HMAC-SHA256 with a per-tenant file key, version 1. */
export class FileTenantHmac implements TenantHmac {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  async hmac(tenantId: string, data: Uint8Array): Promise<{ mac: Buffer; kekVersion: number }> {
    const raw = keyFile(this.dir, tenantKeyName(tenantId), 'hmac-v1.key', true);
    try {
      return { mac: createHmac('sha256', raw).update(data).digest(), kekVersion: 1 };
    } finally {
      raw.fill(0);
    }
  }
}

export class FileSecrets implements SecretSource, TransitSigner, TransitKeys, DbPassword, SecretsHealth, EnvelopeKeys {
  private readonly dir: string;
  private readonly wrappers = new Map<DekPurpose, DekWrapper>();
  private hmacImpl: TenantHmac | undefined;
  constructor(dir: string) {
    this.dir = dir;
  }

  dekWrapper(purpose: DekPurpose): DekWrapper {
    let w = this.wrappers.get(purpose);
    if (!w) this.wrappers.set(purpose, (w = new FileDekWrapper(this.dir, purpose)));
    return w;
  }

  tenantHmac(): TenantHmac {
    return (this.hmacImpl ??= new FileTenantHmac(this.dir));
  }

  /** Spec 021: the soft provider's entries as files (host development only). */
  softKv(): KvStore {
    return new FileKv(this.dir);
  }

  private file(...parts: string[]): string {
    const f = join(this.dir, ...parts);
    if (!existsSync(f)) throw new SecretsUnavailableError('missing', parts[0]!.split('__').slice(0, 2).join(':'));
    return f;
  }

  async read(mount: SecretMount, path: string, field: string): Promise<string> {
    if (!PATH.test(path) || path.includes('..') || !/^[A-Za-z0-9_-]+$/.test(field)) throw new SecretsUnavailableError('malformed', `${mount} path`);
    const v = readFileSync(this.file(`${mount}__${path.replaceAll('/', '__')}`, field), 'utf8').trim();
    if (v === '') throw new SecretsUnavailableError('missing', `${mount}:${path.split('/')[0]}`);
    return v;
  }

  /** Spec 044 AC4: whether a secret exists (file backend: any field file of the path). */
  async exists(mount: SecretMount, path: string): Promise<boolean> {
    if (!PATH.test(path) || path.includes('..')) throw new SecretsUnavailableError('malformed', `${mount} path`);
    return existsSync(join(this.dir, `${mount}__${path.replaceAll('/', '__')}`));
  }

  private versions(key: string): number[] {
    if (!KEY.test(key)) throw new SecretsUnavailableError('malformed', 'transit key');
    const dir = this.file(`transit__${key}`);
    return readdirSync(dir)
      .map((f) => /^v([1-9][0-9]*)\.pem$/.exec(f)?.[1])
      .filter((v): v is string => v !== undefined)
      .map(Number)
      .toSorted((a, b) => a - b);
  }

  async sign(key: string, data: Uint8Array, wanted?: number): Promise<TransitSignature> {
    const versions = this.versions(key);
    const version = wanted === undefined ? versions.at(-1) : versions.find((v) => v === wanted);
    if (version === undefined) throw new SecretsUnavailableError('missing', `transit:${key}`);
    const pk = createPrivateKey(readFileSync(join(this.dir, `transit__${key}`, `v${version}.pem`), 'utf8'));
    return { version, signature: sign(null, data, pk) };
  }

  async publicKeys(key: string): Promise<Map<number, Uint8Array>> {
    const out = new Map<number, Uint8Array>();
    for (const v of this.versions(key)) {
      const spki = createPublicKey(createPrivateKey(readFileSync(join(this.dir, `transit__${key}`, `v${v}.pem`), 'utf8'))).export({ type: 'spki', format: 'der' });
      out.set(v, spki.subarray(spki.length - 32));
    }
    if (out.size === 0) throw new SecretsUnavailableError('missing', `transit:${key}`);
    return out;
  }

  async createTenantKey(tenantId: string): Promise<void> {
    tenantKeyName(tenantId); // name check only: the KEK file is created on the first generate
  }

  async createHandlesKey(tenantId: string): Promise<void> {
    handlesKeyName(tenantId); // name check only: the KEK file is created on the first generate
  }

  async current(role: DbRole): Promise<string> {
    return readFileSync(this.file(`database__${role}`), 'utf8').trim();
  }
  async refresh(role: DbRole): Promise<string> {
    return this.current(role);
  }
  onFatal(_cb: (reason: SecretsFatalReason) => void): void {
    // Files never seal.
  }
}
