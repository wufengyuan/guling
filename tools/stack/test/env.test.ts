import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ensureEnv, parseEnv } from '../src/env.ts';

describe('REQ-OPS-001 本地部署密钥生成', () => {
  it('generates missing secrets with private file mode and keeps existing values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-env-'));
    const envPath = join(dir, '.env');
    writeFileSync(envPath, 'PG_OWNER_PASSWORD=keep-me\nPG_PORT=25432\n');
    let n = 0;
    const env = ensureEnv(envPath, () => `gen-${++n}`);
    expect(env.PG_OWNER_PASSWORD).toBe('keep-me');
    expect(env.PG_PORT).toBe('25432');
    expect(env.PG_APP_PASSWORD).toMatch(/^gen-/);
    expect(parseEnv(readFileSync(envPath, 'utf8')).PG_APP_PASSWORD).toBe(env.PG_APP_PASSWORD);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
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
  it('generates the audit key pair and the archiver connection string once and never overwrites them', async () => {
    const { ensureAuditKeys, ensureArchiverUrl, auditFingerprints, archiverPassword } = await import('../src/env.ts');
    const dir = mkdtempSync(join(tmpdir(), 'stack-audit-'));
    ensureAuditKeys(dir);
    ensureArchiverUrl(dir);
    const priv = readFileSync(join(dir, 'audit_signing_key'), 'utf8');
    const url = readFileSync(join(dir, 'database_url_archiver'), 'utf8');
    ensureAuditKeys(dir);
    ensureArchiverUrl(dir);
    expect(readFileSync(join(dir, 'audit_signing_key'), 'utf8')).toBe(priv);
    expect(readFileSync(join(dir, 'database_url_archiver'), 'utf8')).toBe(url);
    expect(url).toMatch(/^postgres:\/\/guling_archiver:[A-Za-z0-9_-]{32}@postgres:5432\/guling$/);
    expect(archiverPassword(dir)).toHaveLength(32);
    expect(auditFingerprints(dir)).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)]);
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
