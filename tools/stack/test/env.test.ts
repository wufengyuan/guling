import { describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { APPROLE_FILES, ensureEnv, FORBIDDEN_ENV_KEYS, parseEnv, RETIRED_ENV_KEYS, writeGenerated } from '../src/env.ts';

describe('REQ-OPS-001 本地部署密钥生成', () => {
  it('generates missing secrets with private file mode and keeps existing values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-env-'));
    const envPath = join(dir, '.env');
    writeFileSync(envPath, 'PG_OWNER_PASSWORD=keep-me\nPG_PORT=25432\n');
    let n = 0;
    const env = ensureEnv(envPath, () => `gen-${++n}`);
    expect(env.PG_OWNER_PASSWORD).toBe('keep-me');
    expect(env.PG_PORT).toBe('25432');
    expect(env.VALKEY_PASSWORD).toMatch(/^gen-/);
    expect(parseEnv(readFileSync(envPath, 'utf8')).VALKEY_PASSWORD).toBe(env.VALKEY_PASSWORD);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
  });

  it('NFR-PRIV-001 环境文件不得设置 GULING_TEST_RECORDER（规格 023 AC18，按 compose 调用决定）', () => {
    expect(FORBIDDEN_ENV_KEYS).toContain('GULING_TEST_RECORDER');
    const dir = mkdtempSync(join(tmpdir(), 'stack-env-'));
    const envPath = join(dir, '.env');
    writeFileSync(envPath, 'PG_PORT=25432\nGULING_TEST_RECORDER=isolation\n');
    expect(() => ensureEnv(envPath)).toThrow(/GULING_TEST_RECORDER must not be set/);
  });

  it('is idempotent once all keys exist', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-env-'));
    const envPath = join(dir, '.env');
    const first = ensureEnv(envPath);
    const second = ensureEnv(envPath, () => 'should-not-be-used');
    expect(second).toEqual(first);
  });

  it('REQ-DP-004 generates the entity-handle master key once as 64 hex characters and never overwrites it (spec 012)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-env-'));
    const envPath = join(dir, '.env');
    const first = ensureEnv(envPath);
    expect(first.HANDLE_MASTER_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(ensureEnv(envPath).HANDLE_MASTER_KEY).toBe(first.HANDLE_MASTER_KEY);
  });
});

describe('REQ-AUD-003 审计签名密钥、archiver 连接串与 S3 身份（规格 018 AC12）', () => {
  it('legacy audit public keys come from the spec 018 files when present, else none', async () => {
    const { legacyAuditPublicKeys, auditFingerprints } = await import('../src/env.ts');
    const dir = mkdtempSync(join(tmpdir(), 'stack-audit-'));
    expect(legacyAuditPublicKeys(dir)).toBeUndefined();
    const { generateKeyPairSync } = await import('node:crypto');
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(join(dir, 'audit_signing_key'), privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    const pub = legacyAuditPublicKeys(dir)!;
    expect(pub).toContain('BEGIN PUBLIC KEY');
    expect(auditFingerprints(pub)).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
  });

  it('the archiver S3 identity is limited to the archive bucket and has no Admin', async () => {
    const { archiverIdentity } = await import('../src/env.ts');
    const id = archiverIdentity({ ARCHIVE_S3_ACCESS_KEY: 'guling-archiver', ARCHIVE_S3_SECRET_KEY: 'synthetic' });
    expect(id.actions.every((a) => a.endsWith(':guling-audit-archive'))).toBe(true);
    expect(id.actions.some((a) => a.startsWith('Admin'))).toBe(false);
    expect(id.actions).toEqual(expect.arrayContaining(['Read:guling-audit-archive', 'Write:guling-audit-archive', 'List:guling-audit-archive']));
  });

  it('generates the archiver S3 secret into .env once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-env-'));
    const first = ensureEnv(join(dir, '.env'));
    expect(first.ARCHIVE_S3_SECRET_KEY).toBeTruthy();
    expect(first.ARCHIVE_S3_ACCESS_KEY).toBe('guling-archiver');
    expect(ensureEnv(join(dir, '.env')).ARCHIVE_S3_SECRET_KEY).toBe(first.ARCHIVE_S3_SECRET_KEY);
  });
});

