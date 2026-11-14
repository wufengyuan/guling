import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeKeycloakRealm } from './keycloak-realm.ts';

/** Secrets generated once per machine and stored in deploy/compose/.env (gitignored). */
const SECRET_KEYS = ['PG_OWNER_PASSWORD', 'PG_APP_PASSWORD', 'VALKEY_PASSWORD', 'BAO_ROOT_TOKEN', 'S3_SECRET_KEY', 'GULING_TOKEN_SECRET', 'RUNTIME_HOST_SECRET', 'DEMO_ADMIN_PASSWORD'] as const;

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
  DEMO_TENANT_CODE: 'demo-hospital',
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
  const s3Path = join(dir, 's3.json');
  writeFileSync(s3Path, JSON.stringify(s3, null, 2), { mode: 0o600 });
  chmodSync(s3Path, 0o644); // read by the seaweedfs container user; directory is gitignored
  // Spec 016: the demo realm follows .env on every run (ports, client secret, passwords).
  writeKeycloakRealm(dir, env);
}
