// Archiver startup configuration (spec 018 design "archiver 入口", spec 019 AC4 / AC7). Pure: environment and the secrets
// already read from OpenBao in, the configuration or the reason for refusing out. Every refusal stops the process.
import type { CheckpointSignerPort } from '@guling/core';
import { CheckpointKeyring, Ed25519CheckpointSigner, Sm2CheckpointSigner, type CheckpointSigAlg, type RetiredKeys } from '@guling/crypto';

/** What the archiver reads from OpenBao (spec 019): no secret file is mounted any more. */
export interface ArchiverSecrets {
  /** Transit `guling-audit-checkpoint` versions + `platform/archiver/legacy-audit-keys` (PEM bundle). */
  auditPublicKeys: string;
  /** The legacy keys, valid only before the cutover (spec 019 security review L1). */
  retired?: RetiredKeys;
  /** `platform/archiver/peer-public-keys`: the service-token public keys the audit key must differ from. */
  serverPublicKey: string;
  dataPlanePublicKey: string;
  /** Spec 021 AC7: the SM2 service-token public keys (same entry, sm suite); the audit key must differ from them too. */
  peerSm2PublicKeys?: string[];
  /** `platform/archiver/s3` field `secretKey`. */
  s3SecretKey: string;
  /**
   * OpenBao intl: the Transit signer (checked against the keyring at each checkpoint); sm: the SM2 private key from
   * `platform/archiver/checkpoint-sm2/v<N>` (`alg: 'SM2'`); file backend / tests: a local Ed25519 key.
   */
  signer: { privatePem: string; alg?: 'Ed25519' | 'SM2' } | ((keyring: CheckpointKeyring) => CheckpointSignerPort);
}

export interface ArchiverConfig {
  databaseUrl: string;
  signer: CheckpointSignerPort;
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
const refuse = (error: string): ArchiverConfigResult => ({ ok: false, error });

const intIn = (raw: string | undefined, def: number, min: number, max: number): number | undefined => {
  if (raw === undefined) return def;
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
};

/** Splits a PEM bundle into its blocks (kid → PEM) for the public-key objects. */
function pemByKid(bundle: string, ring: CheckpointKeyring, sigAlgs: ReadonlySet<CheckpointSigAlg>): Map<string, string> {
  const out = new Map<string, string>();
  for (const block of bundle.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? []) {
    const kid = CheckpointKeyring.fromPemBundle(block, [], undefined, sigAlgs).fingerprints()[0]!.kid;
    if (ring.has(kid)) out.set(kid, `${block}\n`);
  }
  return out;
}

const RETIRED = ['DATABASE_URL_ARCHIVER', 'DATABASE_URL_ARCHIVER_FILE', 'AUDIT_SIGNING_KEY', 'AUDIT_SIGNING_KEY_FILE', 'ARCHIVE_S3_SECRET_KEY', 'ARCHIVE_S3_SECRET_KEY_FILE', 'AUDIT_PUBLIC_KEYS', 'AUDIT_PUBLIC_KEYS_FILE', 'SERVER_PUBLIC_KEY_FILE', 'DATA_PLANE_PUBLIC_KEY_FILE'];
export const ARCHIVER_DATABASE_URL = /^postgres:\/\/guling_archiver@[^:/@]+(:\d+)?\/guling$/;

const INTL_SIG_ALGS: ReadonlySet<CheckpointSigAlg> = new Set<CheckpointSigAlg>(['Ed25519']);

/** `sigAlgs`: checkpoint key algorithms the suite allows (`verifiersFor(suite).checkpointSigAlgs`; default intl). */
export function validateArchiverConfig(env: Record<string, string | undefined>, secrets: ArchiverSecrets, sigAlgs: ReadonlySet<CheckpointSigAlg> = INTL_SIG_ALGS): ArchiverConfigResult {
  // Spec 019 AC4: the spec 018 secret files are retired; a leftover setting is a configuration error.
  for (const name of RETIRED) if (env[name] !== undefined) return refuse(`${name} is retired: the archiver reads its secrets from OpenBao (spec 019)`);
  const databaseUrl = env.DATABASE_URL ?? '';
  if (!ARCHIVER_DATABASE_URL.test(databaseUrl)) return refuse('DATABASE_URL must be postgres://guling_archiver@<host>[:port]/guling (no password: it comes from OpenBao)');
  for (const [name, v] of [
    ['audit public keys', secrets.auditPublicKeys],
    ['server public key', secrets.serverPublicKey],
    ['data-plane public key', secrets.dataPlanePublicKey],
    ['S3 secret key', secrets.s3SecretKey],
  ] as const) {
    if (v.trim() === '') return refuse(`${name} is empty`);
  }
  // Spec 018 / 4.3b review: plaintext session payloads are archived only with an explicit non-production acknowledgement.
  const plain = env.GULING_ALLOW_PLAINTEXT_ARCHIVE;
  if (plain !== undefined && plain !== '1') return refuse('GULING_ALLOW_PLAINTEXT_ARCHIVE accepts only 1');
  // Honoured only when NODE_ENV is explicitly development or test: unset or anything else counts as production.
  if (plain === '1' && env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test') return refuse('GULING_ALLOW_PLAINTEXT_ARCHIVE is refused in production (honoured only with NODE_ENV=development or test; backfill the encrypted payload first, step 4.3b)');
  const forbidden = [secrets.serverPublicKey, secrets.dataPlanePublicKey, ...(secrets.peerSm2PublicKeys ?? [])];
  let keyring: CheckpointKeyring;
  let signer: CheckpointSignerPort;
  try {
    keyring = CheckpointKeyring.fromPemBundle(secrets.auditPublicKeys, forbidden, secrets.retired, sigAlgs);
    const s = secrets.signer;
    signer = typeof s === 'function' ? s(keyring) : s.alg === 'SM2' ? Sm2CheckpointSigner.fromPem(s.privatePem, keyring, forbidden) : Ed25519CheckpointSigner.fromPem(s.privatePem, keyring, forbidden);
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
      databaseUrl,
      signer,
      keyring,
      publicKeysPem: pemByKid(secrets.auditPublicKeys, keyring, sigAlgs),
      s3: { endpoint: endpoint.origin, region, bucket, accessKey, secretKey: secrets.s3SecretKey.trim() },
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
