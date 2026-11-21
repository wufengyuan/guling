// Spec 021 test fixtures: throw-away databases (scratch-db.ts) at migration 0032 in a chosen platform suite, and an
// autocommit owner client for CALL (a procedure with transaction control cannot run inside a transaction block).
// Synthetic data only.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { localDbConfig } from '../src/local.ts';
import { scratchDb, type ScratchDb } from './scratch-db.ts';

export interface SuiteDb extends ScratchDb {
  /** One autocommit statement as the owner (CALL, ALTER ROLE …). */
  raw<R extends pg.QueryResultRow = Record<string, unknown>>(sql: string, params?: unknown[], settings?: Record<string, string>): Promise<R[]>;
  tenant(code?: string): Promise<string>;
  q<R extends pg.QueryResultRow = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

/**
 * `before` tenants are created at 0031 (an existing deployment), then 0032 runs; `init` calls crypto_suite_init.
 */
export async function suiteDb(o: { before?: number; init?: 'intl' | 'sm' } = {}): Promise<SuiteDb> {
  const s = await scratchDb('0031');
  const url = new URL(localDbConfig().ownerUrl!);
  url.pathname = `/${s.name}`;
  url.searchParams.delete('options');
  const q = async <R extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await s.owner.withOwner((tx) => tx.query<R>(sql, params))).rows;
  const tenant = async (code = `t-${randomUUID().slice(0, 8)}`) => (await q<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [code]))[0]!.id;
  for (let i = 0; i < (o.before ?? 0); i++) await tenant();
  await s.migrateTo();
  if (o.init !== undefined) await q('select crypto_suite_init($1)', [o.init]);
  return Object.assign(s, {
    q,
    tenant,
    async raw<R extends pg.QueryResultRow>(sql: string, params: unknown[] = [], settings: Record<string, string> = {}) {
      const c = new pg.Client({ connectionString: url.toString() });
      await c.connect();
      try {
        for (const [k, v] of Object.entries(settings)) await c.query(`select set_config($1, $2, false)`, [k, v]);
        return (await c.query<R>(sql, params)).rows;
      } finally {
        await c.end();
      }
    },
  });
}

/** Inserts the tenant's next checkpoint as the owner with a minimal body the triggers check (spec 021 AC5 / AC7). */
export async function insertCheckpoint(
  d: SuiteDb,
  tenantId: string,
  o: { v: 2 | 3; auditAlg: 'sha256' | 'sm3'; hashAlg?: 'sha256' | 'sm3'; sigAlg?: 'Ed25519' | 'SM2'; auditSeq?: number },
): Promise<void> {
  const hashAlg = o.hashAlg ?? (o.v === 3 ? 'sm3' : 'sha256');
  const [prev] = await d.q<{ seq: string; hash: string }>('select seq::text, hash from audit_checkpoints where tenant_id = $1 order by seq desc limit 1', [tenantId]);
  const [head] = await d.q<{ seq: string; hash: string }>(
    'select seq::text, hash from audit_events where tenant_id = $1 and ($2::bigint is null or seq = $2) order by seq desc limit 1',
    [tenantId, o.auditSeq ?? null],
  );
  const auditSeq = Number(head?.seq ?? 0);
  const auditHead = head?.hash ?? '0'.repeat(64);
  const body = JSON.stringify({
    audit: { alg: o.auditAlg, head: auditHead, seq: auditSeq },
    ...(o.v === 3 ? { hashAlg } : {}),
    sessionEvents: { alg: hashAlg },
    sig: { alg: o.sigAlg ?? (o.v === 3 ? 'SM2' : 'Ed25519'), kid: '0'.repeat(16) },
    v: o.v,
  });
  await d.q(
    `insert into audit_checkpoints (tenant_id, seq, cutoff, status, audit_seq, audit_head, events_root, events_leaves, events_rows, anomalies, prev_hash, body, hash, hash_alg, kid, signature)
     values ($1, $2, clock_timestamp() - interval '1 minute', 'ok', $3, $4,
             encode(guling_digest($6, convert_to(case $6 when 'sm3' then 'guling-sessev-root-v1-sm3' else 'guling-sessev-root-v1' end || E'\\n', 'UTF8')), 'hex'),
             0, 0, 0, $5, $7, encode(guling_digest($6, convert_to($7, 'UTF8')), 'hex'), $6, repeat('0', 16), repeat('A', 86))`,
    [tenantId, Number(prev?.seq ?? 0) + 1, auditSeq, auditHead, prev?.hash ?? '0'.repeat(64), hashAlg, body],
  );
}

export const audit = (d: SuiteDb, tenantId: string, type = 'member.updated') =>
  d.q("insert into audit_events (tenant_id, type, actor, target, payload) values ($1, $2, 'system', 'x', '{}')", [tenantId, type]);
export const chain = (d: SuiteDb, tenantId: string) =>
  d.q<{ seq: string; type: string; alg: string; hash: string; recomputed: string }>(
    `select seq::text, type, alg, hash, encode(guling_digest(alg, convert_to(concat_ws(E'\\n', 'guling-audit-v1', alg, tenant_id::text, seq::text,
        ((extract(epoch from created_at) * 1000000)::bigint)::text, type, actor, target, payload, prev_hash), 'UTF8')), 'hex') as recomputed
       from audit_events where tenant_id = $1 order by seq`,
    [tenantId],
  );
