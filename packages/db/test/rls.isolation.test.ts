// Isolation tests against the compose PostgreSQL (fails, never skips, when the database is unavailable).
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, envelopeMode, MIGRATIONS_DIR, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';

const db = new Database(localDbConfig());
// Spec 019: the data plane's and the gateway's own roles.
const dp = new Database(localDbConfig('guling_dataplane'));
const gw = new Database(localDbConfig('guling_gateway'));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const suffix = randomUUID().slice(0, 8);
const T = { a: { id: '', code: `rls-a-${suffix}` }, b: { id: '', code: `rls-b-${suffix}` } };
const ids = { memberA: randomUUID(), memberB: randomUUID(), spaceA: randomUUID(), spaceB: randomUUID() };

beforeAll(async () => {
  await migrate(db);
  await db.withOwner(async (tx) => {
    for (const t of [T.a, T.b]) {
      const { rows } = await tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [t.code]);
      t.id = rows[0]!.id;
    }
    await tx.query("insert into members (id, tenant_id, login, display_name, password_hash) values ($1, $2, 'alice', 'Alice', 'h1'), ($3, $4, 'alice', 'Alice B', 'h2')", [ids.memberA, T.a.id, ids.memberB, T.b.id]);
    await tx.query("insert into spaces (id, tenant_id, name) values ($1, $2, 'cardio'), ($3, $4, 'cardio')", [ids.spaceA, T.a.id, ids.spaceB, T.b.id]);
  });
});

afterAll(async () => {
  await db.close();
  await dp.close();
  await gw.close();
});

/** Credentials reference a session (0003): create an instance and a session in tenant B. */
async function newSession(tenant: 'a' | 'b' = 'b'): Promise<{ session: string; instance: string }> {
  const instance = `rls-${randomUUID().slice(0, 12)}`;
  const session = randomUUID();
  const [tenantId, spaceId, memberId] = tenant === 'a' ? [T.a.id, ids.spaceA, ids.memberA] : [T.b.id, ids.spaceB, ids.memberB];
  await db.withTenant(tenantId, async (tx) => {
    await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host) values ($1, $2, 'k', 'v', 'd', 'h')", [instance, tenantId]);
    await tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose) values ($1, $2, $3, $4, $5, 'clinical')", [session, tenantId, spaceId, memberId, instance]);
    await tx.query("update sessions set status = 'active', kernel_session_id = 'k1' where id = $1", [session]);
  });
  return { session, instance };
}
const newSessionB = async () => (await newSession('b')).session;

const fp = (c: string) => c.repeat(64);

