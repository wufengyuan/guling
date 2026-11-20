// Spec 040 (migration 0024): capability policy, profile preparation records (the package source's authorised view), kernel
// permission approvals, the instance-level model turn window, turn_seen_at, auth_pkg_instance and the guling_pkgsrc role.
// Synthetic data only.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';
import { effectivePrivileges } from './privileges.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const gateway = new Database(localDbConfig('guling_gateway'));
const dataPlane = new Database(localDbConfig('guling_dataplane'));
const pkgsrc = new Database(localDbConfig('guling_pkgsrc'));
let A: Seed;
let B: Seed;
const tag = randomUUID().slice(0, 6);
const hostA = `pc-${tag}-a`;
const hostB = `pc-${tag}-b`;
const hash32 = (s: string) => createHash('sha256').update(s).digest();
const iid = () => `pc-${randomUUID().slice(0, 12)}`;
const sha = () => randomBytes(32).toString('hex');

async function personal(seed: Seed, o: { host?: string; purpose?: string; policy?: string } = {}): Promise<string> {
  const id = iid();
  // One live personal instance per (member, space, purpose): earlier tests' instances of the same key are stopped.
  await app.withTenant(seed.tenantId, (tx) =>
    tx.query("update kernel_instances set status = 'stopped' where instance_class = 'personal' and member_id = $1 and space_id = $2 and purpose = $3 and status in ('starting', 'ready', 'draining')", [seed.memberId, seed.spaceId, o.purpose ?? 'clinical']),
  );
  await app.withTenant(seed.tenantId, (tx) =>
    tx.query(
      `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, status, capability_policy)
       values ($1, $2, 'pk', 'v', 'd', 'http://h', 'personal', $3, $4, $5, $6, $7, 'ready', $8)`,
      [id, seed.tenantId, o.host ?? hostA, seed.memberId, seed.spaceId, o.purpose ?? 'clinical', hash32(id), o.policy ?? 'personal'],
    ),
  );
  return id;
}
async function session(seed: Seed, instanceId: string): Promise<string> {
  const id = randomUUID();
  await app.withTenant(seed.tenantId, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, 'clinical', 'active')", [id, seed.tenantId, seed.spaceId, seed.memberId, instanceId]));
  return id;
}
async function prep(seed: Seed, instanceId: string, o: { generation?: number; attempt?: number; plugins?: unknown[]; startedAgo?: number } = {}): Promise<string> {
  const id = randomUUID();
  await app.withTenant(seed.tenantId, (tx) =>
    tx.query(
      `insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins, started_at)
       values ($1, $2, $3, $4, $5, '0.2.2-rc.1', 'personal', $6, $7, now() - make_interval(secs => $8))`,
      [id, seed.tenantId, instanceId, o.generation ?? 1, o.attempt ?? 1, hash32(id), JSON.stringify(o.plugins ?? []), o.startedAgo ?? 0],
    ),
  );
  return id;
}
const pin = (seed: Seed, host: string) =>
  app.withTenant(seed.tenantId, (tx) => tx.query("select runtime_host_pin($1, $2, 'personal', $3, $4, $5)", [host, seed.tenantId, '-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----', `kid${randomUUID().slice(0, 8)}`, `sup-${host}`]));

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'pca');
  B = await seedTenant(owner, 'pcb');
  await pin(A, hostA);
  await pin(B, hostB);
});
afterAll(async () => {
  await owner.withOwner((tx) => tx.query("update tenants set status = 'active' where id = any($1)", [[A.tenantId, B.tenantId]]));
  await owner.withOwner((tx) => tx.query('delete from runtime_host_pins where host_id = any($1)', [[hostA, hostB]]));
  await Promise.all([owner.close(), app.close(), gateway.close(), dataPlane.close(), pkgsrc.close()]);
});

