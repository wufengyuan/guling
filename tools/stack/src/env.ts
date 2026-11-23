import { createHash, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeKeycloakRealm } from './keycloak-realm.ts';
import { CONNECTOR_LAKE_APPROLE_FILES, LAKE_SECRET_KEYS, lakeSecretFiles } from './lake-secrets.ts';

/**
 * Secrets generated once per machine and stored in deploy/compose/.env (gitignored): the local custody copy and the
 * first seeding source of OpenBao (spec 019). Retired and never generated for a new .env: PG_APP_PASSWORD (guling_app is
 * an OpenBao static role), MODEL_TOKEN_KEY (Transit Ed25519), BAO_ROOT_TOKEN (no dev mode), GULING_TOKEN_SECRET (unused).
 * An existing .env keeps such values (they no longer work anywhere).
 */
// RUNTIME_HOST_SECRET_NP: the non-production runtime host (spec 038 design 8), different from RUNTIME_HOST_SECRET.
// Spec 039: one secret per personal host (p1, p2, the red-team prt) and the Valkey `stamp` user's password.
const SECRET_KEYS = ['PG_OWNER_PASSWORD', 'VALKEY_PASSWORD', 'S3_SECRET_KEY', 'RUNTIME_HOST_SECRET', 'RUNTIME_HOST_SECRET_NP', 'RUNTIME_HOST_SECRET_EXEC', 'DEMO_ADMIN_PASSWORD', 'ARCHIVE_S3_SECRET_KEY', 'RUNTIME_HOST_SECRET_P1', 'RUNTIME_HOST_SECRET_P2', 'RUNTIME_HOST_SECRET_PRT', 'VALKEY_STAMP_PASSWORD', 'VALKEY_PKGSTAMP_PASSWORD', 'PG_PKGSRC_PASSWORD', 'RUNTIME_HOST_SECRET_PI', 'MARKET_PATH_HMAC_KEY', 'RUNTIME_HOST_SECRET_PN1', 'VALKEY_DGATE_PASSWORD', 'SYNTH_PG_RO_PASSWORD', 'SYNTH_FHIR_TOKEN', 'DEMO2_ADMIN_PASSWORD', 'SYNTH_PG_RO_PASSWORD_D2', 'SYNTH_FHIR_TOKEN_D2', ...LAKE_SECRET_KEYS] as const;
export const RETIRED_ENV_KEYS = ['PG_APP_PASSWORD', 'MODEL_TOKEN_KEY', 'BAO_ROOT_TOKEN', 'GULING_TOKEN_SECRET'] as const;

/** Spec 016: 64 hex characters each, generated once into .env and never overwritten. */
export const SSO_HEX_KEYS = ['SSO_DEMO_PASSWORD', 'SSO_STRANGER_PASSWORD', 'OIDC_DEMO_CLIENT_SECRET', 'OIDC_STATE_KEY', 'OIDC_SUBJECT_KEY'] as const;

