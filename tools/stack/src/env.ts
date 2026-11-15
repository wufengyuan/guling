import { createHash, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeKeycloakRealm } from './keycloak-realm.ts';

/** Secrets generated once per machine and stored in deploy/compose/.env (gitignored). */
const SECRET_KEYS = ['PG_OWNER_PASSWORD', 'PG_APP_PASSWORD', 'VALKEY_PASSWORD', 'BAO_ROOT_TOKEN', 'S3_SECRET_KEY', 'GULING_TOKEN_SECRET', 'RUNTIME_HOST_SECRET', 'DEMO_ADMIN_PASSWORD', 'ARCHIVE_S3_SECRET_KEY'] as const;

/** Spec 016: 64 hex characters each, generated once into .env and never overwritten. */
export const SSO_HEX_KEYS = ['SSO_DEMO_PASSWORD', 'SSO_STRANGER_PASSWORD', 'OIDC_DEMO_CLIENT_SECRET', 'OIDC_STATE_KEY', 'OIDC_SUBJECT_KEY'] as const;

const DEFAULTS: Record<string, string> = {
  PG_PORT: '15432',
  VALKEY_PORT: '16379',
  S3_PORT: '18333',
  BAO_PORT: '18200',
  EDGE_PORT: '18080',
  // Keycloak's own origin on edge (spec 016, profile sso): http://localhost:${SSO_PORT}.
  SSO_PORT: '18081',
  S3_ACCESS_KEY: 'guling-local',
  // Spec 018: the archiver's own S3 identity (archive bucket only, no Admin).
  ARCHIVE_S3_ACCESS_KEY: 'guling-archiver',
  DEMO_TENANT_CODE: 'demo-hospital',
  // Spec 018 plaintext gate: the local stack acknowledges plaintext session payloads for the archiver (compose defaults
  // to production and an empty flag, i.e. refuse). Added to an existing .env that lacks them, like every default.
  ARCHIVER_NODE_ENV: 'development',
  GULING_ALLOW_PLAINTEXT_ARCHIVE: '1',
};

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return out;
}

export function randomSecret(): string {
  return randomBytes(24).toString('base64url');
}

/**
 * Ensures the env file exists and contains every required key. Missing secrets are generated;
 * existing values are never overwritten. Returns the merged values.
 */
export function ensureEnv(envPath: string, secret: () => string = randomSecret): Record<string, string> {
  const current = existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {};
  const merged: Record<string, string> = { ...DEFAULTS, ...current };
  for (const key of SECRET_KEYS) {
    merged[key] ??= secret();
  }
  // Entity-handle master key (spec 012): 32 bytes as hex, generated once and never overwritten — this file is its only
  // backup; a new key would make every existing handle unresolvable (the data plane refuses to start).
  merged.HANDLE_MASTER_KEY ??= randomBytes(32).toString('hex');
  // Instance-bound model credentials (spec 013): HMAC key shared by the server and the model gateway.
  merged.MODEL_TOKEN_KEY ??= randomBytes(32).toString('hex');
  // Spec 016 (profile sso): demo IdP passwords, the client secret, the state-cookie key and the subject HMAC key. The
  // subject key is effectively not rotatable (a new one means every SSO member re-binds): generated once, kept.
  for (const key of SSO_HEX_KEYS) merged[key] ??= randomBytes(32).toString('hex');
  const changed = Object.keys(merged).some((k) => current[k] !== merged[k]);
  if (changed) {
    mkdirSync(dirname(envPath), { recursive: true });
    const body = Object.entries(merged)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    writeFileSync(envPath, `# 由 pnpm stack:up 生成，勿提交\n${body}\n`, { mode: 0o600 });
  }
  // writeFileSync's mode only applies on creation; tighten pre-existing files too.
  if (existsSync(envPath)) chmodSync(envPath, 0o600);
  return merged;
}

