// Archiver startup configuration (spec 018 design "archiver 入口"). Pure: environment and a file reader in, the
// configuration or the reason for refusing out. Every refusal stops the process (fail closed).
import { readFileSync } from 'node:fs';
import { CheckpointKeyring, Ed25519CheckpointSigner } from '@guling/crypto';

export interface ArchiverConfig {
  databaseUrl: string;
  signer: Ed25519CheckpointSigner;
  keyring: CheckpointKeyring;
  publicKeysPem: Map<string, string>;
  s3: { endpoint: string; region: string; bucket: string; accessKey: string; secretKey: string };
  retentionDays: number;
  maxLagDays: number;
  intervalMinutes: number;
  heartbeatFile: string;
  /** GULING_ALLOW_PLAINTEXT_ARCHIVE=1 (non-production only): checkpoints over a plaintext `session_events.payload`. */
  allowPlaintext: boolean;
}

export type ArchiverConfigResult = { ok: true; config: ArchiverConfig } | { ok: false; error: string };
type Reader = (path: string) => string;
const refuse = (error: string): ArchiverConfigResult => ({ ok: false, error });

const intIn = (raw: string | undefined, def: number, min: number, max: number): number | undefined => {
  if (raw === undefined) return def;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
};

/** Splits a PEM bundle into its blocks (kid → PEM) for the public-key objects. */
function pemByKid(bundle: string, ring: CheckpointKeyring): Map<string, string> {
  const out = new Map<string, string>();
  for (const block of bundle.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? []) {
    const kid = CheckpointKeyring.fromPemBundle(block).fingerprints()[0]!.kid;
    if (ring.has(kid)) out.set(kid, `${block}\n`);
  }
  return out;
}

