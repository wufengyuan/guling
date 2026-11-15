// WORM archive object format (spec 018 design "归档对象"): deterministic bytes from database rows only.
import { canonicalJson, type AuditRow } from '../audit.ts';

export const ARCHIVE_ROOT = 'audit/v1/';
/** Each part ≤ 16 MiB, header line included. */
export const PART_LIMIT = 16 * 1024 * 1024;
export const MAX_PARTS = 1000;
/** Leaves per `leaves` record (≤ ~700 KiB per record; the design's 10000 would exceed that bound). */
export const LEAVES_PER_RECORD = 3000;

const pad = (n: number, width: number) => String(n).padStart(width, '0');

export const tenantPrefix = (tenantId: string) => `${ARCHIVE_ROOT}${tenantId}/`;

/** `audit/v1/<tenant>/<seq:010>-<part:03>.ndjson`; a re-send after an archive acknowledgement adds `-r<ack seq>`. */
export function objectKey(tenantId: string, seq: number, part: number, attempt = 0): string {
  return `${tenantPrefix(tenantId)}${pad(seq, 10)}-${pad(part, 3)}${attempt > 0 ? `-r${attempt}` : ''}.ndjson`;
}

export const publicKeyObjectKey = (kid: string) => `${ARCHIVE_ROOT}keys/${kid}.pem`;

export function parseObjectKey(tenantId: string, key: string): { seq: number; part: number; attempt: number } | undefined {
  const prefix = tenantPrefix(tenantId);
  if (!key.startsWith(prefix)) return undefined;
  const m = /^(\d{10})-(\d{3})(?:-r([1-9]\d{0,17}))?\.ndjson$/.exec(key.slice(prefix.length));
  if (m === null) return undefined;
  return { seq: Number(m[1]), part: Number(m[2]), attempt: m[3] === undefined ? 0 : Number(m[3]) };
}

/** Fixed-width first line of every part. */
export function partHeader(seq: number, part: number, parts: number): string {
  return `{"t":"archive-part","checkpointSeq":"${pad(seq, 10)}","part":"${pad(part, 3)}","parts":"${pad(parts, 3)}"}\n`;
}
export const PART_HEADER_BYTES = Buffer.byteLength(partHeader(0, 0, 1));

export interface ArchiveLeaf {
  sessionId: string;
  from: number;
  to: number;
  segmentHash: string;
  leaf: string;
}

export const checkpointRecord = (body: string, signature: string) => `${canonicalJson({ t: 'checkpoint', body, signature })}\n`;
export const leavesRecord = (leaves: readonly ArchiveLeaf[]) =>
  `${canonicalJson({ t: 'leaves', leaves: leaves.map((l) => ({ from: l.from, leaf: l.leaf, segmentHash: l.segmentHash, sessionId: l.sessionId, to: l.to })) })}\n`;
export const auditRecord = (row: AuditRow) =>
  `${canonicalJson({ t: 'audit', seq: row.seq, atMicros: row.atMicros, type: row.type, actor: row.actor, target: row.target, payload: row.payload, alg: row.alg, prevHash: row.prevHash, hash: row.hash })}\n`;

/** Parses the leaves records of archived parts (in order); undefined when a part is malformed. */
export function archivedLeaves(parts: readonly Buffer[]): ArchiveLeaf[] | undefined {
  const out: ArchiveLeaf[] = [];
  for (const part of parts) {
    const lines = part.toString('utf8').split('\n');
    if (lines.at(-1) !== '') return undefined;
    for (const line of lines.slice(1, -1)) {
      let rec: { t?: unknown; leaves?: unknown };
      try {
        rec = JSON.parse(line) as { t?: unknown; leaves?: unknown };
      } catch {
        return undefined;
      }
      if (rec.t === 'leaves' && Array.isArray(rec.leaves)) out.push(...(rec.leaves as ArchiveLeaf[]));
    }
  }
  return out;
}
