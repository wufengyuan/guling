// Synthetic forensic packages for the verifier tests (spec 018 AC9). Synthetic data only: made-up tenant and member ids,
// generated keys, payloads that carry nothing but counters.
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GENESIS_HASH, auditHash, auditRecord, canonicalJson, checkpointBody, checkpointRecord, eventsRoot, historyAfter, partHeader, type AuditRow, type CheckpointBody } from '@guling/core';
import { SM, sealPackage, Sm2PrivateKey, SM2_ID } from '@guling/crypto';

export const TENANT = '00000000-0000-4000-8000-0000000f0001';
export const MEMBER = '00000000-0000-4000-8000-0000000f0002';
/** Matches the package password rule `^[A-Z2-7]{26}$`. */
export const PASSWORD = 'QRSTUVWXYZ234567ABCDEFGHIJ';
const DAY = 86_400_000;
const HOUR = 3_600_000;
/** 2026-10-01T00:00:00Z: the cutoff before the first checkpoint period. */
const T0 = Date.UTC(2026, 9, 1);

export interface Signer {
  alg: 'Ed25519' | 'SM2';
  key: KeyObject | Sm2PrivateKey;
  kid: string;
  fingerprint: string;
  spki: string;
}

export function newSigner(alg: 'Ed25519' | 'SM2' = 'Ed25519'): Signer {
  if (alg === 'SM2') {
    const k = Sm2PrivateKey.generate();
    const fingerprint = k.publicKey.fingerprint();
    return { alg, key: k, kid: fingerprint.slice(0, 16), fingerprint, spki: k.publicKey.spki().toString('base64') };
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = createHash('sha256').update(der).digest('hex');
  return { alg, key: privateKey, kid: fingerprint.slice(0, 16), fingerprint, spki: der.toString('base64') };
}

export const signBody = (signer: Signer, body: string) =>
  (signer.key instanceof Sm2PrivateKey ? signer.key.sign(SM2_ID.checkpoint, Buffer.from(body, 'utf8')) : sign(null, Buffer.from(body, 'utf8'), signer.key)).toString('base64url');
const digest = (alg: 'sha256' | 'sm3', text: string) => createHash(alg).update(text, 'utf8').digest('hex');
const micros = (ms: number) => (BigInt(ms) * 1000n + 123n).toString();

export interface StoredCheckpoint {
  body: string;
  signature: string;
  parsed: CheckpointBody;
}

export interface World {
  signer: Signer;
  /** Spec 021: the SM2 signer of the checkpoints from `switchAt` on. */
  smSigner?: Signer;
  rows: AuditRow[];
  checkpoints: StoredCheckpoint[];
}

export interface WorldOptions {
  periods?: number;
  rowsPerPeriod?: number;
  /** Rows written after the last cutoff (not covered by any checkpoint). */
  tailRows?: number;
  signer?: Signer;
  /** Adjusts a checkpoint body before its history is derived and it is signed. */
  patch?: (body: CheckpointBody) => void;
  /**
   * Spec 021: from this period on the deployment is sm — its first row is `audit.alg-switched`, rows are sm3, checkpoints
   * v 3 signed by `smSigner`. 1 = an sm deployment from the start (no sha256 rows, no switch row).
   */
  switchAt?: number;
  smSigner?: Signer;
}

/** One synthetic audit row at `atMs`, chained to `prev`. */
function row(seq: number, atMs: number, prev: string, alg: 'sha256' | 'sm3' = 'sha256', type = 'member.update'): AuditRow {
  const r = { seq, atMicros: micros(atMs), type, actor: MEMBER, target: `member:${MEMBER}`, payload: canonicalJson({ after: { n: seq }, before: null }), alg, prevHash: prev };
  return { ...r, hash: auditHash(TENANT, r) };
}

/** Daily cutoffs; period i holds `rowsPerPeriod` rows one hour apart after cutoff i-1; checkpoint i covers them. */
export function makeWorld(options: WorldOptions = {}): World {
  const { periods = 3, rowsPerPeriod = 3, tailRows = 2, signer = newSigner(), patch, switchAt } = options;
  const smSigner = switchAt === undefined ? undefined : (options.smSigner ?? newSigner('SM2'));
  const sm = (i: number) => switchAt !== undefined && i >= switchAt;
  const rows: AuditRow[] = [];
  const checkpoints: StoredCheckpoint[] = [];
  let prevHash = GENESIS_HASH;
  for (let i = 1; i <= periods; i++) {
    for (let j = 1; j <= rowsPerPeriod; j++) {
      const switching = sm(i) && switchAt! > 1 && i === switchAt && j === 1;
      rows.push(row(rows.length + 1, T0 + (i - 1) * DAY + j * HOUR, prevHash, sm(i) ? 'sm3' : 'sha256', switching ? 'audit.alg-switched' : 'member.update'));
      prevHash = rows.at(-1)!.hash;
    }
    const alg = sm(i) ? 'sm3' : 'sha256';
    const who = sm(i) ? smSigner! : signer;
    const cutoff = T0 + i * DAY;
    const previous = checkpoints.at(-1);
    const body: CheckpointBody = {
      v: 1,
      kind: 'guling-audit-checkpoint',
      tenantId: TENANT,
      seq: i,
      cutoff: new Date(cutoff).toISOString(),
      createdAt: new Date(cutoff + 10 * 60_000).toISOString(),
      prevHash: previous === undefined ? GENESIS_HASH : digest(previous.parsed.v === 3 ? 'sm3' : 'sha256', previous.body),
      audit: { alg, seq: rows.length, head: rows.at(-1)?.hash ?? GENESIS_HASH },
      sessionEvents: { alg, leaves: 0, rows: 0, root: eventsRoot([], alg), anomalies: [] },
      status: 'ok',
      breaks: [],
      acks: [],
      history: { breaks: 0, acks: 0, lastAckCheckpoint: null },
      sig: { alg: who.alg, kid: who.kid },
      ...(sm(i) ? { v: 3 as const, hashAlg: 'sm3' as const, keys: [], resolved: [] } : {}),
    };
    patch?.(body);
    body.history = historyAfter(previous?.parsed.history, i, body.breaks.filter((b) => b.detectedAt === i).length, body.acks.length);
    const text = checkpointBody(body);
    checkpoints.push({ body: text, signature: signBody(who, text), parsed: body });
  }
  const lastCutoff = T0 + periods * DAY;
  for (let j = 1; j <= tailRows; j++) {
    rows.push(row(rows.length + 1, lastCutoff + j * HOUR, prevHash, sm(periods) ? 'sm3' : 'sha256'));
    prevHash = rows.at(-1)!.hash;
  }
  return { signer, ...(smSigner ? { smSigner } : {}), rows, checkpoints };
}

export type Rec = Record<string, unknown>;

export interface PackageOptions {
  /** fromCheckpoint (0 = from genesis). */
  from?: number;
  /** Last checkpoint seq included; 0 = no checkpoints. Default: the world's last. */
  to?: number;
  tail?: boolean;
  boundary?: boolean;
  toLatest?: boolean;
  /** Spec 021: a v2 package (manifest v2, algorithm lists, PBKDF2-SM3 + aead2 when sealed with `seal(…, …, true)`). */
  v2?: boolean;
}

export const auditRec = (r: AuditRow, t = 'audit'): Rec => ({ ...(JSON.parse(auditRecord(r)) as Rec), t });

/** Package records as the exporter writes them (manifest counts and `end` filled in by `finalize`). */
export function packageRecords(world: World, options: PackageOptions = {}): Rec[] {
  const from = options.from ?? 0;
  const to = options.to ?? world.checkpoints.length;
  const tail = options.tail ?? false;
  const cps = world.checkpoints.filter((c) => c.parsed.seq >= Math.max(from, 1) && c.parsed.seq <= to);
  const start = from === 0 ? 1 : world.checkpoints[from - 1]!.parsed.audit.seq + 1;
  const end = tail ? world.rows.length : (cps.at(-1)?.parsed.audit.seq ?? 0);
  const rows = world.rows.filter((r) => r.seq >= start && r.seq <= end);
  const records: Rec[] = [
    {
      t: 'manifest',
      format: 'guling-forensic-v1',
      tenantId: TENANT,
      tenantCode: 'synthetic-hospital',
      scope: 'audit',
      fromCheckpoint: from,
      toCheckpoint: to === 0 ? null : to,
      toLatest: options.toLatest ?? to === world.checkpoints.length,
      includeUnsignedTail: tail,
      caseRef: 'CASE-SYN-0001',
      exportedBy: MEMBER,
      exportedAt: '2026-11-15T08:00:00.000Z',
      counts: { keys: 0, checkpoints: 0, audit: 0, boundary: 0, unsigned: 0 },
      ...(options.v2 === true
        ? { format: 'guling-forensic-v2', algorithms: { auditHash: [], checkpointSignature: [], kdf: 'pbkdf2-sm3', cipher: 'sm4-ctr-hmac-sm3' } }
        : { algorithms: { auditHash: 'guling-audit-v1/sha256', checkpointSignature: 'Ed25519', kdf: 'scrypt', cipher: 'aes-256-gcm' } }),
      instructions: '合成测试包：用 verify.ts 校验，指纹须取自合规登记。',
    },
  ];
  for (const signer of [world.signer, world.smSigner]) {
    if (signer !== undefined && cps.some((c) => c.parsed.sig.kid === signer.kid)) records.push({ t: 'key', kid: signer.kid, alg: signer.alg, spki: signer.spki });
  }
  for (const c of cps) records.push({ t: 'checkpoint', body: c.body, signature: c.signature });
  for (const r of rows) records.push(auditRec(r));
  const last = cps.at(-1);
  const next = last === undefined ? undefined : world.rows[last.parsed.audit.seq];
  if ((options.boundary ?? false) && !tail && next !== undefined) records.push(auditRec(next, 'boundary'));
  records.push({ t: 'end', records: 0 });
  return finalize(records);
}

/** Recomputes the manifest counts and `end.records` from the records (after a test edits them). */
export function finalize(records: Rec[]): Rec[] {
  const of = (t: string) => records.filter((r) => r.t === t);
  const cps = of('checkpoint');
  const lastBody = cps.at(-1)?.body;
  const lastSeq = typeof lastBody === 'string' ? (JSON.parse(lastBody) as CheckpointBody).audit.seq : undefined;
  const audit = of('audit');
  const manifest = records[0]!;
  if (manifest.format === 'guling-forensic-v2') {
    const algs = manifest.algorithms as Rec;
    algs.auditHash = [...new Set([...audit, ...of('boundary')].map((r) => `guling-audit-v1/${String(r.alg)}`))].toSorted();
    algs.checkpointSignature = [...new Set(cps.map((c) => (JSON.parse(c.body as string) as CheckpointBody).sig.alg))].toSorted();
  }
  manifest.counts = {
    keys: of('key').length,
    checkpoints: cps.length,
    audit: audit.length,
    boundary: of('boundary').length,
    unsigned: audit.filter((r) => lastSeq === undefined || (r.seq as number) > lastSeq).length,
  };
  const end = records.at(-1)!;
  if (end.t === 'end') end.records = records.length - 1;
  return records;
}

export const plaintext = (records: readonly Rec[]) => Buffer.from(records.map((r) => `${canonicalJson(r)}\n`).join(''), 'utf8');
export const seal = (records: readonly Rec[], password = PASSWORD, v2 = records[0]?.format === 'guling-forensic-v2') => sealPackage(plaintext(records), password, v2 ? SM : undefined);

/** Re-signs a checkpoint record after `mutate` changed its body (history is left as `mutate` sets it). */
export function resign(record: Rec, signer: Signer, mutate: (body: CheckpointBody) => void): void {
  // (the signer's own algorithm signs; spec 021 tests pass the SM2 or Ed25519 signer explicitly)
  const body = JSON.parse(record.body as string) as CheckpointBody;
  mutate(body);
  const text = checkpointBody(body);
  record.body = text;
  record.signature = signBody(signer, text);
}

/** Writes part 000 objects (checkpoint record plus covered audit rows) as downloaded from the archive bucket. */
export function writeArchive(dir: string, world: World, entries: { seq: number; version: string; checkpoint?: StoredCheckpoint }[]): void {
  mkdirSync(dir, { recursive: true });
  for (const e of entries) {
    const cp = e.checkpoint ?? world.checkpoints[e.seq - 1]!;
    const prevSeq = e.seq === 1 ? 0 : world.checkpoints[e.seq - 2]!.parsed.audit.seq;
    const rows = world.rows.filter((r) => r.seq > prevSeq && r.seq <= cp.parsed.audit.seq);
    const text = partHeader(e.seq, 0, 1) + checkpointRecord(cp.body, cp.signature) + rows.map(auditRecord).join('');
    writeFileSync(join(dir, `${String(e.seq).padStart(10, '0')}-000.${e.version}.ndjson`), text);
  }
}

/** A differently signed body for the same checkpoint seq (as a rolled-back or forked table would hold). */
export function variant(world: World, seq: number): StoredCheckpoint {
  const original = world.checkpoints[seq - 1]!;
  const parsed = { ...original.parsed, createdAt: new Date(Date.parse(original.parsed.createdAt) + 60_000).toISOString() };
  const body = checkpointBody(parsed);
  return { body, signature: signBody(world.signer, body), parsed };
}