const DEFAULTS: Record<string, string> = {
  PG_PORT: '15432',
  VALKEY_PORT: '16379',
  S3_PORT: '18333',
  EDGE_PORT: '18080',
  // Keycloak's own origin on edge (spec 016, profile sso): http://localhost:${SSO_PORT}.
  SSO_PORT: '18081',
  S3_ACCESS_KEY: 'guling-local',
  // Spec 018: the archiver's own S3 identity (archive bucket only, no Admin).
  ARCHIVE_S3_ACCESS_KEY: 'guling-archiver',
  DEMO_TENANT_CODE: 'demo-hospital',
  // Prototype P0-2: the second demo tenant (its own data runner data-runner-t2; a pure tenant administrator `admin`).
  DEMO2_TENANT_CODE: 'demo-clinic',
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
/** Keys the env file must never set: they are decided per compose call (spec 023 AC18: the leak run's recorders). */
export const FORBIDDEN_ENV_KEYS = ['GULING_TEST_RECORDER'] as const;

export function ensureEnv(envPath: string, secret: () => string = randomSecret): Record<string, string> {
  const current = existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {};
  for (const key of FORBIDDEN_ENV_KEYS) if (Object.hasOwn(current, key)) throw new Error(`${key} must not be set in the env file (it is decided per compose call from COMPOSE_PROFILES)`);
  const merged: Record<string, string> = { ...DEFAULTS, ...current };
  for (const key of SECRET_KEYS) {
    merged[key] ??= secret();
  }
  // Entity-handle master key (spec 012): 32 bytes as hex, generated once and never overwritten — this file is its only
  // backup; a new key would make every existing handle unresolvable (the data plane refuses to start).
  merged.HANDLE_MASTER_KEY ??= randomBytes(32).toString('hex');
  // Spec 016 (profile sso): demo IdP passwords, the client secret, the state-cookie key and the subject HMAC key. The
  // subject key is effectively not rotatable (a new one means every SSO member re-binds): generated once, kept.
  for (const key of SSO_HEX_KEYS) merged[key] ??= randomBytes(32).toString('hex');
  // Spec 022 (N1): the deployment canary seed of the supervisor, seeded into OpenBao (platform/model-gateway/canary-seed)
  // and shared with the local stack's scripted supervisor (sim-model) only. Generated once, kept.
  merged.SUPERVISOR_CANARY_SEED ??= randomBytes(32).toString('hex');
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

/**
 * Spec 044: a non-secret value discovered at start (the demo tenant the data runner is pinned to, the generated
 * DATA_ALWAYS_DENY) persisted in the env file compose interpolates, so later compose calls see the same value.
 */
export function setEnvValue(envPath: string, key: string, value: string): void {
  if (!/^[A-Z][A-Z0-9_]*$/.test(key) || /[\n\r]/.test(value)) throw new Error('invalid env entry');
  const current = existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {};
  if (current[key] === value) return;
  const merged = { ...current, [key]: value };
  writeFileSync(envPath, `# 由 pnpm stack:up 生成，勿提交\n${Object.entries(merged).map(([k, v]) => `${k}=${v}`).join('\n')}\n`, { mode: 0o600 });
  chmodSync(envPath, 0o600);
}

/** Writes config files that must embed secrets into deploy/compose/.generated (gitignored). */
export function writeGenerated(composeDir: string, env: Record<string, string>): void {
  const dir = join(composeDir, '.generated');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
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
  // Secret files mounted by compose (`secrets:`): 0600 in 0700 directories (security review I1), gitignored. Spec 019: only what no OpenBao client can fetch is written here — the owner password (postgres init,
  // migrate), the demo admin password, the runtime host secret (runtime-dsh has no route to OpenBao) and the public
  // service-token keys. Files of migrated secrets that an earlier run wrote stay as local custody copies: never rewritten,
  // never mounted. Retired files (no longer valid anywhere) are removed.
  const secrets = join(dir, 'secrets');
  mkdirSync(secrets, { recursive: true });
  // The shared host model key is gone (spec 013): remove a leftover copy.
  rmSync(join(secrets, 'host'), { recursive: true, force: true });
  chmodSync(secrets, 0o700);
  for (const retired of RETIRED_FILES) rmSync(join(secrets, retired), { force: true });
  const files: Record<string, string> = {
    pg_owner_password: env.PG_OWNER_PASSWORD!,
    database_url_owner: `postgres://guling_owner:${encodeURIComponent(env.PG_OWNER_PASSWORD!)}@postgres:5432/guling`,
    demo_admin_password: env.DEMO_ADMIN_PASSWORD!,
    demo2_admin_password: env.DEMO2_ADMIN_PASSWORD!,
    runtime_host_secret: env.RUNTIME_HOST_SECRET!,
    runtime_host_secret_np: env.RUNTIME_HOST_SECRET_NP!,
    // Spec 024: the executor host's own secret (OpenBao platform/server/runtime-host-exec).
    runtime_host_secret_exec: env.RUNTIME_HOST_SECRET_EXEC!,
    runtime_host_secret_p1: env.RUNTIME_HOST_SECRET_P1!,
    runtime_host_secret_p2: env.RUNTIME_HOST_SECRET_P2!,
    runtime_host_secret_prt: env.RUNTIME_HOST_SECRET_PRT!,
    // Spec 041: the intake host's own secret (the path HMAC key goes only to OpenBao, platform/server/market-path-hmac).
    runtime_host_secret_pi: env.RUNTIME_HOST_SECRET_PI!,
    // Spec 043: the non-production personal host's own secret (OpenBao platform/server/runtime-host-pn/runtime-dsh-pn1).
    runtime_host_secret_pn1: env.RUNTIME_HOST_SECRET_PN1!,
    valkey_stamp_password: env.VALKEY_STAMP_PASSWORD!,
    // Spec 040 design 5.1: the package source's own Valkey user and database role (development form; the role's password is
    // set from a SCRAM verifier by stack:up after the migrations).
    valkey_pkgstamp_password: env.VALKEY_PKGSTAMP_PASSWORD!,
    database_url_pkgsrc: `postgres://guling_pkgsrc:${encodeURIComponent(env.PG_PKGSRC_PASSWORD!)}@172.30.10.70:5432/guling`,
    // Spec 044: the data gateway's Valkey user (rate limit and denial throttle, keys dg:*) and the synthetic data sources'
    // own credentials (also written to OpenBao kv/guling/data-sources/<demo tenant>/*; only the data runner reads those).
    valkey_dgate_password: env.VALKEY_DGATE_PASSWORD!,
    synth_pg_ro_password: env.SYNTH_PG_RO_PASSWORD!,
    synth_fhir_token: env.SYNTH_FHIR_TOKEN!,
    // Prototype P0-2: the second demo tenant's synthetic sources have their own credentials.
    synth_pg_ro_password_d2: env.SYNTH_PG_RO_PASSWORD_D2!,
    synth_fhir_token_d2: env.SYNTH_FHIR_TOKEN_D2!,
    // Spec 027: the synthetic lake's owner and role passwords (lake-synthetic's init; the role passwords also go to OpenBao
    // platform/connector-lake/sources/<source>, which only connector-lake reads).
    ...lakeSecretFiles(env),
    // Spec 022: the scripted supervisor's canary seed for sim-model (a file, never an environment variable: NFR-SEC-002).
    supervisor_canary_seed: env.SUPERVISOR_CANARY_SEED!,
  };
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(secrets, name), value, { mode: 0o600 });
    chmodSync(join(secrets, name), 0o600);
  }
  // Ed25519 service-token keys (spec 010): generated once on a new machine as the seed of `platform/` (the private keys'
  // only host copy, local custody), never rewritten. The public keys are public (the connector mounts one).
  for (const who of ['server', 'data_plane']) {
    const priv = join(secrets, `${who}_signing_key`);
    if (existsSync(priv)) {
      if (!existsSync(join(secrets, `${who}_public_key`))) writeFileSync(join(secrets, `${who}_public_key`), createPublicKey(readFileSync(priv, 'utf8')).export({ type: 'spki', format: 'pem' }).toString(), { mode: 0o600 });
      continue;
    }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    writeFileSync(priv, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 });
    writeFileSync(join(secrets, `${who}_public_key`), publicKey.export({ type: 'spki', format: 'pem' }).toString(), { mode: 0o600 });
  }
  // Spec 021 AC11: the data plane's SM2 service-token public key for connectors under sm (public; pnpm stack:up writes it
  // from OpenBao after secrets:init-sm). A placeholder keeps the compose secret mountable on intl stacks.
  if (!existsSync(join(secrets, 'data_plane_sm2_public_key'))) writeFileSync(join(secrets, 'data_plane_sm2_public_key'), 'none\n', { mode: 0o600 });
  // Compose validates every secret file: the AppRole bootstrap files and the OpenBao CA exist (empty until the OpenBao
  // bootstrap writes them — an empty file means the service refuses to start).
  for (const name of [...APPROLE_FILES, ...DATA_RUNNER_APPROLE_FILES, ...CONNECTOR_LAKE_APPROLE_FILES]) if (!existsSync(join(secrets, name))) writeFileSync(join(secrets, name), '', { mode: 0o600 });
  // SeaweedFS (spec 019 AC12): the bootstrap renders security.toml and the gRPC certificates; placeholders keep the bind
  // mounts valid before the first bootstrap (seaweedfs starts only after it).
  const seaweed = join(dir, 'seaweedfs');
  mkdirSync(join(seaweed, 'tls'), { recursive: true });
  if (!existsSync(join(seaweed, 'security.toml'))) writeFileSync(join(seaweed, 'security.toml'), '', { mode: 0o600 });
  const s3Path = join(dir, 's3.json');
  writeFileSync(s3Path, JSON.stringify(s3, null, 2), { mode: 0o600 });
  chmodSync(s3Path, 0o600);
  // Spec 016: the demo realm follows .env on every run (ports, client secret, passwords).
  writeKeycloakRealm(dir, env);
  restrictGenerated(dir);
}

