// Synthetic forensic packages for the verifier tests (spec 018 AC9). Synthetic data only: made-up tenant and member ids,
// generated keys, payloads that carry nothing but counters.
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GENESIS_HASH, auditHash, auditRecord, canonicalJson, checkpointBody, checkpointRecord, eventsRoot, historyAfter, partHeader, type AuditRow, type CheckpointBody } from '@guling/core';
import { sealPackage } from '@guling/crypto';

export const TENANT = '00000000-0000-4000-8000-0000000f0001';
export const MEMBER = '00000000-0000-4000-8000-0000000f0002';
/** Matches the package password rule `^[A-Z2-7]{26}$`. */
export const PASSWORD = 'QRSTUVWXYZ234567ABCDEFGHIJ';
const DAY = 86_400_000;
const HOUR = 3_600_000;
/** 2026-10-01T00:00:00Z: the cutoff before the first checkpoint period. */
const T0 = Date.UTC(2026, 9, 1);

export interface Signer {
  key: KeyObject;
  kid: string;
  fingerprint: string;
  spki: string;
}

export function newSigner(): Signer {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = createHash('sha256').update(der).digest('hex');
  return { key: privateKey, kid: fingerprint.slice(0, 16), fingerprint, spki: der.toString('base64') };
}

export const signBody = (signer: Signer, body: string) => sign(null, Buffer.from(body, 'utf8'), signer.key).toString('base64url');
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const micros = (ms: number) => (BigInt(ms) * 1000n + 123n).toString();

export interface StoredCheckpoint {
  body: string;
  signature: string;
  parsed: CheckpointBody;
}

export interface World {
  signer: Signer;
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
}

/** One synthetic audit row at `atMs`, chained to `prev`. */
function row(seq: number, atMs: number, prev: string): AuditRow {
  const r = { seq, atMicros: micros(atMs), type: 'member.update', actor: MEMBER, target: `member:${MEMBER}`, payload: canonicalJson({ after: { n: seq }, before: null }), alg: 'sha256', prevHash: prev };
  return { ...r, hash: auditHash(TENANT, r) };
}

/** Daily cutoffs; period i holds `rowsPerPeriod` rows one hour apart after cutoff i-1; checkpoint i covers them. */
export function makeWorld(options: WorldOptions = {}): World {
  const { periods = 3, rowsPerPeriod = 3, tailRows = 2, signer = newSigner(), patch } = options;
  const rows: AuditRow[] = [];
  const checkpoints: StoredCheckpoint[] = [];
  let prevHash = GENESIS_HASH;
  for (let i = 1; i <= periods; i++) {
    for (let j = 1; j <= rowsPerPeriod; j++) {
      rows.push(row(rows.length + 1, T0 + (i - 1) * DAY + j * HOUR, prevHash));
      prevHash = rows.at(-1)!.hash;
    }
    const cutoff = T0 + i * DAY;
    const previous = checkpoints.at(-1);
    const body: CheckpointBody = {
      v: 1,
      kind: 'guling-audit-checkpoint',
      tenantId: TENANT,
      seq: i,
      cutoff: new Date(cutoff).toISOString(),
      createdAt: new Date(cutoff + 10 * 60_000).toISOString(),
      prevHash: previous === undefined ? GENESIS_HASH : sha256(previous.body),
      audit: { alg: 'sha256', seq: rows.length, head: rows.at(-1)?.hash ?? GENESIS_HASH },
      sessionEvents: { alg: 'sha256', leaves: 0, rows: 0, root: eventsRoot([]), anomalies: [] },
      status: 'ok',
      breaks: [],
      acks: [],
      history: { breaks: 0, acks: 0, lastAckCheckpoint: null },
      sig: { alg: 'Ed25519', kid: signer.kid },
    };
    patch?.(body);
    body.history = historyAfter(previous?.parsed.history, i, body.breaks.filter((b) => b.detectedAt === i).length, body.acks.length);
    const text = checkpointBody(body);
    checkpoints.push({ body: text, signature: signBody(signer, text), parsed: body });
  }
  const lastCutoff = T0 + periods * DAY;
  for (let j = 1; j <= tailRows; j++) {
    rows.push(row(rows.length + 1, lastCutoff + j * HOUR, prevHash));
    prevHash = rows.at(-1)!.hash;
  }
  return { signer, rows, checkpoints };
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
      algorithms: { auditHash: 'guling-audit-v1/sha256', checkpointSignature: 'Ed25519', kdf: 'scrypt', cipher: 'aes-256-gcm' },
      instructions: '合成测试包：用 verify.ts 校验，指纹须取自合规登记。',
    },
  ];
  if (cps.length > 0) records.push({ t: 'key', kid: world.signer.kid, alg: 'Ed25519', spki: world.signer.spki });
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
export const seal = (records: readonly Rec[], password = PASSWORD) => sealPackage(plaintext(records), password);

/** Re-signs a checkpoint record after `mutate` changed its body (history is left as `mutate` sets it). */
export function resign(record: Rec, signer: Signer, mutate: (body: CheckpointBody) => void): void {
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
