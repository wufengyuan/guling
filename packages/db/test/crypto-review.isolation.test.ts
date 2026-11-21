// Spec 021 security re-review (migration 0033), on throw-away databases: M2 — an old-prefix (SHA-256) credential is
// accepted under sm only for rows created before the switch and within 24 hours of it, enforced by the lookup functions
// themselves (and new rows must match the platform suite); L2 — every kernel permission request 0033 expires gets an audit
// row in its tenant's chain. Synthetic data only.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { suiteDb, type SuiteDb } from './crypto-fixtures.ts';
import { scratchDb, type ScratchDb } from './scratch-db.ts';

const opened: (SuiteDb | ScratchDb)[] = [];
afterAll(async () => {
  await Promise.all(opened.map((d) => d.drop()));
});
const hex = () => randomBytes(32).toString('hex');

describe('NFR-SEC-003 sm 下切换后签发的旧前缀凭据被拒', () => {
  it('NFR-SEC-003 sm 下切换后签发的旧前缀凭据被拒', async () => {
    const d = await suiteDb({ before: 1 });
    opened.push(d);
    const t = (await d.q<{ id: string }>('select id from tenants limit 1'))[0]!.id;
    const m = (await d.q<{ id: string }>("insert into members (tenant_id, login, display_name) values ($1, 'cr-m', '成员（合成）') returning id", [t]))[0]!.id;
    const session = (hash: string, alg?: string, createdAgo = '0 seconds') =>
      d.q(`insert into web_sessions (token_hash, tenant_id, member_id, created_at, expires_at${alg === undefined ? '' : ', hash_alg'}) values ($1, $2, $3, now() - $4::interval, now() + interval '7 days'${alg === undefined ? '' : ', $5'})`, alg === undefined ? [hash, t, m, createdAgo] : [hash, t, m, createdAgo, alg]);
    const found = async (hash: string) => (await d.q('select * from auth_web_session($1)', [hash])).length;
    const setSwitched = (ago: string) =>
      d.raw(`alter table platform_crypto_suite disable trigger platform_crypto_suite_guard; update platform_crypto_suite set suite = 'sm', switched_at = now() - '${ago}'::interval, finalized_at = now(); alter table platform_crypto_suite enable trigger platform_crypto_suite_guard;`);

    // intl: only sha256 rows exist and are accepted; an sm3 row cannot be registered.
    const before = hex();
    await session(before, undefined, '2 hours');
    expect(await found(before)).toBe(1);
    await expect(session(hex(), 'sm3')).rejects.toThrow(/hash_alg sm3 does not match the platform suite intl/);

    // The switch one hour ago: the pre-switch gws_ row is accepted within the 24-hour window.
    await setSwitched('1 hour');
    expect(await found(before)).toBe(1);
    // A gws_ (sha256) credential issued after the switch cannot be registered…
    await expect(session(hex())).rejects.toThrow(/hash_alg sha256 does not match the platform suite sm/);
    // …and even if one exists (trigger bypassed by the owner), the lookup function refuses it.
    const forged = hex();
    await d.raw('alter table web_sessions disable trigger web_sessions_hash_alg');
    await session(forged);
    await d.raw('alter table web_sessions enable trigger web_sessions_hash_alg');
    expect(await found(forged)).toBe(0);
    // gws2_ (sm3) rows are accepted.
    const fresh = hex();
    await session(fresh, 'sm3');
    expect(await found(fresh)).toBe(1);
    // After the window the pre-switch row is refused too.
    await setSwitched('25 hours');
    expect(await found(before)).toBe(0);
    expect(await found(fresh)).toBe(1);
    // The other credential lookups apply the same rule (function bodies).
    for (const fn of ['auth_kernel_credential', 'auth_tool_context', 'auth_data_mount', 'auth_web_session']) {
      const [src] = await d.q<{ src: string }>('select prosrc as src from pg_proc where proname = $1', [fn]);
      expect(src!.src, fn).toMatch(/public\.credential_hash_ok\([a-z]\.hash_alg, [a-z]\.created_at\)/);
    }
  });
});

describe('REQ-AUD-001 0033 过期的内核权限待办写审计', () => {
  it('REQ-AUD-001 0033 过期的内核权限待办写审计', async () => {
    const s = await scratchDb('0031');
    opened.push(s);
    const q = async <R extends Record<string, unknown>>(sql: string, params: unknown[] = []) => (await s.owner.withOwner((tx) => tx.query<R>(sql, params))).rows;
    const t = (await q<{ id: string }>("insert into tenants (code, name) values ('cr-k', 'cr-k') returning id"))[0]!.id;
    await s.migrateTo('0032');
    const m = (await q<{ id: string }>("insert into members (tenant_id, login, display_name) values ($1, 'cr-k', '成员（合成）') returning id", [t]))[0]!.id;
    const sp = (await q<{ id: string }>("insert into spaces (tenant_id, name) values ($1, 'synthetic') returning id", [t]))[0]!.id;
    await q("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host) values ('pi-cr', $1, 'k', 'v', 'd', 'h')", [t]);
    const sess = randomUUID();
    await q("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, 'pi-cr', 'clinical', 'active')", [sess, t, sp, m]);
    const approval = (kind: string, callId: string | null, input: Buffer | null) =>
      q(`insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title_enc, question_enc, options_enc, expires_at, kernel_tool_call_id, kernel_input_sha256)
         values ($1, $2, $3, $4, $5, $6, $7, $7, $7, now() + interval '10 minutes', $8, $9) returning id`, [randomUUID(), t, sess, sp, m, kind, randomBytes(40), callId, input]);
    const pending = (await approval('kernel-permission', 'call_1', randomBytes(32)))[0]!.id as string;
    const other = (await approval('question', null, null))[0]!.id as string;
    const auditBefore = (await q('select 1 from audit_events where tenant_id = $1', [t])).length;
    await s.migrateTo('0033');
    expect((await q<{ status: string }>('select status from approvals where id = $1', [pending]))[0]!.status).toBe('expired');
    expect((await q<{ status: string }>('select status from approvals where id = $1', [other]))[0]!.status).toBe('pending');
    const rows = await q<{ type: string; actor: string; target: string; payload: string }>('select type, actor, target, payload from audit_events where tenant_id = $1 order by seq', [t]);
    expect(rows).toHaveLength(auditBefore + 1);
    const row = rows.at(-1)!;
    expect(row).toMatchObject({ type: 'kernel.permission-decided', actor: 'system', target: pending });
    expect(JSON.parse(row.payload)).toEqual({ approvalId: pending, by: 'migration-0033', result: 'reject', sessionId: sess });
    // The payload is canonical (sorted keys, no spaces) and carries no digest.
    expect(row.payload).toBe(JSON.stringify({ approvalId: pending, by: 'migration-0033', result: 'reject', sessionId: sess }));
  });
});