/**
 * `.generated/` holds local custody copies and bootstrap files (spec 019 security review I1): every directory 0700,
 * every file 0600, existing ones included. Docker Desktop presents bind mounts to the container's user regardless of
 * the host owner; on a Linux host, compose `secrets` then need the container user's uid (4.6 production deployment).
 */
export function restrictGenerated(dir: string): void {
  if (!existsSync(dir)) return;
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    // Spec 038: plugin runner keys have their own rule (0700 directory, 0444 files; plugin-runner-keys.ts).
    if (entry.isDirectory() && entry.name === 'plugin-runner' && p.endsWith(join('.generated', 'plugin-runner'))) continue;
    // Spec 044: the data TLS directory (0700) keeps its certificates 0644 (security review L9: only `*.crt`); every other
    // file there — private keys included — is 0600 like the rest of `.generated/`. The data sandboxes read the runner's
    // own 0644 copy of the data source CA (apps/plugin-runner/src/data/source-ca.ts).
    if (entry.isDirectory() && entry.name === 'data-tls' && p.endsWith(join('.generated', 'data-tls'))) {
      chmodSync(p, 0o700);
      for (const f of readdirSync(p, { withFileTypes: true })) if (f.isFile()) chmodSync(join(p, f.name), f.name.endsWith('.crt') ? 0o644 : 0o600);
      continue;
    }
    if (entry.isDirectory()) restrictGenerated(p);
    // Spec 044 security re-review 7: the data runner's secret_id stays read-only (0400).
    else if (entry.isFile()) chmodSync(p, /^data_runner_t[12]_approle_secret_id$/.test(entry.name) ? 0o400 : 0o600);
  }
}