/** Writes config files that must embed secrets into deploy/compose/.generated (gitignored). */
export function writeGenerated(composeDir: string, env: Record<string, string>): void {
  const dir = join(composeDir, '.generated');
  mkdirSync(dir, { recursive: true });
  const s3 = {
    identities: [
      {
        name: 'guling',
        credentials: [{ accessKey: env.S3_ACCESS_KEY, secretKey: env.S3_SECRET_KEY }],
        actions: ['Admin', 'Read', 'Write', 'List', 'Tagging'],
      },
      archiverIdentity(env),
    ],
  };
  // Secret files mounted by compose (`secrets:`). 0644 so the non-root container user can read them on Linux
  // bind mounts; the directory itself is 0700 (other host users cannot reach the files; the daemon mounts them as
  // root) and gitignored. Local development only: production uses OpenBao (step 4.3).
  const secrets = join(dir, 'secrets');
  mkdirSync(secrets, { recursive: true });
  // The shared host model key is gone (spec 013): remove a leftover copy.
  rmSync(join(secrets, 'host'), { recursive: true, force: true });
  chmodSync(secrets, 0o700);
  const files: Record<string, string> = {
    database_url_app: `postgres://guling_app:${encodeURIComponent(env.PG_APP_PASSWORD!)}@postgres:5432/guling`,
    database_url_owner: `postgres://guling_owner:${encodeURIComponent(env.PG_OWNER_PASSWORD!)}@postgres:5432/guling`,
    demo_admin_password: env.DEMO_ADMIN_PASSWORD!,
    runtime_host_secret: env.RUNTIME_HOST_SECRET!,
    handle_master_key: env.HANDLE_MASTER_KEY!,
    model_token_key: env.MODEL_TOKEN_KEY!,
    // Spec 016: mounted into server only (OIDC_PROVIDERS clientSecretFile, OIDC_STATE_KEY_FILE, OIDC_SUBJECT_KEY_FILE).
    oidc_client_secret: env.OIDC_DEMO_CLIENT_SECRET!,
    oidc_state_key: env.OIDC_STATE_KEY!,
    oidc_subject_key: env.OIDC_SUBJECT_KEY!,
    // Spec 018: mounted into the archiver only.
    archive_s3_secret_key: env.ARCHIVE_S3_SECRET_KEY!,
  };
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(secrets, name), value, { mode: 0o644 });
    chmodSync(join(secrets, name), 0o644);
  }
  // Ed25519 service-token keys (spec 010): generated once, kept across stack:up so running services agree.
  for (const who of ['server', 'data_plane']) {
    const priv = join(secrets, `${who}_signing_key`);
    if (existsSync(priv)) continue;
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    writeFileSync(priv, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o644 });
    writeFileSync(join(secrets, `${who}_public_key`), publicKey.export({ type: 'spki', format: 'pem' }).toString(), { mode: 0o644 });
  }
  ensureAuditKeys(secrets);
  ensureArchiverUrl(secrets);
  const s3Path = join(dir, 's3.json');
  writeFileSync(s3Path, JSON.stringify(s3, null, 2), { mode: 0o600 });
  chmodSync(s3Path, 0o644); // read by the seaweedfs container user; directory is gitignored
  // Spec 016: the demo realm follows .env on every run (ports, client secret, passwords).
  writeKeycloakRealm(dir, env);
}

export const ARCHIVE_BUCKET = 'guling-audit-archive';

/**
 * Spec 018 T001: the archiver's identity reads, writes and lists the archive bucket only, plus the three object-lock
 * actions a locked PUT and the probe need. Even so it can neither shorten a retention, delete a version, delete the
 * bucket nor suspend versioning (measured on 4.53). No Admin.
 */
export function archiverIdentity(env: Record<string, string>) {
  return {
    name: 'guling-archiver',
    credentials: [{ accessKey: env.ARCHIVE_S3_ACCESS_KEY ?? 'guling-archiver', secretKey: env.ARCHIVE_S3_SECRET_KEY }],
    actions: ['Read', 'Write', 'List', 'PutObjectRetention', 'GetObjectRetention', 'GetBucketObjectLockConfiguration'].map((a) => `${a}:${ARCHIVE_BUCKET}`),
  };
}

/** Audit checkpoint key pair (spec 018 AC12): generated once, never overwritten — the private key file is the only copy. */
export function ensureAuditKeys(secrets: string): void {
  const priv = join(secrets, 'audit_signing_key');
  const pub = join(secrets, 'audit_public_keys');
  if (existsSync(priv)) {
    if (!existsSync(pub)) writeFileSync(pub, createPublicKey(readFileSync(priv, 'utf8')).export({ type: 'spki', format: 'pem' }).toString(), { mode: 0o644 });
    return;
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(priv, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o644 });
  writeFileSync(pub, publicKey.export({ type: 'spki', format: 'pem' }).toString(), { mode: 0o644 });
}

/** SHA-256 fingerprints of the audit public keys (printed by stack:up, registered in the compliance register). */
export function auditFingerprints(secrets: string): string[] {
  const text = readFileSync(join(secrets, 'audit_public_keys'), 'utf8');
  return (text.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? []).map((pem) => createHash('sha256').update(createPublicKey(pem).export({ type: 'spki', format: 'der' })).digest('hex'));
}

/**
 * guling_archiver's connection string (spec 018): the password is generated once into this secret file only (no .env
 * key) and set in the database from a client-side SCRAM verifier while the role has none; never rewritten.
 */
export function ensureArchiverUrl(secrets: string): void {
  const file = join(secrets, 'database_url_archiver');
  if (existsSync(file)) return;
  writeFileSync(file, `postgres://guling_archiver:${randomBytes(24).toString('base64url')}@postgres:5432/guling`, { mode: 0o644 });
}

export function archiverPassword(secrets: string): string {
  return decodeURIComponent(new URL(readFileSync(join(secrets, 'database_url_archiver'), 'utf8').trim()).password);
}