describe('REQ-TEN-001 行级安全', () => {
  it('without tenant context the application role sees no tenant rows', async () => {
    const rows = await db.withPlatform(async (tx) => (await tx.query('select id from members')).rows);
    expect(rows).toEqual([]);
  });

  it('a tenant context only exposes that tenant', async () => {
    const rows = await db.withTenant(T.a.id, async (tx) => (await tx.query<{ id: string; tenant_id: string }>('select id, tenant_id from members')).rows);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.tenant_id === T.a.id)).toBe(true);
    const leaked = await db.withTenant(T.a.id, async (tx) => (await tx.query('select 1 from members where id = $1', [ids.memberB])).rows);
    expect(leaked).toEqual([]);
  });

  it('cannot write rows for another tenant', async () => {
    await expect(
      db.withTenant(T.a.id, (tx) => tx.query("insert into members (tenant_id, login, display_name) values ($1, 'mallory', 'M')", [T.b.id])),
    ).rejects.toThrow(/row-level security/);
    await expect(db.withTenant(T.a.id, (tx) => tx.query("update spaces set name = 'x' where id = $1 returning id", [ids.spaceB]))).resolves.toMatchObject({ rowCount: 0 });
  });

  it('spec 003 tables: tenant A can neither read nor write tenant B rows', async () => {
    const { session, instance } = await newSession('b');
    await db.withTenant(T.b.id, async (tx) => {
      await tx.query("insert into session_events (tenant_id, session_id, seq, type, payload_enc) values ($1, $2, 1, 'user.message', decode(repeat('01', 40), 'hex'))", [T.b.id, session]);
      await tx.query("insert into instruction_texts (tenant_id, scope, scope_id, content, updated_by) values ($1, 'space', $2, 'b', $3)", [T.b.id, ids.spaceB, ids.memberB]);
    });
    const asA = (sql: string, params: unknown[]) => db.withTenant(T.a.id, async (tx) => (await tx.query(sql, params)).rows);
    expect(await asA('select 1 from kernel_instances where id = $1', [instance])).toEqual([]);
    expect(await asA('select 1 from sessions where id = $1', [session])).toEqual([]);
    expect(await asA('select 1 from session_events where session_id = $1', [session])).toEqual([]);
    expect(await asA('select 1 from instruction_texts where scope_id = $1', [ids.spaceB])).toEqual([]);
    expect(await asA("update sessions set status = 'closed' where id = $1 returning id", [session])).toEqual([]);
    expect(await asA("update kernel_instances set status = 'stopped' where id = $1 returning id", [instance])).toEqual([]);
    await expect(asA("insert into session_events (tenant_id, session_id, seq, type, payload_enc) values ($1, $2, 2, 'x', decode(repeat('01', 40), 'hex'))", [T.b.id, session])).rejects.toThrow(/row-level security/);
    await expect(asA("insert into instruction_texts (tenant_id, scope, scope_id, content, updated_by) values ($1, 'tenant', $1, 'x', $2)", [T.b.id, ids.memberA])).rejects.toThrow(/row-level security/);
    // Tenant A's own row cannot point at tenant B's session (composite foreign key).
    await expect(asA("insert into session_events (tenant_id, session_id, seq, type, payload_enc) values ($1, $2, 99, 'x', decode(repeat('01', 40), 'hex'))", [T.a.id, session])).rejects.toThrow(/foreign key/);
  });

  it('spec 004 approvals: tenant A can neither read nor write tenant B to-dos; the expiry sweep crosses tenants', async () => {
    const { session } = await newSession('b');
    const id = randomUUID();
    await db.withTenant(T.b.id, (tx) =>
      tx.query("insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title_enc, question_enc, options_enc, expires_at) values ($1, $2, $3, $4, $5, 'question', decode(repeat('01', 40), 'hex'), decode(repeat('01', 40), 'hex'), decode(repeat('01', 40), 'hex'), now() - interval '1 second')", [id, T.b.id, session, ids.spaceB, ids.memberB]),
    );
    const asA = (sql: string, params: unknown[]) => db.withTenant(T.a.id, async (tx) => (await tx.query(sql, params)).rows);
    expect(await asA('select 1 from approvals where id = $1', [id])).toEqual([]);
    expect(await asA("update approvals set status = 'answered' where id = $1 returning id", [id])).toEqual([]);
    await expect(asA("insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title_enc, question_enc, options_enc, expires_at) values ($1, $2, $3, $4, $5, 'question', decode(repeat('01', 40), 'hex'), decode(repeat('01', 40), 'hex'), decode(repeat('01', 40), 'hex'), now())", [randomUUID(), T.b.id, session, ids.spaceB, ids.memberB])).rejects.toThrow(/row-level security/);
    // The application role cannot rewrite the question (column grants).
    await expect(db.withTenant(T.b.id, (tx) => tx.query("update approvals set question_enc = decode(repeat('01', 40), 'hex') where id = $1", [id]))).rejects.toThrow(/permission denied/);
    const due = await db.withPlatform(async (tx) => (await tx.query<{ id: string; tenant_id: string }>('select tenant_id, id from ops_approvals_to_expire(1000)')).rows);
    expect(due).toContainEqual({ tenant_id: T.b.id, id });
    await db.withTenant(T.b.id, (tx) => tx.query("update approvals set status = 'expired', decided_at = now() where id = $1", [id]));
  });

  it('spec 007 model_catalog: tenant A can neither read nor write tenant B entries', async () => {
    await db.withTenant(T.b.id, (tx) => tx.query("insert into model_catalog (tenant_id, name, backend, backend_model, egress, updated_by) values ($1, 'b-model', 'sim', 'sim', false, $2)", [T.b.id, ids.memberB]));
    const asA = (sql: string, params: unknown[]) => db.withTenant(T.a.id, async (tx) => (await tx.query(sql, params)).rows);
    expect(await asA("select 1 from model_catalog where name = 'b-model'", [])).toEqual([]);
    expect(await asA("update model_catalog set egress = false where name = 'b-model' returning name", [])).toEqual([]);
    expect(await asA("delete from model_catalog where name = 'b-model' returning name", [])).toEqual([]);
    await expect(asA("insert into model_catalog (tenant_id, name, backend, backend_model, egress, updated_by) values ($1, 'x', 'sim', 'sim', false, $2)", [T.b.id, ids.memberA])).rejects.toThrow(/row-level security|foreign key/);
  });

  it('spec 012 entity_handles: tenant A can neither read nor write tenant B handles; the data-plane role cannot change or delete them; the server role has no access at all (spec 019)', async () => {
    const handle = `h_${'b'.repeat(20)}`;
    // Spec 021: the tenant's scheme is pinned (by the platform suite) before its first mapping.
    const scheme = (await dp.withTenant(T.b.id, (tx) => tx.query<{ s: number }>('select handle_scheme_pin() as s'))).rows[0]!.s;
    const row = [T.b.id, handle, 'synth:patient', scheme, Buffer.alloc(40, 7)];
    await dp.withTenant(T.b.id, (tx) => tx.query('insert into entity_handles (tenant_id, handle, namespace, scheme, sealed_enc) values ($1, $2, $3, $4, $5)', row));
    const asA = (sql: string, params: unknown[]) => dp.withTenant(T.a.id, async (tx) => (await tx.query(sql, params)).rows);
    expect(await asA('select 1 from entity_handles where handle = $1', [handle])).toEqual([]);
    await expect(asA('insert into entity_handles (tenant_id, handle, namespace, scheme, sealed_enc) values ($1, $2, $3, $4, $5)', [T.b.id, `h_${'c'.repeat(20)}`, 'synth:patient', 1, Buffer.alloc(40)])).rejects.toThrow(/row-level security/);
    await expect(dp.withTenant(T.b.id, (tx) => tx.query("update entity_handles set namespace = 'x:y' where handle = $1", [handle]))).rejects.toThrow(/permission denied/);
    await expect(dp.withTenant(T.b.id, (tx) => tx.query('delete from entity_handles where handle = $1', [handle]))).rejects.toThrow(/permission denied/);
    await expect(dp.withTenant(T.b.id, (tx) => tx.query("insert into entity_handles (tenant_id, handle, namespace, scheme, sealed_enc) values ($1, 'H_BAD', 'synth:patient', 1, $2)", [T.b.id, Buffer.alloc(40)]))).rejects.toThrow(/check constraint/);
    await expect(db.withTenant(T.b.id, (tx) => tx.query('select 1 from entity_handles'))).rejects.toThrow(/permission denied/);
  });

  it('spec 012 handle key fingerprints: registered once through the function only, then compared', async () => {
    await expect(dp.withPlatform((tx) => tx.query('select * from handle_key_fingerprints'))).rejects.toThrow(/permission denied/);
    try {
      const check = async (f: string) => (await dp.withPlatform((tx) => tx.query<{ ok: boolean }>('select register_handle_key(9::smallint, $1) as ok', [f]))).rows[0]!.ok;
      expect(await check(fp('a'))).toBe(true); // first registration
      expect(await check(fp('a'))).toBe(true);
      expect(await check(fp('b'))).toBe(false); // a different master key is refused
    } finally {
      await db.withOwner((tx) => tx.query('delete from handle_key_fingerprints where scheme = 9'));
    }
  });

  it('spec 013 model_usage: per-tenant counters, invisible to other tenants; the gateway lookup only finds live instances', async () => {
    const add = (tenantId: string) =>
      gw.withTenant(tenantId, (tx) =>
        tx.query(
          `insert into model_usage (tenant_id, day, model, backend, egress, outcome, requests, prompt_tokens) values ($1, current_date, 'guling-default', 'sim', false, 'ok', 1, 5)
           on conflict (tenant_id, day, model, backend, egress, outcome) do update set requests = model_usage.requests + 1, prompt_tokens = model_usage.prompt_tokens + excluded.prompt_tokens`,
          [tenantId],
        ),
      );
    await add(T.b.id);
    await add(T.b.id);
    expect((await db.withTenant(T.b.id, (tx) => tx.query<{ requests: string }>('select requests from model_usage'))).rows).toEqual([{ requests: '2' }]);
    expect((await db.withTenant(T.a.id, (tx) => tx.query('select 1 from model_usage'))).rows).toEqual([]);
    await expect(gw.withTenant(T.b.id, (tx) => tx.query('delete from model_usage'))).rejects.toThrow(/permission denied/);
    // Spec 019: the server only reads usage.
    await expect(db.withTenant(T.b.id, (tx) => tx.query("update model_usage set requests = 0"))).rejects.toThrow(/permission denied/);
    const { instance } = await newSession('b');
    const lookup = async () => (await gw.withPlatform((tx) => tx.query<{ tenant_id: string; egress_allowed: boolean; trial: boolean }>('select * from auth_model_instance($1, 30)', [instance]))).rows;
    // Spec 021: the algorithm of the instance's model credential (none issued here) and the glm3_ window flag.
    const intl = (await db.withOwner((tx) => tx.query<{ suite: string }>('select suite from platform_crypto_suite'))).rows[0]!.suite === 'intl';
    expect(await lookup()).toEqual([{ tenant_id: T.b.id, egress_allowed: false, trial: false, instance_class: 'space', domain_only: false, host_id: null, turn_window_open: false, kernel_version: 'v', composition_hash: null, member_id: null, space_id: null, model_key_alg: null, legacy_ok: intl }]);
    await db.withTenant(T.b.id, (tx) => tx.query("update kernel_instances set status = 'stopped' where id = $1", [instance]));
    expect(await lookup()).toEqual([]);
    // The egress switch: only through the function, only the tenant of the current context.
    await expect(db.withTenant(T.b.id, (tx) => tx.query('update tenants set egress_allowed = true where id = $1', [T.b.id]))).rejects.toThrow(/permission denied/);
    expect((await db.withTenant(T.b.id, (tx) => tx.query<{ before: boolean }>('select set_tenant_egress(true) as before'))).rows[0]!.before).toBe(false);
    const flags = (await db.withOwner((tx) => tx.query<{ id: string; egress_allowed: boolean }>('select id, egress_allowed from tenants where id = any($1)', [[T.a.id, T.b.id]]))).rows;
    expect(Object.fromEntries(flags.map((f) => [f.id, f.egress_allowed]))).toEqual({ [T.a.id]: false, [T.b.id]: true });
    await expect(db.withPlatform((tx) => tx.query('select set_tenant_egress(true)'))).rejects.toThrow(/tenant context/);
  });

  it('every table with a tenant_id column has row-level security enabled and forced', async () => {
    const rows = await db.withOwner(async (tx) =>
      (
        await tx.query<{ relname: string; on: boolean; forced: boolean }>(
          `select c.relname, c.relrowsecurity as on, c.relforcerowsecurity as forced from pg_class c
           join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid
           where n.nspname = 'public' and c.relkind = 'r' and a.attname = 'tenant_id' and not a.attisdropped`,
        )
      ).rows,
    );
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.filter((r) => !r.on || !r.forced).map((r) => r.relname)).toEqual([]);
  });

  it('rejects a malformed tenant id before touching the database', async () => {
    await expect(db.withTenant("x' or '1'='1", async () => 1)).rejects.toThrow('invalid tenant id');
  });
});

