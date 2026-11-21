// Spec 021 AC6 (REQ-AUD-003): the audit chain under the sm suite — SM3 computed by the database, the first sm3 row after
// sha256 rows is audit.alg-switched, only the switch writes it, pgcrypto is not executable by PUBLIC.
import { afterAll, describe, expect, it } from 'vitest';
import { verifyAuditChain } from '@guling/core';
import { INTL, SM, verifiersFor } from '@guling/crypto';
import { AUDIT_COLS, toAuditRow } from '../src/archive.ts';
import { audit, chain, suiteDb, type SuiteDb } from './crypto-fixtures.ts';

const opened: SuiteDb[] = [];
const open = async (o: Parameters<typeof suiteDb>[0]) => {
  const d = await suiteDb(o);
  opened.push(d);
  return d;
};
afterAll(async () => {
  await Promise.all(opened.map((d) => d.drop()));
});

describe('REQ-AUD-003 SM3 链、若存在任何 sha256 行则第一条 sm3 行必须是 audit.alg-switched、服务角色不能写 alg-switched、PUBLIC 不能执行 pgcrypto', () => {
  it('a new tenant under sm: every row is sm3 and its hash is SM3 of the v1 input (GB/T 32905 check of guling_sm3)', async () => {
    const d = await open({ init: 'sm' });
    expect((await d.q<{ h: string }>("select encode(guling_sm3('abc'::bytea), 'hex') as h"))[0]!.h).toBe('66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0');
    const t = await d.tenant();
    await audit(d, t);
    await audit(d, t);
    const rows = await chain(d, t);
    expect(rows.map((r) => r.alg)).toEqual(['sm3', 'sm3']);
    for (const r of rows) expect(r.hash).toBe(r.recomputed);
    // Tampering with the alg breaks the hash (the alg is part of the input).
    const [r0] = await d.q<{ h: string }>(
      `select encode(sha256(convert_to(concat_ws(E'\\n', 'guling-audit-v1', 'sha256', tenant_id::text, seq::text, ((extract(epoch from created_at) * 1000000)::bigint)::text, type, actor, target, payload, prev_hash), 'UTF8')), 'hex') as h from audit_events where tenant_id = $1 and seq = 1`,
      [t],
    );
    expect(r0!.h).not.toBe(rows[0]!.hash);
  });

  it('a sha256 head under the sm suite accepts only audit.alg-switched, which only the owner may write', async () => {
    const d = await open({ before: 1 });
    const t = (await d.q<{ id: string }>('select id from tenants limit 1'))[0]!.id;
    await audit(d, t);
    expect((await chain(d, t)).map((r) => r.alg)).toEqual(['sha256']);
    // The suite flips without the switch procedure (owner, guard allows intl → sm): ordinary rows are now refused.
    await d.q("update platform_crypto_suite set suite = 'sm'");
    await expect(audit(d, t)).rejects.toThrow(/must switch to sm3 first/);
    const app = d.as('guling_app');
    await expect(app.withTenant(t, (tx) => tx.query("insert into audit_events (tenant_id, type, actor, target, payload) values ($1, 'audit.alg-switched', 'system', 'audit', '{}')", [t]))).rejects.toThrow(/written only by the database functions/);
    await audit(d, t, 'audit.alg-switched');
    await audit(d, t);
    const rows = await chain(d, t);
    expect(rows.map((r) => [r.type, r.alg])).toEqual([
      ['member.updated', 'sha256'],
      ['audit.alg-switched', 'sm3'],
      ['member.updated', 'sm3'],
    ]);
    for (const r of rows) expect(r.hash).toBe(r.recomputed);
  });

  it('PUBLIC holds nothing on schema pgcrypto; service roles execute only guling_sm3', async () => {
    const d = await open({ init: 'intl' });
    const [r] = await d.q<{ usage: boolean; digest: boolean; app_digest: boolean; app_sm3: boolean; schema: string }>(
      `select has_schema_privilege('public', 'pgcrypto', 'USAGE') as usage,
              has_function_privilege('public', 'pgcrypto.digest(bytea, text)', 'EXECUTE') as digest,
              has_function_privilege('guling_app', 'pgcrypto.digest(bytea, text)', 'EXECUTE') as app_digest,
              has_function_privilege('guling_app', 'public.guling_sm3(bytea)', 'EXECUTE') as app_sm3,
              (select extnamespace::regnamespace::text from pg_extension where extname = 'pgcrypto') as schema`,
    );
    expect(r).toEqual({ usage: false, digest: false, app_digest: false, app_sm3: true, schema: 'pgcrypto' });
    const t = await d.tenant();
    const app = d.as('guling_app');
    await expect(app.withTenant(t, (tx) => tx.query("select pgcrypto.digest('abc'::bytea, 'sm3')"))).rejects.toThrow(/permission denied/);
  });
});

describe('REQ-AUD-003 按行 alg 校验、alg-switch-missing 与 alg-downgrade（核心与数据库结论相同）', () => {
  it('the core verifies the database chain across the switch with the sm allowed set, and refuses it with the intl set', async () => {
    const d = await open({ before: 1 });
    const t = (await d.q<{ id: string }>('select id from tenants limit 1'))[0]!.id;
    await audit(d, t);
    await d.q("update platform_crypto_suite set suite = 'sm'");
    await audit(d, t, 'audit.alg-switched');
    await audit(d, t);
    const rows = (await d.q<Parameters<typeof toAuditRow>[0]>(`select ${AUDIT_COLS} from audit_events where tenant_id = $1 order by seq`, [t])).map(toAuditRow);
    expect(verifyAuditChain(t, rows, verifiersFor(SM).auditAlgs)).toMatchObject({ ok: true, count: 3 });
    expect(verifyAuditChain(t, rows, verifiersFor(INTL).auditAlgs)).toMatchObject({ ok: false, seq: 2, reason: 'unknown-alg' });
    // Relabelling the switch row as an ordinary type is found by the core (and changes the hash input)
    expect(verifyAuditChain(t, rows.map((r) => (r.seq === 2 ? { ...r, type: 'member.updated' } : r)), verifiersFor(SM).auditAlgs)).toMatchObject({ ok: false, seq: 2, reason: 'alg-switch-missing' });
  });
});