describe('AC1 能力策略', () => {
  it('REQ-KER-010 非个人实例的能力策略只能为 baseline', async () => {
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update kernel_instances set capability_policy = 'personal' where id = $1", [A.instanceId]))).rejects.toThrow(/policy_class/);
    const p = await personal(A, { purpose: 'research', policy: 'personal-no-local-tools' });
    await app.withTenant(A.tenantId, (tx) => tx.query("update kernel_instances set capability_policy = 'personal', profile_generation = 2 where id = $1", [p]));
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update kernel_instances set capability_policy = 'other' where id = $1", [p]))).rejects.toThrow();
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('update kernel_instances set profile_generation = 0 where id = $1', [p]))).rejects.toThrow();
  });
});

describe('AC5 准备记录', () => {
  it('REQ-KER-011 准备记录的 RLS、复合外键、attempt 与 outcome 约束', async () => {
    const p = await personal(A, { purpose: 'qc_audit' });
    const id = await prep(A, p);
    // RLS: another tenant sees nothing and cannot insert for A's instance (with check + composite FK).
    expect((await app.withTenant(B.tenantId, (tx) => tx.query('select 1 from profile_preparations where id = $1', [id]))).rowCount).toBe(0);
    await expect(app.withTenant(B.tenantId, (tx) => tx.query(
      "insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins) values ($1, $2, $3, 1, 1, 'v', 'personal', $4, '[]')",
      [randomUUID(), A.tenantId, p, hash32('x')]))).rejects.toThrow(/row-level security/);
    await expect(app.withTenant(B.tenantId, (tx) => tx.query(
      "insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins) values ($1, $2, $3, 1, 1, 'v', 'personal', $4, '[]')",
      [randomUUID(), B.tenantId, p, hash32('x')]))).rejects.toThrow(/foreign key/);
    // attempt ≥ 1 (verify-only starts take the next number) and unique (instance, generation, attempt)
    await prep(A, p, { attempt: 4 });
    await expect(prep(A, p, { attempt: 0 })).rejects.toThrow(/attempt/);
    await expect(prep(A, p, { attempt: 1 })).rejects.toThrow(/duplicate key/);
    // outcome: terminal needs finished_at; failed needs a failure code; once terminal it is final.
    const upd = (sql: string) => app.withTenant(A.tenantId, (tx) => tx.query(`update profile_preparations set ${sql} where id = $1`, [id]));
    await expect(upd("outcome = 'ok'")).rejects.toThrow(/check constraint/);
    await expect(upd("outcome = 'failed', finished_at = now()")).rejects.toThrow(/check constraint/);
    await expect(upd("outcome = 'weird', finished_at = now()")).rejects.toThrow();
    await upd("outcome = 'failed', failure_code = 'verify-timeout', finished_at = now(), duration_ms = 61000");
    await expect(upd("outcome = 'ok', failure_code = null")).rejects.toThrow(/final/);
    await expect(upd('duration_ms = 1')).rejects.toThrow(/final/);
    // column-level update only: identity and plugin set are not writable by the server
    for (const col of ['generation = 9', 'attempt = 2', "plugins = '[]'", 'started_at = now()', 'tenant_id = tenant_id']) {
      const other = await prep(A, p, { generation: 50 + Math.floor(Math.random() * 1000) });
      await expect(app.withTenant(A.tenantId, (tx) => tx.query(`update profile_preparations set ${col} where id = $1`, [other]))).rejects.toThrow(/permission denied/);
    }
    // delete is allowed (retention of the last 20)
    expect((await app.withTenant(A.tenantId, (tx) => tx.query('delete from profile_preparations where id = $1', [id]))).rowCount).toBe(1);
  });
});