describe('REQ-TEN-002 列级权限防止提权', () => {
  it('the application role cannot set platform_admin or change a tenant code', async () => {
    await expect(db.withTenant(T.a.id, (tx) => tx.query('update members set platform_admin = true where id = $1', [ids.memberA]))).rejects.toThrow(/permission denied/);
    await expect(db.withPlatform((tx) => tx.query("update tenants set code = 'hijack' where id = $1", [T.a.id]))).rejects.toThrow(/permission denied/);
  });
});

describe('NFR-SEC-002 无租户上下文的查找函数', () => {
  it('login lookup needs the exact tenant code', async () => {
    const hit = await db.withPlatform(async (tx) => (await tx.query('select tenant_id, member_id from auth_login_lookup($1, $2)', [T.a.code, 'alice'])).rows);
    expect(hit).toEqual([{ tenant_id: T.a.id, member_id: ids.memberA }]);
    const miss = await db.withPlatform(async (tx) => (await tx.query('select 1 from auth_login_lookup($1, $2)', ['no-such-tenant', 'alice'])).rows);
    expect(miss).toEqual([]);
  });

  it('web session lookup returns only live sessions of active members', async () => {
    const live = `live-${suffix}`;
    const revoked = `revoked-${suffix}`;
    const expired = `expired-${suffix}`;
    await db.withTenant(T.a.id, async (tx) => {
      await tx.query("insert into web_sessions (token_hash, tenant_id, member_id, expires_at) values ($1, $4, $5, now() + interval '1 hour'), ($2, $4, $5, now() + interval '1 hour'), ($3, $4, $5, now() - interval '1 second')", [sha(live), sha(revoked), sha(expired), T.a.id, ids.memberA]);
      await tx.query('update web_sessions set revoked_at = now() where token_hash = $1', [sha(revoked)]);
    });
    const lookup = (t: string) => db.withPlatform(async (tx) => (await tx.query('select tenant_id, member_id from auth_web_session($1)', [sha(t)])).rows);
    expect(await lookup(live)).toEqual([{ tenant_id: T.a.id, member_id: ids.memberA }]);
    expect(await lookup(revoked)).toEqual([]);
    expect(await lookup(expired)).toEqual([]);
  });

  it('kernel credential lookup fails closed for revoked credentials and disabled members or spaces', async () => {
    const cred = `gls_${suffix}`;
    const session = await newSessionB();
    await db.withTenant(T.b.id, (tx) => tx.query("insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id) values ($1, $2, $3, $4, $5, 'inst-1')", [sha(cred), T.b.id, ids.memberB, ids.spaceB, session]));
    const lookup = () => db.withPlatform(async (tx) => (await tx.query('select tenant_id, session_id, instance_id from auth_kernel_credential($1)', [sha(cred)])).rows);
    expect(await lookup()).toEqual([{ tenant_id: T.b.id, session_id: session, instance_id: 'inst-1' }]);
    await db.withTenant(T.b.id, (tx) => tx.query("update spaces set status = 'disabled' where id = $1", [ids.spaceB]));
    expect(await lookup()).toEqual([]);
    await db.withTenant(T.b.id, (tx) => tx.query("update spaces set status = 'active' where id = $1", [ids.spaceB]));
    await db.withTenant(T.b.id, (tx) => tx.query("update members set status = 'disabled' where id = $1", [ids.memberB]));
    expect(await lookup()).toEqual([]);
    await db.withTenant(T.b.id, (tx) => tx.query("update members set status = 'active' where id = $1", [ids.memberB]));
    await db.withTenant(T.b.id, (tx) => tx.query("update sessions set status = 'starting' where id = $1", [session]));
    expect(await lookup()).toHaveLength(1); // DSH connects the tool bus during session/new, before activation
    await db.withTenant(T.b.id, (tx) => tx.query("update sessions set status = 'interrupted' where id = $1", [session]));
    expect(await lookup()).toEqual([]);
    await db.withTenant(T.b.id, (tx) => tx.query("update sessions set status = 'closed' where id = $1", [session]));
    expect(await lookup()).toEqual([]); // spec 003 review: the session itself is a gate (revoke may have failed)
    await db.withTenant(T.b.id, (tx) => tx.query("update sessions set status = 'active' where id = $1", [session]));
    expect(await lookup()).toHaveLength(1);
    await db.withTenant(T.b.id, (tx) => tx.query('update kernel_credentials set revoked_at = now() where credential_hash = $1', [sha(cred)]));
    expect(await lookup()).toEqual([]);
  });

  it('the session sweep lists expired sessions and sessions whose member was disabled, across tenants', async () => {
    const expired = await newSession('a');
    const ofDisabled = await newSession('b');
    const healthy = await newSession('b');
    // expires_at is not writable by the application role; the owner ages the row.
    await db.withOwner((tx) => tx.query("update sessions set expires_at = now() - interval '1 second' where id = $1", [expired.session]));
    const sweepIds = async () => new Map((await db.withPlatform(async (tx) => (await tx.query<{ id: string; reason: string }>('select id, reason from ops_sessions_to_close(1000)')).rows)).map((r) => [r.id, r.reason]));
    // Spec 017 review L4: a session whose member has neither membership nor a valid grant is due as well.
    let found = await sweepIds();
    expect(found.get(healthy.session)).toBe('access-ended');
    await db.withOwner((tx) => tx.query("insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, '{member}') on conflict do nothing", [T.b.id, ids.spaceB, ids.memberB]));
    found = await sweepIds();
    expect(found.get(expired.session)).toBe('expired');
    expect(found.has(healthy.session)).toBe(false);
    await db.withTenant(T.b.id, (tx) => tx.query("update members set status = 'disabled' where id = $1", [ids.memberB]));
    found = await sweepIds();
    expect(found.get(ofDisabled.session)).toBe('access-ended');
    await db.withTenant(T.b.id, (tx) => tx.query("update members set status = 'active' where id = $1", [ids.memberB]));
    for (const [t, s] of [[T.a.id, expired.session], [T.b.id, ofDisabled.session], [T.b.id, healthy.session]] as const) {
      await db.withTenant(t, (tx) => tx.query("update sessions set status = 'closed' where id = $1", [s]));
    }
    await db.withOwner((tx) => tx.query('delete from space_members where space_id = $1 and member_id = $2', [ids.spaceB, ids.memberB]));
  });

  it('expired kernel credentials are rejected', async () => {
    const cred = `gls_exp_${suffix}`;
    const session = await newSessionB();
    await db.withTenant(T.b.id, (tx) => tx.query("insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id, expires_at) values ($1, $2, $3, $4, $5, 'inst-1', now() - interval '1 second')", [sha(cred), T.b.id, ids.memberB, ids.spaceB, session]));
    expect(await db.withPlatform(async (tx) => (await tx.query('select 1 from auth_kernel_credential($1)', [sha(cred)])).rows)).toEqual([]);
  });

  it('concurrent failed logins all count (atomic lockout)', async () => {
    const { PgLoginStore } = await import('../src/repos.ts');
    const store = new PgLoginStore(db);
    await Promise.all(Array.from({ length: 4 }, () => store.recordFailure(T.a.id, ids.memberA, 5, 15)));
    const r = await store.lookup(T.a.code, 'alice');
    expect(r?.failedLogins).toBe(4);
    await store.recordFailure(T.a.id, ids.memberA, 5, 15);
    const locked = await store.lookup(T.a.code, 'alice');
    expect([locked?.failedLogins, locked?.lockedUntil !== null]).toEqual([0, true]);
  });

  it('the password rehash is compare-and-set on the verified hash: a concurrent change wins, one of two racing rewrites lands (spec 021 AC11)', async () => {
    const { PgLoginStore } = await import('../src/repos.ts');
    const store = new PgLoginStore(db);
    const member = randomUUID();
    await db.withOwner((tx) => tx.query("insert into members (id, tenant_id, login, display_name, password_hash) values ($1, $2, $3, 'Rehash', 'scrypt$old')", [member, T.a.id, `rehash-${suffix}`]));
    const stored = async () => (await db.withOwner((tx) => tx.query<{ h: string | null }>('select password_hash as h from members where id = $1', [member]))).rows[0]!.h;
    // The login verified 'scrypt$old'; meanwhile an administrator reset the password: the rewrite does not apply.
    await db.withOwner((tx) => tx.query("update members set password_hash = 'scrypt$reset' where id = $1", [member]));
    expect(await store.updatePasswordHash(T.a.id, member, 'scrypt$old', 'pbkdf2-sm3$stale')).toBe(false);
    expect(await stored()).toBe('scrypt$reset');
    // Two logins with the same verified hash rewrite concurrently: exactly one lands.
    const results = await Promise.all([store.updatePasswordHash(T.a.id, member, 'scrypt$reset', 'pbkdf2-sm3$one'), store.updatePasswordHash(T.a.id, member, 'scrypt$reset', 'pbkdf2-sm3$two')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(['pbkdf2-sm3$one', 'pbkdf2-sm3$two']).toContain(await stored());
    // Another tenant's context sees no row (RLS); a cleared password is never set again.
    const current = (await stored())!;
    expect(await store.updatePasswordHash(T.b.id, member, current, 'pbkdf2-sm3$other')).toBe(false);
    await db.withOwner((tx) => tx.query('update members set password_hash = null where id = $1', [member]));
    expect(await store.updatePasswordHash(T.a.id, member, current, 'pbkdf2-sm3$after-clear')).toBe(false);
    expect(await stored()).toBe(null);
  });

  it('a credential cannot reference a session that does not exist (0003 foreign key)', async () => {
    await expect(
      db.withTenant(T.b.id, (tx) => tx.query("insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id) values ($1, $2, $3, $4, $5, 'x')", [sha(randomUUID()), T.b.id, ids.memberB, ids.spaceB, randomUUID()])),
    ).rejects.toThrow(/foreign key/);
  });

  it('the startup reconciliation function lists live instances across tenants without exposing other data', async () => {
    await newSessionB();
    const rows = await db.withPlatform(async (tx) => (await tx.query<Record<string, unknown>>('select * from ops_live_instances()')).rows);
    expect(rows.length).toBeGreaterThan(0);
    expect(Object.keys(rows[0]!).toSorted()).toEqual(['host', 'id', 'status', 'tenant_id']);
  });

  it('lookup functions are not executable by PUBLIC', async () => {
    const rows = await db.withOwner(
      async (tx) =>
        (
          await tx.query<{ f: string; pub: boolean }>(
            "select p.proname as f, coalesce(bool_or(a.grantee = 0), false) as pub from pg_proc p left join lateral aclexplode(p.proacl) a on true where p.proname like 'auth\\_%' group by p.proname",
          )
        ).rows,
    );
    expect(rows.map((r) => r.f).toSorted()).toEqual(['auth_data_mount', 'auth_kernel_credential', 'auth_login_lookup', 'auth_model_instance', 'auth_pkg_author', 'auth_pkg_instance', 'auth_stamp_host', 'auth_tool_context', 'auth_web_session']);
    const ops = await db.withOwner(async (tx) => (await tx.query<{ pub: boolean }>("select p.proname, coalesce(bool_or(a.grantee = 0), false) as pub from pg_proc p left join lateral aclexplode(p.proacl) a on true where p.proname like 'ops\\_%' group by p.proname")).rows);
    // + ops_stale_tool_writes (spec 010), ops_space_grants_to_expire, ops_break_glass_to_end (spec 017), ops_model_key_versions (spec 019),
    // ops_dek_rewrap, ops_dek_retire_current (spec 020), ops_kernel_permissions_overdue (spec 040); ops_crypto_plaintext_counts, ops_crypto_pending_counts and
    // ops_backfill_window only during the backfill window (0019 → 0020); ops_crypto_switch_to_sm, ops_crypto_switch_busy
    // and ops_crypto_switch_resume (spec 021, migration 0031 — after the backfill window, so present only in the final mode).
    // + ops_bench_host_pin (spec 022, migration 0034: the benchmark host registration, owner connection only);
    // + ops_executors_to_expire, ops_executors_unfinished (spec 024, migration 0039).
    expect(ops).toHaveLength((await envelopeMode(db)) === 'legacy' ? 16 : 16);
    expect(ops.every((o) => o.pub === false)).toBe(true);
    const reg = await db.withOwner(async (tx) => (await tx.query<{ pub: boolean }>("select coalesce(bool_or(a.grantee = 0), false) as pub from pg_proc p left join lateral aclexplode(p.proacl) a on true where p.proname = 'register_handle_key' group by p.proname")).rows);
    expect(reg).toEqual([{ pub: false }]);
    expect(rows.every((r) => r.pub === false)).toBe(true);
  });
});

describe('REQ-TEN-001 迁移', () => {
  it('is idempotent', async () => {
    expect(await migrate(db)).toEqual([]);
  });

  it('refuses a modified applied migration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mig-'));
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    writeFileSync(join(dir, '0001_tenancy.sql'), '-- tampered\n');
    await expect(migrate(db, dir)).rejects.toThrow(/modified after being applied/);
  });

  it('every business column carries a data level and encryption comment', async () => {
    const rows = await db.withOwner(
      async (tx) =>
        (
          await tx.query<{ col: string; comment: string | null }>(
            "select c.table_name || '.' || c.column_name as col, col_description((quote_ident(c.table_name))::regclass, c.ordinal_position) as comment from information_schema.columns c where c.table_schema = 'public' and c.table_name <> 'schema_migrations'",
          )
        ).rows,
    );
    expect(rows.length).toBeGreaterThan(30);
    expect(rows.filter((r) => !/^L[0-3] 加密:(是|否) /.test(r.comment ?? '')).map((r) => r.col)).toEqual([]);
  });
});

