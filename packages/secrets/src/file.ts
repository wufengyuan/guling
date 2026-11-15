// File backend (spec 019 AC13): host-mode development and unit tests only — refused in production, needs
// GULING_ALLOW_FILE_SECRETS=1 elsewhere (config.ts). Layout: SECRETS_DIR/<mount>__<path with / → __>/<field>; Transit keys
// as SECRETS_DIR/transit__<key>/v<N>.pem (Ed25519 PKCS#8); database passwords as SECRETS_DIR/database__<role>.
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DbPassword, DbRole, SecretMount, SecretsFatalReason, SecretsHealth, SecretSource, TransitKeys, TransitSignature, TransitSigner } from '@guling/core';
import { tenantKeyName } from '@guling/core';
import { SecretsUnavailableError } from './openbao.ts';

const PATH = /^[A-Za-z0-9][A-Za-z0-9_.\-/]{0,200}$/;
const KEY = /^guling-[a-z0-9-]{1,80}$/;

export class FileSecrets implements SecretSource, TransitSigner, TransitKeys, DbPassword, SecretsHealth {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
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
    tenantKeyName(tenantId); // name check only: the file backend has no data-key use before step 4.3b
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