describe('AC10 内核权限待办', () => {
  it('REQ-APR-005 kernel-permission 当且仅当两列同非空', async () => {
    const s = await session(A, A.instanceId);
    // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this case
    const enc = () => randomBytes(40);
    const ins = (kind: string, callId: string | null, inputSha: Buffer | null) => app.withTenant(A.tenantId, (tx) => tx.query(
      `insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title_enc, question_enc, options_enc, expires_at, kernel_tool_call_id, kernel_input_sha256)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + interval '10 minutes', $10, $11)`,
      [randomUUID(), A.tenantId, s, A.spaceId, A.memberId, kind, enc(), enc(), enc(), callId, inputSha]));
    await expect(ins('kernel-permission', 'call_1', hash32('in'))).resolves.toBeDefined();
    await expect(ins('kernel-permission', null, null)).rejects.toThrow(/kernel_permission_fields/);
    await expect(ins('kernel-permission', 'call_2', null)).rejects.toThrow(/kernel_permission_fields/);
    await expect(ins('question', 'call_3', hash32('in'))).rejects.toThrow(/kernel_permission_fields/);
    await expect(ins('question', null, hash32('in'))).rejects.toThrow(/kernel_permission_fields/);
    await expect(ins('kernel-permission', 'bad\nid', hash32('in'))).rejects.toThrow(/kernel_tool_call_id/);
    await expect(ins('kernel-permission', 'x'.repeat(129), hash32('in'))).rejects.toThrow(/kernel_tool_call_id/);
    await expect(ins('kernel-permission', 'call_4', randomBytes(31))).rejects.toThrow(/kernel_input_sha256/);
    await expect(ins('question', null, null)).resolves.toBeDefined();
  });
});

describe('AC14 回合窗口', () => {
  it('NFR-SEC-008 auth_model_instance 的 turn_window_open：回合中、回合标记过期、宽限期内外、30 分钟上限', async () => {
    const inst = await personal(B, { host: hostB, purpose: 'qc_audit' });
    const s = await session(B, inst);
    const open = async (grace = 30) => (await gateway.withPlatform((tx) => tx.query<{ turn_window_open: boolean }>('select turn_window_open from auth_model_instance($1, $2)', [inst, grace]))).rows[0]!.turn_window_open;
    expect(await open()).toBe(false);
    await app.withTenant(B.tenantId, (tx) => tx.query('update sessions set turn_id = gen_random_uuid(), turn_started_at = now() where id = $1', [s]));
    const seen = (await owner.withOwner((tx) => tx.query<{ eq: boolean }>('select turn_seen_at = turn_started_at as eq from sessions where id = $1', [s]))).rows[0]!.eq;
    expect(seen).toBe(true);
    expect(await open()).toBe(true);
    // turn_seen_at not refreshed for > 120 s: not in a turn
    await owner.withOwner((tx) => tx.query("update sessions set turn_seen_at = now() - interval '121 seconds' where id = $1", [s]));
    expect(await open()).toBe(false);
    // refresh (only turn_seen_at) keeps the turn
    await app.withTenant(B.tenantId, (tx) => tx.query('update sessions set turn_seen_at = now() where id = $1', [s]));
    expect(await open()).toBe(true);
    // 30-minute cap on turn_started_at
    await owner.withOwner((tx) => tx.query("update sessions set turn_started_at = now() - interval '31 minutes', turn_seen_at = now() where id = $1", [s]));
    expect(await open()).toBe(false);
    // turn ended: grace window from last_turn_ended_at
    await app.withTenant(B.tenantId, (tx) => tx.query('update sessions set turn_id = null, turn_started_at = null where id = $1', [s]));
    expect((await owner.withOwner((tx) => tx.query<{ v: Date | null }>('select turn_seen_at as v from sessions where id = $1', [s]))).rows[0]!.v).toBeNull();
    await app.withTenant(B.tenantId, (tx) => tx.query("update kernel_instances set last_turn_ended_at = now() - interval '20 seconds' where id = $1", [inst]));
    expect(await open(30)).toBe(true);
    expect(await open(10)).toBe(false);
    expect(await open(0)).toBe(false);
    await expect(open(-1)).rejects.toThrow(/grace-out-of-range/);
    await expect(open(301)).rejects.toThrow(/grace-out-of-range/);
    // turn_seen_at cannot exist without a turn
    await app.withTenant(B.tenantId, (tx) => tx.query('update sessions set turn_seen_at = now() where id = $1', [s]));
    expect((await owner.withOwner((tx) => tx.query<{ v: Date | null }>('select turn_seen_at as v from sessions where id = $1', [s]))).rows[0]!.v).toBeNull();
    // no session violates the pair constraint (backfill)
    expect((await owner.withOwner((tx) => tx.query('select 1 from sessions where (turn_started_at is null) <> (turn_seen_at is null)'))).rowCount).toBe(0);
  });

  it('NFR-SEC-008 auth_tool_context 的 turn_active 另要求 turn_seen_at 在 120 秒内', async () => {
    const inst = await personal(B, { host: hostB, purpose: 'research' });
    const s = await session(B, inst);
    const cred = createHash('sha256').update(randomUUID()).digest('hex');
    await app.withTenant(B.tenantId, (tx) => tx.query('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id) values ($1, $2, $3, $4, $5, $6)', [cred, B.tenantId, B.memberId, B.spaceId, s, inst]));
    const active = async () => (await dataPlane.withPlatform((tx) => tx.query<{ turn_active: boolean }>('select turn_active from auth_tool_context($1)', [cred]))).rows[0]!.turn_active;
    await app.withTenant(B.tenantId, (tx) => tx.query('update sessions set turn_id = gen_random_uuid(), turn_started_at = now() where id = $1', [s]));
    expect(await active()).toBe(true);
    await owner.withOwner((tx) => tx.query("update sessions set turn_seen_at = now() - interval '121 seconds' where id = $1", [s]));
    expect(await active()).toBe(false);
  });

  it('NFR-SEC-008 旧签名已删除，auth_model_instance 只授予网关角色', async () => {
    await expect(gateway.withPlatform((tx) => tx.query('select * from auth_model_instance($1)', ['x']))).rejects.toThrow(/does not exist/);
    for (const db of [app, dataPlane, pkgsrc]) await expect(db.withPlatform((tx) => tx.query('select * from auth_model_instance($1, 30)', ['x']))).rejects.toThrow(/permission denied/);
  });
});