const hmac = (c: string) => c.repeat(64);
// Spec 021: bind_member_idp takes the subject HMAC algorithm, which must be the platform suite's.
// (The stack's database is migrated by pnpm stack:up before any isolation test runs.)
const A = (await db.withOwner((tx) => tx.query<{ a: string }>("select case suite when 'sm' then 'sm3' else 'sha256' end as a from platform_crypto_suite"))).rows[0]!.a;
const member = async (tenantId: string, login: string, extra = '') => {
  const id = randomUUID();
  await db.withOwner((tx) => tx.query(`insert into members (id, tenant_id, login, display_name${extra ? ', tenant_roles' : ''}) values ($1, $2, $3, $3${extra ? ", '{tenant_admin}'" : ''})`, [id, tenantId, login]));
  return id;
};
const row = async (tenantId: string, id: string) =>
  (await db.withOwner((tx) => tx.query<{ sso_enabled: boolean; idp_issuer: string | null; idp_subject_hmac: string | null }>('select sso_enabled, idp_issuer, idp_subject_hmac from members where tenant_id = $1 and id = $2', [tenantId, id]))).rows[0]!;
const asTenant = (tenantId: string, sql: string, params: unknown[]) => db.withTenant(tenantId, (tx) => tx.query(sql, params));

describe('REQ-TEN-003 成员单点登录绑定（规格 016，迁移 0014）', () => {
  it('the application role can neither insert nor update the new columns directly', async () => {
    await expect(asTenant(T.a.id, "insert into members (tenant_id, login, display_name, sso_enabled) values ($1, 'x-sso', 'x', true)", [T.a.id])).rejects.toThrow(/permission denied/);
    await expect(asTenant(T.a.id, 'update members set sso_enabled = true where id = $1', [ids.memberA])).rejects.toThrow(/permission denied/);
    await expect(asTenant(T.a.id, "update members set idp_issuer = 'i', idp_subject_hmac = $2 where id = $1", [ids.memberA, hmac('a')])).rejects.toThrow(/permission denied/);
  });

  it('enables SSO, binds once, and only in the current tenant', async () => {
    const m = await member(T.a.id, `sso-${suffix}`);
    // Not yet enabled: binding writes nothing.
    expect((await asTenant(T.a.id, 'select bind_member_idp($1, $2, $3, $4) as ok', [m, 'https://idp.a', hmac('a'), A])).rows[0]).toEqual({ ok: false });
    expect((await asTenant(T.a.id, 'select * from set_member_sso($1, true)', [m])).rows[0]).toEqual({ before: false, cleared: false });
    // Another tenant's context cannot bind (or enable) this member.
    expect((await asTenant(T.b.id, 'select bind_member_idp($1, $2, $3, $4) as ok', [m, 'https://idp.b', hmac('b'), A])).rows[0]).toEqual({ ok: false });
    await expect(asTenant(T.b.id, 'select * from set_member_sso($1, true)', [m])).rejects.toThrow(/member not found/);
    // Two concurrent first logins: exactly one binds.
    const results = await Promise.all([
      asTenant(T.a.id, 'select bind_member_idp($1, $2, $3, $4) as ok', [m, 'https://idp.a', hmac('a'), A]),
      asTenant(T.a.id, 'select bind_member_idp($1, $2, $3, $4) as ok', [m, 'https://idp.a', hmac('c'), A]),
    ]);
    expect(results.map((r) => (r.rows[0] as { ok: boolean }).ok).toSorted()).toEqual([false, true]);
    expect((await row(T.a.id, m)).idp_issuer).toBe('https://idp.a');
    // Already bound: a later bind writes nothing.
    expect((await asTenant(T.a.id, 'select bind_member_idp($1, $2, $3, $4) as ok', [m, 'https://idp.a', hmac('d'), A])).rows[0]).toEqual({ ok: false });
    // Turning SSO off clears the binding.
    expect((await asTenant(T.a.id, 'select * from set_member_sso($1, false)', [m])).rows[0]).toEqual({ before: true, cleared: true });
    expect(await row(T.a.id, m)).toEqual({ sso_enabled: false, idp_issuer: null, idp_subject_hmac: null });
    await expect(db.withTenant(T.a.id, (tx) => tx.query('select bind_member_idp($1, $2, $3, $4)', [m, 'https://idp.a', hmac('a'), A])).then(() => db.withPlatform((tx) => tx.query('select bind_member_idp($1, $2, $3, $4)', [m, 'i', hmac('a'), A])))).rejects.toThrow(/tenant context/);
  });

  it('privileged members are never SSO members: refused on enable, not bindable, switched off when promoted', async () => {
    const admin = await member(T.a.id, `sso-adm-${suffix}`, 'admin');
    await expect(asTenant(T.a.id, 'select * from set_member_sso($1, true)', [admin])).rejects.toThrow(/privileged member/);
    const m = await member(T.a.id, `sso-pro-${suffix}`);
    await asTenant(T.a.id, 'select * from set_member_sso($1, true)', [m]);
    await asTenant(T.a.id, 'select bind_member_idp($1, $2, $3, $4)', [m, 'https://idp.a', hmac('e'), A]);
    // Promotion through the ordinary role update: the trigger switches SSO off and clears the binding.
    await asTenant(T.a.id, "update members set tenant_roles = '{tenant_admin}' where id = $1", [m]);
    expect(await row(T.a.id, m)).toEqual({ sso_enabled: false, idp_issuer: null, idp_subject_hmac: null });
    expect((await asTenant(T.a.id, 'select bind_member_idp($1, $2, $3, $4) as ok', [m, 'https://idp.a', hmac('e'), A])).rows[0]).toEqual({ ok: false });
  });

  it('one (issuer, subject) binds at most one member of a tenant', async () => {
    const [m1, m2] = [await member(T.a.id, `sso-u1-${suffix}`), await member(T.a.id, `sso-u2-${suffix}`)];
    for (const m of [m1, m2]) await asTenant(T.a.id, 'select * from set_member_sso($1, true)', [m]);
    await asTenant(T.a.id, 'select bind_member_idp($1, $2, $3, $4)', [m1, 'https://idp.a', hmac('f'), A]);
    await expect(asTenant(T.a.id, 'select bind_member_idp($1, $2, $3, $4)', [m2, 'https://idp.a', hmac('f'), A])).rejects.toThrow(/members_idp_unique/);
  });
});