export function validateArchiverConfig(env: Record<string, string | undefined>, readFile: Reader = (p) => readFileSync(p, 'utf8')): ArchiverConfigResult {
  for (const name of ['DATABASE_URL_ARCHIVER', 'AUDIT_SIGNING_KEY', 'ARCHIVE_S3_SECRET_KEY', 'AUDIT_PUBLIC_KEYS']) {
    if (env[name] !== undefined) return refuse(`${name} is only accepted as a file (${name}_FILE)`);
  }
  const files: Record<string, string> = {};
  for (const name of ['DATABASE_URL_ARCHIVER_FILE', 'AUDIT_SIGNING_KEY_FILE', 'AUDIT_PUBLIC_KEYS_FILE', 'SERVER_PUBLIC_KEY_FILE', 'DATA_PLANE_PUBLIC_KEY_FILE', 'ARCHIVE_S3_SECRET_KEY_FILE']) {
    const path = env[name];
    if (path === undefined) return refuse(`${name} is required`);
    try {
      files[name] = readFile(path);
    } catch {
      return refuse(`${name} is not readable`);
    }
    if (files[name]!.trim() === '') return refuse(`${name} is empty`);
  }
  // Spec 018 / 4.3b review: plaintext session payloads are archived only with an explicit non-production acknowledgement.
  const plain = env.GULING_ALLOW_PLAINTEXT_ARCHIVE;
  if (plain !== undefined && plain !== '1') return refuse('GULING_ALLOW_PLAINTEXT_ARCHIVE accepts only 1');
  // Honoured only when NODE_ENV is explicitly development or test: unset or anything else counts as production.
  if (plain === '1' && env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') return refuse('GULING_ALLOW_PLAINTEXT_ARCHIVE is refused in production (honoured only with NODE_ENV=development or test; backfill the encrypted payload first, step 4.3b)');
  const forbidden = [files.SERVER_PUBLIC_KEY_FILE!, files.DATA_PLANE_PUBLIC_KEY_FILE!];
  let keyring: CheckpointKeyring;
  let signer: Ed25519CheckpointSigner;
  try {
    keyring = CheckpointKeyring.fromPemBundle(files.AUDIT_PUBLIC_KEYS_FILE!, forbidden);
    signer = Ed25519CheckpointSigner.fromPem(files.AUDIT_SIGNING_KEY_FILE!, keyring, forbidden);
  } catch (error) {
    return refuse(`audit signing key refused: ${(error as Error).message}`);
  }
  const insecure = env.GULING_ALLOW_INSECURE_S3;
  if (insecure !== undefined && insecure !== '1') return refuse('GULING_ALLOW_INSECURE_S3 accepts only 1');
  let endpoint: URL;
  try {
    endpoint = new URL(env.ARCHIVE_S3_ENDPOINT ?? '');
  } catch {
    return refuse('ARCHIVE_S3_ENDPOINT is required: an http(s) base URL');
  }
  if (endpoint.username !== '' || endpoint.password !== '' || endpoint.search !== '' || endpoint.hash !== '' || endpoint.pathname !== '/') return refuse('ARCHIVE_S3_ENDPOINT must be a base URL without credentials, path, query or fragment');
  if (endpoint.protocol === 'http:' && insecure !== '1') return refuse('ARCHIVE_S3_ENDPOINT uses http: set GULING_ALLOW_INSECURE_S3=1 to acknowledge (local stack only)');
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') return refuse('ARCHIVE_S3_ENDPOINT must be http(s)');
  const bucket = env.ARCHIVE_S3_BUCKET ?? 'guling-audit-archive';
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) return refuse('ARCHIVE_S3_BUCKET is not a valid bucket name');
  const region = env.ARCHIVE_S3_REGION ?? 'us-east-1';
  if (!/^[a-z0-9-]{2,32}$/.test(region)) return refuse('ARCHIVE_S3_REGION is invalid');
  const accessKey = env.ARCHIVE_S3_ACCESS_KEY;
  if (accessKey === undefined || !/^[A-Za-z0-9._-]{3,128}$/.test(accessKey)) return refuse('ARCHIVE_S3_ACCESS_KEY is required');
  const retentionDays = intIn(env.AUDIT_ARCHIVE_RETENTION_DAYS, 186, 186, 36_500);
  if (retentionDays === undefined) return refuse('AUDIT_ARCHIVE_RETENTION_DAYS must be an integer of at least 186');
  const maxLagDays = intIn(env.AUDIT_ARCHIVE_MAX_LAG_DAYS, 3, 1, 30);
  if (maxLagDays === undefined) return refuse('AUDIT_ARCHIVE_MAX_LAG_DAYS must be an integer between 1 and 30');
  const intervalMinutes = intIn(env.ARCHIVE_INTERVAL_MINUTES, 60, 5, 1440);
  if (intervalMinutes === undefined) return refuse('ARCHIVE_INTERVAL_MINUTES must be an integer between 5 and 1440');
  return {
    ok: true,
    config: {
      databaseUrl: files.DATABASE_URL_ARCHIVER_FILE!.trim(),
      signer,
      keyring,
      publicKeysPem: pemByKid(files.AUDIT_PUBLIC_KEYS_FILE!, keyring),
      s3: { endpoint: endpoint.origin, region, bucket, accessKey, secretKey: files.ARCHIVE_S3_SECRET_KEY_FILE!.trim() },
      retentionDays,
      maxLagDays,
      intervalMinutes,
      heartbeatFile: env.ARCHIVE_HEARTBEAT_FILE ?? '/tmp/guling-archiver-heartbeat',
      allowPlaintext: plain === '1',
    },
  };
}

/**
 * Startup gate (4.3b review item 3): while the plaintext column `session_events.payload` exists, checkpoints would hash
 * plaintext rows and later block the encryption backfill — refused unless explicitly acknowledged (non-production).
 */
export function plaintextGate(plaintextColumnExists: boolean, allowPlaintext: boolean): { ok: true } | { ok: false; event: Record<string, unknown> } {
  if (!plaintextColumnExists || allowPlaintext) return { ok: true };
  return { ok: false, event: { level: 'fatal', event: 'archive.backfill-pending', message: 'session_events.payload (plaintext) still exists: the archiver refuses to start (set GULING_ALLOW_PLAINTEXT_ARCHIVE=1 only outside production)' } };
}