describe('AC4 包源授权视图', () => {
  it('REQ-EGR-005 auth_pkg_instance 只在宿主相符、租户有效、记录为 preparing 且未超时时返回视图', async () => {
    const inst = await personal(A, { host: hostA, purpose: 'research' });
    const [s1, s2] = [sha(), sha()];
    await prep(A, inst, { generation: 3, plugins: [{ sha256: s2, name: 'b', version: '1.0.0', executable: false }, { sha256: s1, name: 'a', version: '1.0.0', executable: true }] });
    const view = (host = hostA, gen = 3, id = inst) => pkgsrc.withPlatform((tx) => tx.query<{ tenant_id: string; view: string[] }>('select tenant_id, view from auth_pkg_instance($1, $2, $3)', [id, host, gen]));
    const ok = (await view()).rows;
    expect(ok).toHaveLength(1);
    expect(ok[0]!.tenant_id).toBe(A.tenantId);
    expect(ok[0]!.view).toEqual([s1, s2].toSorted());
    expect((await view(hostB)).rowCount).toBe(0); // another host (pinned to B)
    expect((await view(hostA, 4)).rowCount).toBe(0); // no record for that generation
    // not preparing
    const done = await prep(A, inst, { generation: 5 });
    await app.withTenant(A.tenantId, (tx) => tx.query("update profile_preparations set outcome = 'ok', finished_at = now() where id = $1", [done]));
    expect((await view(hostA, 5)).rowCount).toBe(0);
    // timed out (cap 600 s)
    await prep(A, inst, { generation: 6, startedAgo: 601 });
    expect((await view(hostA, 6)).rowCount).toBe(0);
    // disabled tenant
    await owner.withOwner((tx) => tx.query("update tenants set status = 'disabled' where id = $1", [A.tenantId]));
    expect((await view()).rowCount).toBe(0);
    await owner.withOwner((tx) => tx.query("update tenants set status = 'active' where id = $1", [A.tenantId]));
    expect((await view()).rowCount).toBe(1);
  });

  it('NFR-SEC-001 guling_pkgsrc 只能执行 auth_stamp_host 与 auth_pkg_instance，没有任何表权限', async () => {
    const privs = [...(await effectivePrivileges(owner, 'guling_pkgsrc'))].toSorted();
    // Spec 041 (0025) adds the two archive functions of the database store.
    // Spec 043 (0027) adds the author view functions.
    expect(privs).toEqual(['execute:auth_pkg_author', 'execute:auth_pkg_instance', 'execute:auth_stamp_host', 'execute:pkgsrc_archive_chunk', 'execute:pkgsrc_archive_index', 'execute:pkgsrc_author_chunk', 'execute:pkgsrc_author_versions']);
    await expect(pkgsrc.withPlatform((tx) => tx.query('select 1 from profile_preparations'))).rejects.toThrow(/permission denied/);
    await expect(pkgsrc.withPlatform((tx) => tx.query('select 1 from kernel_instances'))).rejects.toThrow(/permission denied/);
    for (const db of [app, gateway, dataPlane]) await expect(db.withPlatform((tx) => tx.query('select * from auth_pkg_instance($1, $2, 1)', ['x', 'y']))).rejects.toThrow(/permission denied/);
    const role = (await owner.withOwner((tx) => tx.query('select rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolinherit from pg_roles where rolname = $1', ['guling_pkgsrc']))).rows[0];
    expect(role).toEqual({ rolcanlogin: true, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolbypassrls: false, rolinherit: false });
  });
});

