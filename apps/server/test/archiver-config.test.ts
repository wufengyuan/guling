// Spec 018 AC4 / AC5 (T008): the archiver's startup configuration and the plaintext gate (4.3b review item 3).
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { plaintextGate, validateArchiverConfig, type ArchiverSecrets } from '../src/archive/config.ts';

const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { priv: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), pub: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
};
const audit = pair();
const server = pair();
const dataPlane = pair();
const secrets = (over: Partial<ArchiverSecrets> = {}): ArchiverSecrets => ({
  auditPublicKeys: audit.pub,
  serverPublicKey: server.pub,
  dataPlanePublicKey: dataPlane.pub,
  s3SecretKey: 'synthetic-s3-secret\n',
  signer: { privatePem: audit.priv },
  ...over,
});
const env = {
  DATABASE_URL: 'postgres://guling_archiver@172.30.10.70:5432/guling',
  ARCHIVE_S3_ACCESS_KEY: 'guling-archiver',
  ARCHIVE_S3_ENDPOINT: 'http://172.30.50.10:8333',
  GULING_ALLOW_INSECURE_S3: '1',
  GULING_ALLOW_PLAINTEXT_ARCHIVE: '1',
  NODE_ENV: 'development',
} as Record<string, string | undefined>;
const check = (overrides: Record<string, string | undefined>, s: ArchiverSecrets = secrets()) => validateArchiverConfig({ ...env, ...overrides }, s);

describe('REQ-AUD-003 / NFR-SEC-005 archiver 启动配置（规格 018 AC4、AC5）', () => {
  it('accepts the local compose configuration with defaults', () => {
    const r = check({});
    expect(r).toMatchObject({ ok: true, config: { retentionDays: 186, maxLagDays: 3, intervalMinutes: 60, heartbeatFile: '/tmp/guling-archiver-heartbeat', s3: { bucket: 'guling-audit-archive', region: 'us-east-1', secretKey: 'synthetic-s3-secret' }, allowPlaintext: true } });
    if (r.ok) expect([...r.config.publicKeysPem.keys()]).toEqual([r.config.signer.kid]);
  });

  it('spec 019: the spec 018 secret files are retired; the database URL carries no password; empty secrets stop it', () => {
    for (const name of ['DATABASE_URL_ARCHIVER_FILE', 'AUDIT_SIGNING_KEY_FILE', 'ARCHIVE_S3_SECRET_KEY_FILE', 'AUDIT_PUBLIC_KEYS_FILE', 'SERVER_PUBLIC_KEY_FILE', 'DATA_PLANE_PUBLIC_KEY_FILE']) expect(check({ [name]: '/s/x' })).toMatchObject({ ok: false, error: expect.stringContaining('retired') });
    expect(check({ DATABASE_URL: 'postgres://guling_archiver:synthetic@postgres:5432/guling' })).toMatchObject({ ok: false, error: expect.stringContaining('no password') });
    expect(check({ DATABASE_URL: 'postgres://guling_app@postgres:5432/guling' }).ok).toBe(false);
    expect(check({}, secrets({ s3SecretKey: ' \n' }))).toMatchObject({ ok: false, error: 'S3 secret key is empty' });
  });

  it('the signing key must pair with the bundle and differ from the server and data-plane service-token keys', () => {
    expect(check({}, secrets({ auditPublicKeys: dataPlane.pub }))).toMatchObject({ ok: false, error: expect.stringContaining('refused') });
    expect(check({}, secrets({ signer: { privatePem: server.priv }, auditPublicKeys: server.pub }))).toMatchObject({ ok: false, error: expect.stringContaining('service-token') });
  });

  it('plain http needs GULING_ALLOW_INSECURE_S3=1; other values and URLs with credentials are refused', () => {
    expect(check({ GULING_ALLOW_INSECURE_S3: undefined }).ok).toBe(false);
    expect(check({ GULING_ALLOW_INSECURE_S3: 'true' })).toMatchObject({ ok: false, error: 'GULING_ALLOW_INSECURE_S3 accepts only 1' });
    expect(check({ GULING_ALLOW_INSECURE_S3: undefined, ARCHIVE_S3_ENDPOINT: 'https://s3.hospital.example' }).ok).toBe(true);
    expect(check({ ARCHIVE_S3_ENDPOINT: 'http://u:p@172.30.50.10:8333' }).ok).toBe(false);
  });

  it('retention at least 186 days; lag 1–30; interval 5–1440', () => {
    expect(check({ AUDIT_ARCHIVE_RETENTION_DAYS: '185' }).ok).toBe(false);
    expect(check({ AUDIT_ARCHIVE_RETENTION_DAYS: '400' })).toMatchObject({ ok: true, config: { retentionDays: 400 } });
    expect(check({ AUDIT_ARCHIVE_MAX_LAG_DAYS: '31' }).ok).toBe(false);
    expect(check({ AUDIT_ARCHIVE_MAX_LAG_DAYS: '0' }).ok).toBe(false);
    expect(check({ ARCHIVE_INTERVAL_MINUTES: '4' }).ok).toBe(false);
  });
});

const start = (overrides: Record<string, string | undefined>, plaintextColumn = true) => {
  const r = check(overrides);
  return r.ok ? plaintextGate(plaintextColumn, r.config.allowPlaintext) : { ok: false as const, refused: r.error };
};

describe('REQ-AUD-003 / NFR-SEC-005 明文会话载荷闸门（4.3b 审查第 3 条；规格 020 安全审查）', () => {

  it('no flag: refused with a fatal archive.backfill-pending while the plaintext column exists (any NODE_ENV)', () => {
    for (const NODE_ENV of [undefined, 'development', 'production']) {
      expect(start({ GULING_ALLOW_PLAINTEXT_ARCHIVE: undefined, NODE_ENV })).toEqual({ ok: false, event: expect.objectContaining({ level: 'fatal', event: 'archive.backfill-pending' }) });
    }
    // Without the plaintext column there is nothing to wait for.
    expect(start({ GULING_ALLOW_PLAINTEXT_ARCHIVE: undefined }, false)).toEqual({ ok: true });
  });

  it('NODE_ENV unset plus the flag counts as production: refused', () => {
    expect(start({ GULING_ALLOW_PLAINTEXT_ARCHIVE: '1', NODE_ENV: undefined })).toMatchObject({ ok: false, refused: expect.stringContaining('refused in production') });
    expect(start({ GULING_ALLOW_PLAINTEXT_ARCHIVE: '1', NODE_ENV: 'staging' })).toMatchObject({ ok: false, refused: expect.stringContaining('refused in production') });
  });

  it('development (or test) plus the flag starts', () => {
    expect(start({ GULING_ALLOW_PLAINTEXT_ARCHIVE: '1', NODE_ENV: 'development' })).toEqual({ ok: true });
    expect(start({ GULING_ALLOW_PLAINTEXT_ARCHIVE: '1', NODE_ENV: 'test' })).toEqual({ ok: true });
  });

  it('production plus the flag is refused, and any value other than 1 is refused', () => {
    expect(start({ GULING_ALLOW_PLAINTEXT_ARCHIVE: '1', NODE_ENV: 'production' })).toMatchObject({ ok: false, refused: expect.stringContaining('refused in production') });
    expect(start({ GULING_ALLOW_PLAINTEXT_ARCHIVE: 'yes' })).toMatchObject({ ok: false, refused: 'GULING_ALLOW_PLAINTEXT_ARCHIVE accepts only 1' });
  });
});
