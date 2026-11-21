#!/usr/bin/env node
// Composition root of the archiver (spec 018, ADR-0023): a fourth kind of process (ADR-0006). No listener. Default: a
// round at start, then every ARCHIVE_INTERVAL_MINUTES (rounds never overlap). `--once [--cutoff now]`: one round, exit
// 0 without alerts, 1 with alerts. `--probe`: the WORM probe only (smoke). SIGTERM: the current tenant finishes.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ArchiveService } from '@guling/core';
import { Database, startCryptoSuite, plaintextPayloadColumnExists, PgArchiveTenants, PgAuditRangeReader, PgCheckpointStore, PgDekLedger, PgRetentionStore, PgSessionEventSource, PgTenantLock } from '@guling/db';
import { connectSecrets, requiredSecret } from '@guling/secrets';
import { plaintextGate, validateArchiverConfig } from './archive/config.ts';
import { S3ArchiveStore } from './archive/s3.ts';
import { suiteFromEnv, verifiersFor, type CryptoSuite } from '@guling/crypto';
import { auditPublicKeys, type AuditKeySet, sm2CheckpointMaterial, TransitCheckpointSigner } from './audit-keys.ts';

const log = (event: Record<string, unknown>) => console.log(JSON.stringify({ time: new Date().toISOString(), service: 'archiver', ...event }));

let args: { once?: boolean; cutoff?: string; probe?: boolean };
try {
  args = parseArgs({ options: { once: { type: 'boolean' }, cutoff: { type: 'string' }, probe: { type: 'boolean' } }, strict: true }).values;
} catch {
  console.error('用法：node src/archiver-main.ts [--once [--cutoff now]] [--probe]');
  process.exit(2);
}
if (args.cutoff !== undefined && (args.cutoff !== 'now' || args.once !== true)) {
  console.error('--cutoff 只接受 now，且只能与 --once 一起使用');
  process.exit(2);
}

// Spec 019: AppRole bound to the archiver's address; every secret comes from OpenBao, nothing is mounted.
let suite: CryptoSuite;
try {
  suite = suiteFromEnv(process.env);
} catch (error) {
  log({ level: 'fatal', event: (error as { code?: string }).code ?? 'crypto-suite-unknown', error: (error as Error).message });
  process.exit(1);
}
const secrets = await connectSecrets(process.env, log);
const platform = (path: string, field: string) => requiredSecret(secrets, 'platform', path, field, log);
let auditKeys: AuditKeySet;
// Spec 021 AC7: under sm the archiver signs with its SM2 key (never Transit Ed25519, whose signing is revoked).
let sm2: Awaited<ReturnType<typeof sm2CheckpointMaterial>> | undefined;
try {
  auditKeys = await auditPublicKeys(secrets);
  if (suite.checkpoint.sigAlg === 'SM2') sm2 = await sm2CheckpointMaterial(secrets);
} catch {
  log({ level: 'fatal', event: 'secrets.unavailable', category: 'audit-keys' });
  process.exit(1);
}
const checked = validateArchiverConfig(process.env, {
  auditPublicKeys: auditKeys.bundle + (sm2?.publicKeysPem ?? ''),
  ...(auditKeys.retired ? { retired: auditKeys.retired } : {}),
  serverPublicKey: await platform('archiver/peer-public-keys', 'serverPublicKeyPem'),
  dataPlanePublicKey: await platform('archiver/peer-public-keys', 'dataPlanePublicKeyPem'),
  ...(sm2 !== undefined
    ? { peerSm2PublicKeys: [await platform('archiver/peer-public-keys', 'serverSm2PublicKeyPem'), await platform('archiver/peer-public-keys', 'dataPlaneSm2PublicKeyPem')] }
    : {}),
  s3SecretKey: await platform('archiver/s3', 'secretKey'),
  signer: sm2 !== undefined ? { privatePem: sm2.privatePem, alg: 'SM2' } : (keyring) => new TransitCheckpointSigner(secrets, (kid) => keyring.has(kid)),
}, verifiersFor(suite).checkpointSigAlgs);
if (!checked.ok) {
  log({ level: 'fatal', event: 'archiver.config-refused', error: checked.error });
  process.exit(1);
}
const { config } = checked;
const s3 = new S3ArchiveStore(config.s3);

if (args.probe === true) {
  const r = await s3.probe().catch((error: unknown) => ({ ok: false as const, step: String(error).slice(0, 200) }));
  log({ level: r.ok ? 'info' : 'alert', event: r.ok ? 'audit.worm-probe-ok' : 'audit.worm-probe-failed', ...(r.ok ? {} : { step: r.step }) });
  process.exit(r.ok ? 0 : 1);
}

const db = new Database({ appUrl: config.databaseUrl, maxConnections: 4, password: () => secrets.current('guling-archiver'), onAuthFailure: () => secrets.refresh('guling-archiver') });
// Spec 021 AC1: suite, self-test and platform record at start (each round re-reads the suite in its own transaction).
try {
  await startCryptoSuite(db, process.env, { log, provider: suite.columnAlg === 2 ? 'soft' : 'transit' });
} catch (error) {
  log({ level: 'fatal', event: (error as { code?: string }).code ?? 'crypto-suite-mismatch', error: (error as Error).message });
  await db.close();
  process.exit(1);
}
const gate = plaintextGate(await plaintextPayloadColumnExists(db), config.allowPlaintext);
if (!gate.ok) {
  log(gate.event);
  await db.close();
  process.exit(1);
}
if (config.allowPlaintext) log({ level: 'warn', event: 'archive.plaintext-acknowledged' });

const service = new ArchiveService({
  tenants: new PgArchiveTenants(db),
  lock: new PgTenantLock(db),
  checkpoints: new PgCheckpointStore(db),
  audit: new PgAuditRangeReader(db),
  events: new PgSessionEventSource(db),
  deks: new PgDekLedger(db),
  retention: new PgRetentionStore(db),
  archive: s3,
  signer: config.signer,
  keys: config.keyring,
  publicKeysPem: config.publicKeysPem,
  config: { retentionDays: config.retentionDays, maxLagDays: config.maxLagDays },
  suite,
  log,
});

const heartbeat = () => writeFileSync(config.heartbeatFile, new Date().toISOString());
async function round(cutoffNow: boolean): Promise<number> {
  const r = await service.runOnce({ cutoffNow });
  log({ level: 'info', event: 'archive.round', probe: r.probe, alerts: r.alerts.length, tenants: r.tenants.map((t) => ({ code: t.code, skipped: t.skipped, checkpoints: t.checkpoints, archived: t.archived, healthy: t.healthy, purged: t.purged })) });
  heartbeat();
  return r.alerts.length;
}

if (args.once === true) {
  const alerts = await round(args.cutoff === 'now').catch((error: unknown) => {
    log({ level: 'alert', event: 'archive.round-failed', error: String(error).slice(0, 300) });
    return 1;
  });
  await db.close();
  process.exit(alerts > 0 ? 1 : 0);
}

let current: Promise<unknown> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;
let stopping = false;
const schedule = () => {
  if (stopping) return;
  timer = setTimeout(() => {
    current = round(false)
      .catch((error: unknown) => log({ level: 'alert', event: 'archive.round-failed', error: String(error).slice(0, 300) }))
      .finally(schedule);
  }, config.intervalMinutes * 60_000);
};
current = round(false)
  .catch((error: unknown) => log({ level: 'alert', event: 'archive.round-failed', error: String(error).slice(0, 300) }))
  .finally(schedule);

const shutdown = () => {
  stopping = true;
  service.stop();
  clearTimeout(timer);
  void current.finally(() => db.close()).then(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