describe('L4 列级授权与函数配置', () => {
  it('NFR-SEC-001 新列的列级授权与全部新函数的 search_path', async () => {
    const appPrivs = await effectivePrivileges(owner, 'guling_app');
    for (const p of ['update:kernel_instances.capability_policy', 'update:kernel_instances.profile_generation', 'update:sessions.turn_seen_at', 'select:profile_preparations.plugins', 'insert:profile_preparations.plugins', 'update:profile_preparations.outcome']) expect(appPrivs.has(p), p).toBe(true);
    for (const p of ['update:profile_preparations.plugins', 'update:profile_preparations.generation', 'update:profile_preparations.tenant_id']) expect(appPrivs.has(p), p).toBe(false);
    const dp = await effectivePrivileges(owner, 'guling_dataplane');
    expect(dp.has('select:sessions.turn_seen_at')).toBe(true);
    expect([...dp].filter((p) => p.includes('profile_preparations') || p.includes('kernel_tool_call_id') || p.includes('kernel_input_sha256'))).toEqual([]);
    const gw = await effectivePrivileges(owner, 'guling_gateway');
    expect([...gw].filter((p) => p.includes('sessions') || p.includes('profile_preparations'))).toEqual([]);
    const cfg = await owner.withOwner((tx) => tx.query<{ proname: string; proconfig: string[] | null; pub: boolean }>(
      "select proname, proconfig, has_function_privilege('public', p.oid, 'EXECUTE') as pub from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and proname = any($1)",
      [['auth_pkg_instance', 'auth_model_instance', 'auth_tool_context', 'sessions_turn_seen_sync', 'profile_preparations_outcome_guard']]));
    expect(cfg.rows.map((r) => r.proname).toSorted()).toEqual(['auth_model_instance', 'auth_pkg_instance', 'auth_tool_context', 'profile_preparations_outcome_guard', 'sessions_turn_seen_sync']);
    for (const row of cfg.rows) {
      expect(row.proconfig?.some((c) => c.startsWith('search_path=')), row.proname).toBe(true);
      expect(row.pub, row.proname).toBe(false);
    }
  });
});
