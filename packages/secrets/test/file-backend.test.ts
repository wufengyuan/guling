// Spec 019 AC13 (NFR-SEC-003): the file backend only with NODE_ENV exactly development / test (unset = production) and
// GULING_ALLOW_FILE_SECRETS=1;
// the default backend is OpenBao, over https only.
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ed25519FromRaw, FileSecrets, parseSecretsConfig, SecretsConfigError } from '../src/index.ts';

const files = (f: string) => (f === 'ca' ? '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----' : 'v');
const fileEnv = { SECRETS_BACKEND: 'file', GULING_ALLOW_FILE_SECRETS: '1', SECRETS_DIR: '/tmp/x', NODE_ENV: 'development' };

describe('NFR-SEC-003 文件后端：生产拒绝、非生产须显式开启、默认 openbao（规格 019 AC13）', () => {
  it('defaults to openbao and requires its settings', () => {
    expect(() => parseSecretsConfig({})).toThrow(/OPENBAO_ADDR is required/);
  });

  it.each([undefined, '', 'production', 'Development', 'dev', 'staging', ' test'])('refuses the file backend unless NODE_ENV is exactly development / test (NODE_ENV %j counts as production)', (v) => {
    const { NODE_ENV: _drop, ...rest } = fileEnv;
    expect(() => parseSecretsConfig({ ...rest, ...(v === undefined ? {} : { NODE_ENV: v }) })).toThrow(/NODE_ENV=development or test/);
  });

  it.each([undefined, '0', 'true', 'yes', ' 1'])('refuses the file backend when GULING_ALLOW_FILE_SECRETS is %j', (v) => {
    expect(() => parseSecretsConfig({ SECRETS_BACKEND: 'file', SECRETS_DIR: '/tmp/x', NODE_ENV: 'development', ...(v === undefined ? {} : { GULING_ALLOW_FILE_SECRETS: v }) })).toThrow(SecretsConfigError);
  });

  it.each(['development', 'test'])('accepts the file backend with NODE_ENV=%s and the explicit flag', (v) => {
    expect(parseSecretsConfig({ ...fileEnv, NODE_ENV: v })).toEqual({ backend: 'file', dir: '/tmp/x', maxStalenessSeconds: 300 });
  });

  it('refuses unknown backends and non-https OpenBao addresses', () => {
    expect(() => parseSecretsConfig({ SECRETS_BACKEND: 'vault' })).toThrow(SecretsConfigError);
    const base = { OPENBAO_CA_FILE: 'ca', OPENBAO_ROLE_ID_FILE: 'r', OPENBAO_SECRET_ID_FILE: 's' };
    expect(() => parseSecretsConfig({ ...base, OPENBAO_ADDR: 'http://172.30.10.73:8200' }, files)).toThrow(/https/);
    expect(() => parseSecretsConfig({ ...base, OPENBAO_ADDR: 'https://172.30.10.73:8200/v1' }, files)).toThrow(/https/);
    expect(parseSecretsConfig({ ...base, OPENBAO_ADDR: 'https://172.30.10.73:8200' }, files)).toMatchObject({ backend: 'openbao', addr: 'https://172.30.10.73:8200' });
  });

  it('reads the documented layout and signs like Transit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'guling-file-secrets-'));
    mkdirSync(join(dir, 'platform__server__oidc-keys'));
    writeFileSync(join(dir, 'platform__server__oidc-keys', 'stateKey'), 'synthetic-state-key\n');
    mkdirSync(join(dir, 'transit__guling-model-token'));
    writeFileSync(join(dir, 'transit__guling-model-token', 'v1.pem'), generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    writeFileSync(join(dir, 'database__guling-app'), 'synthetic-db-password');
    const f = new FileSecrets(dir);
    expect(await f.read('platform', 'server/oidc-keys', 'stateKey')).toBe('synthetic-state-key');
    await expect(f.read('platform', 'server/none', 'x')).rejects.toMatchObject({ category: 'missing' });
    const s = await f.sign('guling-model-token', Buffer.from('m'));
    expect(verify(null, Buffer.from('m'), ed25519FromRaw((await f.publicKeys('guling-model-token')).get(s.version)!), s.signature)).toBe(true);
    expect(await f.current('guling-app')).toBe('synthetic-db-password');
  });
});