/** Written by earlier versions, invalid since step 4.3a (guling_app password rotated by OpenBao; HMAC key retired). */
export const RETIRED_FILES = ['database_url_app', 'model_token_key'];
export const SERVICES = ['server', 'data_plane', 'model_gateway', 'archiver'] as const;
export const APPROLE_FILES = ['openbao_ca', ...SERVICES.flatMap((s) => [`${s}_approle_role_id`, `${s}_approle_secret_id`])];
/** Spec 044: the data runner's own AppRole bootstrap files (written by stack:up after the migrations). */
export const DATA_RUNNER_APPROLE_FILES = ['data_runner_t1_approle_role_id', 'data_runner_t1_approle_secret_id', 'data_runner_t2_approle_role_id', 'data_runner_t2_approle_secret_id'];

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

/** SHA-256 fingerprints of a PEM bundle of audit public keys (printed by stack:up, registered in the compliance register). */
export function auditFingerprints(text: string): string[] {
  return (text.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? []).map((pem) => createHash('sha256').update(createPublicKey(pem).export({ type: 'spki', format: 'der' })).digest('hex'));
}

/**
 * The spec 018 file-based audit public keys (pre-4.3a volumes only): seeded into `platform/archiver/legacy-audit-keys`
 * so old checkpoints stay verifiable. Undefined when the deployment never had them.
 */
export function legacyAuditPublicKeys(secrets: string): string | undefined {
  const pub = join(secrets, 'audit_public_keys');
  if (existsSync(pub)) return readFileSync(pub, 'utf8');
  const priv = join(secrets, 'audit_signing_key');
  return existsSync(priv) ? createPublicKey(readFileSync(priv, 'utf8')).export({ type: 'spki', format: 'pem' }).toString() : undefined;
}

/** guling_archiver's spec 018 password (pre-4.3a volumes): only to prove it no longer works after the takeover (AC8). */
export function legacyArchiverPassword(secrets: string): string | undefined {
  const file = join(secrets, 'database_url_archiver');
  return existsSync(file) ? decodeURIComponent(new URL(readFileSync(file, 'utf8').trim()).password) : undefined;
}
