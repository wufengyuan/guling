// Break acknowledgements (spec 018 AC2, AC3, AC5): registered by the database owner only, append-only, with their
// `audit.break-acked` row in the same transaction. The anomalous checkpoint stays in the WORM archive regardless.
import { randomUUID } from 'node:crypto';
import { canonicalJson, parseCheckpointBody } from '@guling/core';
import { hashByName } from '@guling/crypto';
import type { Database } from './pool.ts';

export const ACK_CODE = /^[a-z][a-z0-9-]{2,40}$/;
export const ACK_TICKET = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type AckTarget =
  | { kind: 'chain'; checkpointSeq: number }
  | { kind: 'session'; sessionId: string }
  | { kind: 'archive'; checkpointSeq: number; objects: { key: string; versionId: string }[] }
  /** Spec 020: re-establishes the DEK baseline of one version as the table holds it now (or "absent"). */
  | { kind: 'dek'; purpose: 'columns' | 'handles'; version: number };

export interface AckRequest {
  tenantCode: string;
  target: AckTarget;
  code: string;
  ticket: string;
}

export interface AckResult {
  id: string;
  seq: number;
  hash: string;
}

export class AckError extends Error {
  override name = 'AckError';
}

/** Owner transaction: validates, writes the acknowledgement and its audit row together (either both or neither). */
export async function registerAck(db: Database, req: AckRequest): Promise<AckResult> {
  if (!ACK_CODE.test(req.code)) throw new AckError('原因码格式不符：小写字母开头，3–41 个小写字母、数字或连字符');
  if (!ACK_TICKET.test(req.ticket)) throw new AckError('工单号格式不符：字母或数字开头，最多 64 个字母、数字或 . _ / -');
  return db.withOwner(async (tx) => {
    const tenant = (await tx.query<{ id: string }>('select id::text from tenants where code = $1', [req.tenantCode])).rows[0];
    if (tenant === undefined) throw new AckError(`未找到租户：${req.tenantCode}`);
    const tid = tenant.id;
    const id = randomUUID();
    const fields: Record<string, unknown> = { v: 1, kind: 'guling-break-ack', ackId: id, tenantId: tid, ackKind: req.target.kind, code: req.code, ticket: req.ticket };
    const t = req.target;
    let row: { checkpointSeq: number | null; sessionId: string | null; watermark: number | null; objects: string | null; rebaseSeq: number | null; rebaseHead: string | null };
    let dek: { purpose: string; version: number; alg: number | null; kcv: Buffer | null } | null = null;
    if (t.kind === 'dek') {
      if ((t.purpose !== 'columns' && t.purpose !== 'handles') || !Number.isSafeInteger(t.version) || t.version < 1) throw new AckError('DEK 版本格式不符：<columns|handles>:<正整数>');
      const cur = (await tx.query<{ alg: number; kcv: Buffer }>('select alg, kcv from tenant_data_keys where tenant_id = $1 and purpose = $2 and version = $3', [tid, t.purpose, t.version])).rows[0];
      dek = { purpose: t.purpose, version: t.version, alg: cur?.alg ?? null, kcv: cur?.kcv ?? null };
      row = { checkpointSeq: null, sessionId: null, watermark: null, objects: null, rebaseSeq: null, rebaseHead: null };
      Object.assign(fields, { dekPurpose: t.purpose, dekVersion: t.version, alg: dek.alg, kcv: dek.kcv === null ? null : dek.kcv.toString('hex') });
    } else if (t.kind === 'chain') {
      // The current chain head is the new anchor; hold the audit lock so no row slips in between.
      await tx.query("select pg_advisory_xact_lock(hashtextextended('audit:' || $1::text, 0))", [tid]);
      const head = (await tx.query<{ seq: string; hash: string }>('select seq::text, hash from audit_events where tenant_id = $1 order by audit_events.seq desc limit 1', [tid])).rows[0];
      row = { checkpointSeq: t.checkpointSeq, sessionId: null, watermark: null, objects: null, rebaseSeq: head === undefined ? 0 : Number(head.seq), rebaseHead: head?.hash ?? '0'.repeat(64) };
      Object.assign(fields, { checkpointSeq: t.checkpointSeq, rebaseSeq: row.rebaseSeq, rebaseHead: row.rebaseHead });
    } else if (t.kind === 'session') {
      if (!UUID.test(t.sessionId)) throw new AckError('会话标识格式不符');
      // Only a session the newest checkpoint lists as anomalous can be acknowledged.
      const latest = (await tx.query<{ body: string }>('select body from audit_checkpoints where tenant_id = $1 order by audit_checkpoints.seq desc limit 1', [tid])).rows[0];
      const body = latest === undefined ? undefined : parseCheckpointBody(latest.body);
      if (body === undefined || !body.sessionEvents.anomalies.some((a) => a.sessionId === t.sessionId)) throw new AckError('最新检查点没有列出该会话的异常');
      const w = Number((await tx.query<{ w: string }>('select coalesce(max(seq), 0)::text as w from session_events where tenant_id = $1 and session_id = $2', [tid, t.sessionId])).rows[0]!.w);
      row = { checkpointSeq: null, sessionId: t.sessionId, watermark: w, objects: null, rebaseSeq: null, rebaseHead: null };
      Object.assign(fields, { sessionId: t.sessionId, watermark: w });
    } else {
      if (t.objects.length === 0 || t.objects.some((o) => typeof o.key !== 'string' || typeof o.versionId !== 'string' || o.key.length > 200 || o.versionId.length > 1024)) throw new AckError('对象清单无效：需要至少一项 { key, versionId }');
      const objects = canonicalJson(t.objects.map((o) => ({ key: o.key, versionId: o.versionId })));
      row = { checkpointSeq: t.checkpointSeq, sessionId: null, watermark: null, objects, rebaseSeq: null, rebaseHead: null };
      Object.assign(fields, { checkpointSeq: t.checkpointSeq, objects: JSON.parse(objects) as unknown });
    }
    const body = canonicalJson(fields);
    // Spec 021 AC7: the acknowledgement hash follows the platform suite (the trigger refuses sha256 under sm).
    const suite = (await tx.query<{ s: string }>('select guling_crypto_suite() as s')).rows[0]!.s;
    const hashAlg = suite === 'sm' ? 'sm3' : 'sha256';
    const hash = hashByName(hashAlg)!.hex(Buffer.from(body, 'utf8'));
    const inserted = await tx.query<{ seq: string }>(
      `insert into audit_break_acks (tenant_id, id, seq, kind, checkpoint_seq, session_id, watermark, objects, code, ticket, rebase_seq, rebase_head, body, hash, dek_purpose, dek_version, dek_alg, dek_kcv, hash_alg)
       values ($1, $2, 0, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) returning seq::text`,
      [tid, id, t.kind, row.checkpointSeq, row.sessionId, row.watermark, row.objects, req.code, req.ticket, row.rebaseSeq, row.rebaseHead, body, hash, dek?.purpose ?? null, dek?.version ?? null, dek?.alg ?? null, dek?.kcv ?? null, hashAlg],
    );
    const after = {
      kind: t.kind,
      code: req.code,
      ticket: req.ticket,
      ackHash: hash,
      ...(row.checkpointSeq !== null ? { checkpointSeq: row.checkpointSeq } : {}),
      ...(row.sessionId !== null ? { sessionId: row.sessionId } : {}),
      ...(dek !== null ? { dekPurpose: dek.purpose, dekVersion: dek.version } : {}),
    };
    await tx.query("insert into audit_events (tenant_id, type, actor, target, payload) values ($1, 'audit.break-acked', 'system', $2, $3)", [tid, id, canonicalJson({ after })]);
    return { id, seq: Number(inserted.rows[0]!.seq), hash };
  });
}