describe('REQ-AUD-003 明文闸门的本地确认（安全审查 L1）', () => {
  it('writes ARCHIVER_NODE_ENV=development and GULING_ALLOW_PLAINTEXT_ARCHIVE=1 into a new .env and appends them to an existing one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-env-'));
    const fresh = ensureEnv(join(dir, '.env'));
    expect(fresh).toMatchObject({ ARCHIVER_NODE_ENV: 'development', GULING_ALLOW_PLAINTEXT_ARCHIVE: '1' });
    const old = join(dir, 'old.env');
    writeFileSync(old, 'PG_OWNER_PASSWORD=keep-me\n');
    ensureEnv(old);
    const written = parseEnv(readFileSync(old, 'utf8'));
    expect(written).toMatchObject({ PG_OWNER_PASSWORD: 'keep-me', ARCHIVER_NODE_ENV: 'development', GULING_ALLOW_PLAINTEXT_ARCHIVE: '1' });
    // An operator's explicit choice is kept.
    writeFileSync(old, 'ARCHIVER_NODE_ENV=production\nGULING_ALLOW_PLAINTEXT_ARCHIVE=\n');
    expect(ensureEnv(old)).toMatchObject({ ARCHIVER_NODE_ENV: 'production', GULING_ALLOW_PLAINTEXT_ARCHIVE: '' });
  });
});

describe('REQ-OPS-004 本地托管副本与已迁移项（规格 019 AC4）', () => {
  it('a new .env no longer gets the retired keys', () => {
    const env = ensureEnv(join(mkdtempSync(join(tmpdir(), 'stack-env-')), '.env'));
    for (const k of RETIRED_ENV_KEYS) expect(env[k], k).toBeUndefined();
  });

  it('an existing .env keeps retired values (local custody copy; they no longer work anywhere)', () => {
    const envPath = join(mkdtempSync(join(tmpdir(), 'stack-env-')), '.env');
    writeFileSync(envPath, 'PG_APP_PASSWORD=old-synthetic\nMODEL_TOKEN_KEY=00\n');
    expect(ensureEnv(envPath)).toMatchObject({ PG_APP_PASSWORD: 'old-synthetic', MODEL_TOKEN_KEY: '00' });
  });

  it('writeGenerated does not rewrite migrated items, keeps their custody copies, removes retired files and writes placeholders', () => {
    const compose = mkdtempSync(join(tmpdir(), 'stack-gen-'));
    const env = ensureEnv(join(compose, '.env'));
    writeGenerated(compose, env);
    const secrets = join(compose, '.generated/secrets');
    expect(statSync(secrets).mode & 0o777).toBe(0o700);
    for (const f of ['handle_master_key', 'model_token_key', 'database_url_app', 'oidc_client_secret', 'oidc_state_key', 'oidc_subject_key', 'archive_s3_secret_key', 'audit_signing_key', 'database_url_archiver']) expect(existsSync(join(secrets, f)), f).toBe(false);
    for (const f of APPROLE_FILES) expect(readFileSync(join(secrets, f), 'utf8'), f).toBe('');
    const key = readFileSync(join(secrets, 'server_signing_key'), 'utf8');
    // A custody copy from an earlier version stays as it is; a retired file goes.
    writeFileSync(join(secrets, 'oidc_state_key'), 'custody-copy');
    writeFileSync(join(secrets, 'model_token_key'), 'retired');
    writeFileSync(join(secrets, 'server_approle_secret_id'), 'issued');
    writeGenerated(compose, env);
    expect(readFileSync(join(secrets, 'server_signing_key'), 'utf8')).toBe(key);
    expect(readFileSync(join(secrets, 'oidc_state_key'), 'utf8')).toBe('custody-copy');
    expect(existsSync(join(secrets, 'model_token_key'))).toBe(false);
    expect(readFileSync(join(secrets, 'server_approle_secret_id'), 'utf8')).toBe('issued');
    expect(readFileSync(join(secrets, 'pg_owner_password'), 'utf8')).toBe(env.PG_OWNER_PASSWORD);
  });

  it('every directory under .generated is 0700 and every file 0600, fixing existing ones (security review I1)', () => {
    const compose = mkdtempSync(join(tmpdir(), 'stack-perm-'));
    const env = ensureEnv(join(compose, '.env'));
    writeGenerated(compose, env);
    const loose = join(compose, '.generated/secrets/server_approle_secret_id');
    chmodSync(loose, 0o644);
    chmodSync(join(compose, '.generated/seaweedfs'), 0o755);
    writeGenerated(compose, env);
    const walk = (d: string): void => {
      expect(statSync(d).mode & 0o777, d).toBe(0o700);
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(d, e.name));
        else expect(statSync(join(d, e.name)).mode & 0o777, e.name).toBe(/^data_runner_t[12]_approle_secret_id$/.test(e.name) ? 0o400 : 0o600);
      }
    };
    walk(join(compose, '.generated'));
  });
});

