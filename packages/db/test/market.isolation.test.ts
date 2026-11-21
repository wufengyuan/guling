// Spec 041 (migration 0025): plugin market tables, RLS, platform tables reachable only through definer functions, the
// version state machine, reviewer and fallback rules, install guard, revocation lists, package source view functions,
// start admissibility and build admission. Synthetic data only.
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
const tag = randomUUID().slice(0, 6);
const hostA = `mk-${tag}-a`;
const PLATFORM_TABLES = ['platform_plugin_entries', 'platform_plugin_versions', 'platform_archive_chunks', 'plugin_package_decisions', 'plugin_package_requests',
  'public_registry_records', 'revoked_archives', 'platform_revocation_requests', 'vulndb_imports'];
const TENANT_TABLES = ['market_entries', 'market_versions', 'market_archive_chunks', 'tenant_revoked_archives', 'platform_entry_openings', 'platform_version_blocks', 'plugin_installs'];

let A: Seed & { admin1: string; admin2: string };
let B: Seed & { admin1: string };
let P: Seed & { p1: string; p2: string };
const rawSha = () => randomBytes(32);
let vseq = 0;
const integrity = (s: string) => `sha512-${createHash('sha512').update(s).digest('base64')}`;
const pkgName = (s: string) => `@guling-mk/${s}-${randomUUID().slice(0, 6)}`;
const triple = (name: string, version = '1.0.0', seed = name) => ({ name, version, integrity: integrity(seed) });

async function member(seed: Seed, o: { tenantAdmin?: boolean; platformAdmin?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await owner.withOwner((tx) => tx.query('insert into members (id, tenant_id, login, display_name, tenant_roles, platform_admin) values ($1, $2, $3, $4, $5, $6)',
    [id, seed.tenantId, `m${id.slice(0, 8)}`, '成员（合成）', o.tenantAdmin ? ['tenant_admin'] : [], o.platformAdmin ?? false]));
  return id;
}
async function entry(seed: Seed, by: string, name = pkgName('e')): Promise<{ id: string; name: string }> {
  const id = randomUUID();
  await app.withTenant(seed.tenantId, (tx) => tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by) values ($1, $2, $3, $4, $5)', [id, seed.tenantId, name, '合成插件', by]));
  return { id, name };
}
/** A tenant version driven to `state` through the allowed transitions (reviewer: second admin). */
async function tversion(seed: Seed, entryId: string, submitter: string, reviewer: string | undefined, o: { state?: string; packages?: unknown[]; sha?: Buffer; reject?: string } = {}): Promise<{ id: string; sha: Buffer }> {
  const id = randomUUID();
  const sha = o.sha ?? rawSha();
  await app.withTenant(seed.tenantId, async (tx) => {
    await tx.query('insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by) values ($1, $2, $3, $4, 10, $5)', [id, seed.tenantId, entryId, sha, submitter]);
    if (reviewer) await tx.query('select market_assign_reviewer($1, $2, $3)', [submitter, id, reviewer]);
    await tx.query('insert into market_archive_chunks (tenant_id, archive_sha256, seq, data) values ($1, $2, 0, $3)', [seed.tenantId, sha, Buffer.from('synthetic-chunk')]);
  });
  const state = o.state ?? 'checking';
  const set = (sql: string, ...p: unknown[]) => app.withTenant(seed.tenantId, (tx) => tx.query(`update market_versions set ${sql} where id = $1`, [id, ...p]));
  if (state === 'checking') return { id, sha };
  if (state === 'rejected') {
    await set("state = 'rejected', reject_code = $2", o.reject ?? 'intake-crash');
    return { id, sha };
  }
  await set("state = 'pending-review', version = $3, packages = $2, kernel_versions = '{0.2.2-rc.1}'", JSON.stringify(o.packages ?? [triple(`x-${id}`)]), `1.0.${++vseq}`);
  if (state === 'needs-decision') throw new Error('use pending-review');
  if (state === 'pending-review') return { id, sha };
  if (state === 'returned') {
    await set("state = 'returned', decided_by = $2, decided_at = now(), decision_comment = '合成意见'", reviewer);
    return { id, sha };
  }
  await set("state = 'published', decided_by = $2, decided_at = now(), published_at = now()", reviewer);
  if (state === 'withdrawn' || state === 'revoked') await set("state = 'withdrawn', withdrawn_reason = '合成原因'");
  if (state === 'revoked') await set("state = 'revoked', revoked_at = now()");
  return { id, sha };
}
/** A published platform version through the platform functions. */
async function pversion(o: { packages?: unknown[]; name?: string } = {}): Promise<{ entryId: string; id: string; sha: Buffer; name: string }> {
  const name = o.name ?? pkgName('p');
  const sha = rawSha();
  const id = randomUUID();
  const entryId = await app.withTenant(P.tenantId, async (tx) => {
    const e = (await tx.query<{ entry_id: string }>('select entry_id from platform_market_ensure_entry($1, $2)', [P.p1, { packageName: name, title: '平台插件（合成）' }])).rows[0]!.entry_id;
    await tx.query('select platform_market_import_version($1, $2, $3, $4, 10, $5)', [P.p1, e, id, sha, P.p2]);
    await tx.query('select platform_market_put_chunk($1, $2, 0, $3)', [P.p1, sha, Buffer.from('platform-chunk')]);
    await tx.query('select platform_intake_finish($1, $2, null, $3)', [id, 'pending-review', { version: '1.0.0', packages: o.packages ?? [triple(`px-${id}`)], kernelVersions: ['0.2.2-rc.1'] }]);
    await tx.query("select * from platform_market_decide($1, $2, 'approve', $3, null)", [P.p2, id, sha]);
    return e;
  });
  return { entryId, id, sha, name };
}
const open = (seed: Seed & { admin1: string }, entryId: string | null) =>
  app.withTenant(seed.tenantId, (tx) => tx.query('insert into platform_entry_openings (id, tenant_id, entry_id, opened_by) values ($1, $2, $3, $4)', [randomUUID(), seed.tenantId, entryId, seed.admin1]));
const visible = async (tenant: string, sha: Buffer) => (await owner.withOwner((tx) => tx.query<{ v: boolean }>('select market_archive_visible($1, $2) as v', [tenant, sha]))).rows[0]!.v;

async function personal(seed: Seed, host: string): Promise<string> {
  const id = `mk-${randomUUID().slice(0, 12)}`;
  await app.withTenant(seed.tenantId, (tx) => tx.query("update kernel_instances set status = 'stopped' where instance_class = 'personal' and member_id = $1 and space_id = $2 and purpose = 'clinical' and status in ('starting', 'ready', 'draining')", [seed.memberId, seed.spaceId]));
  await app.withTenant(seed.tenantId, (tx) => tx.query(
    `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, status, capability_policy)
     values ($1, $2, 'pk', 'v', 'd', 'http://h', 'personal', $3, $4, $5, 'clinical', $6, 'ready', 'personal')`,
    [id, seed.tenantId, host, seed.memberId, seed.spaceId, createHash('sha256').update(id).digest()]));
  return id;
}
async function prep(seed: Seed, instanceId: string, plugins: unknown[], o: { generation?: number; outcome?: 'ok' | 'preparing' } = {}): Promise<void> {
  const id = randomUUID();
  await app.withTenant(seed.tenantId, async (tx) => {
    await tx.query(
      `insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins)
       values ($1, $2, $3, $4, (select coalesce(max(attempt), 0) + 1 from profile_preparations where instance_id = $3 and generation = $4), '0.2.2-rc.1', 'personal', $5, $6)`,
      [id, seed.tenantId, instanceId, o.generation ?? 1, createHash('sha256').update(id).digest(), JSON.stringify(plugins)]);
    if ((o.outcome ?? 'ok') === 'ok') {
      await tx.query("update profile_preparations set outcome = 'ok', finished_at = now() where id = $1", [id]);
      await tx.query('update kernel_instances set profile_generation = $2 where id = $1', [instanceId, o.generation ?? 1]);
    }
  });
}
const plugin = (sha: Buffer, extra: Record<string, unknown> = {}) => ({ sha256: sha.toString('hex'), name: 'n', version: '1.0.0', executable: false, ...extra });

beforeAll(async () => {
  await migrate(owner);
  const a = await seedTenant(owner, 'mka');
  const b = await seedTenant(owner, 'mkb');
  const p = await seedTenant(owner, 'mkp');
  A = { ...a, admin1: '', admin2: '' };
  B = { ...b, admin1: '' };
  P = { ...p, p1: '', p2: '' };
  A.admin1 = await member(A, { tenantAdmin: true });
  A.admin2 = await member(A, { tenantAdmin: true });
  B.admin1 = await member(B, { tenantAdmin: true });
  P.p1 = await member(P, { platformAdmin: true });
  P.p2 = await member(P, { platformAdmin: true });
  await app.withTenant(A.tenantId, (tx) => tx.query("select runtime_host_pin($1, $2, 'personal', $3, $4, $5)", [hostA, A.tenantId, '-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----', `kid${tag}`, `sup-${hostA}`]));
});
afterAll(async () => {
  await owner.withOwner((tx) => tx.query("update tenants set status = 'active' where id = any($1)", [[A.tenantId, B.tenantId]]));
  await owner.withOwner((tx) => tx.query('delete from runtime_host_pins where host_id = $1', [hostA]));
  await Promise.all([owner.close(), app.close(), gateway.close(), dataPlane.close(), pkgsrc.close()]);
});

describe('AC1 租户表 RLS 与平台表权限', () => {
  it('REQ-PLG-002 租户市场条目跨租户不可见（RLS 层面也拒绝）', async () => {
    const e = await entry(A, A.admin1);
    const v = await tversion(A, e.id, A.admin1, A.admin2, { state: 'published' });
    for (const [t, col] of [['market_entries', 'id'], ['market_versions', 'id'], ['market_archive_chunks', 'archive_sha256']] as const) {
      const val = t === 'market_archive_chunks' ? v.sha : t === 'market_entries' ? e.id : v.id;
      expect((await app.withTenant(B.tenantId, (tx) => tx.query(`select 1 from ${t} where ${col} = $1`, [val]))).rowCount, t).toBe(0);
      expect((await app.withTenant(A.tenantId, (tx) => tx.query(`select 1 from ${t} where ${col} = $1`, [val]))).rowCount, t).toBeGreaterThan(0);
    }
    await expect(app.withTenant(B.tenantId, (tx) => tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by) values ($1, $2, $3, $4, $5)', [randomUUID(), A.tenantId, pkgName('x'), 't', A.admin1]))).rejects.toThrow(/row-level security/);
    const forced = await owner.withOwner((tx) => tx.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>('select relname, relrowsecurity, relforcerowsecurity from pg_class where relname = any($1)', [TENANT_TABLES]));
    expect(forced.rows.length).toBe(TENANT_TABLES.length);
    for (const r of forced.rows) expect([r.relname, r.relrowsecurity, r.relforcerowsecurity]).toEqual([r.relname, true, true]);
  });

  it('REQ-PLG-002 应用角色对平台表没有直接权限，租户上下文只能经投影函数读取已开放的平台条目', async () => {
    for (const [role, db] of [['guling_app', app], ['guling_pkgsrc', pkgsrc], ['guling_dataplane', dataPlane], ['guling_gateway', gateway]] as const) {
      const privs = [...(await effectivePrivileges(owner, role))];
      expect(privs.filter((p) => PLATFORM_TABLES.some((t) => p.includes(`:${t}.`) || p.endsWith(`:${t}`))), role).toEqual([]);
      for (const t of PLATFORM_TABLES) {
        await expect(db.withPlatform((tx) => tx.query(`select 1 from ${t} limit 1`)), `${role} ${t}`).rejects.toThrow(/permission denied/);
        await expect(db.withPlatform((tx) => tx.query(`delete from ${t}`)), `${role} ${t}`).rejects.toThrow(/permission denied/);
      }
    }
    // Non-platform-admin p_actor: 42501.
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select * from platform_market_versions($1, null)', [A.admin1]))).rejects.toMatchObject({ code: '42501' });
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select * from platform_market_ensure_entry($1, $2)', [A.admin1, { packageName: pkgName('z'), title: 't' }]))).rejects.toMatchObject({ code: '42501' });
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select platform_market_registry_import($1, $2, $3)', [A.memberId, 'r', JSON.stringify([triple('q')])]))).rejects.toMatchObject({ code: '42501' });
    // The catalog shows only opened entries.
    const pv = await pversion();
    const cat = async () => (await app.withTenant(B.tenantId, (tx) => tx.query<{ version_id: string }>('select version_id from market_platform_catalog()'))).rows.map((r) => r.version_id);
    expect(await cat()).not.toContain(pv.id);
    await open(B, pv.entryId);
    expect(await cat()).toContain(pv.id);
  });

  it('REQ-PLG-002 新函数固定 search_path 且不对 public 授予执行权', async () => {
    const { rows } = await owner.withOwner((tx) => tx.query<{ proname: string; proconfig: string[] | null; pub: boolean; definer: boolean }>(
      `select proname, proconfig, has_function_privilege('public', p.oid, 'EXECUTE') as pub, prosecdef as definer from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and (proname like 'market\\_%' or proname like 'platform\\_%' or proname like 'pkgsrc\\_%' or proname in ('instances_with_archive', 'plugin_installs_guard'))`));
    expect(rows.length).toBeGreaterThan(40);
    for (const r of rows) {
      expect(r.pub, r.proname).toBe(false);
      expect(r.proconfig ?? [], r.proname).toContain('search_path=pg_catalog, public, pg_temp');
    }
  });

  it('REQ-EGR-005 guling_pkgsrc 只能执行所列的定义者函数，没有表权限', async () => {
    const pk = [...(await effectivePrivileges(owner, 'guling_pkgsrc'))].toSorted();
    // Spec 043 (0027) adds the author view functions.
    expect(pk).toEqual(['execute:auth_pkg_author', 'execute:auth_pkg_instance', 'execute:auth_stamp_host', 'execute:pkgsrc_archive_chunk', 'execute:pkgsrc_archive_index', 'execute:pkgsrc_author_chunk', 'execute:pkgsrc_author_versions']);
    const ap = await effectivePrivileges(owner, 'guling_app');
    for (const f of ['market_archive_visible', 'pkgsrc_archive_index', 'pkgsrc_archive_chunk', 'market_is_platform_admin', 'market_comparison_triples']) expect(ap.has(`execute:${f}`), f).toBe(false);
    for (const p of ['update:market_versions.reviewer_id', 'update:market_versions.fallback_review', 'update:market_versions.install_suspended', 'insert:platform_version_blocks.version_id', 'update:market_versions.archive_sha256']) expect(ap.has(p), p).toBe(false);
  });
});

describe('AC4 / AC12 状态机、不可变与审核人', () => {
  it('REQ-PLG-004 已发布版本不可变', async () => {
    const e = await entry(A, A.admin1);
    const v = await tversion(A, e.id, A.admin1, A.admin2, { state: 'published' });
    for (const sql of ["version = '9.9.9'", "packages = '[]'", "kernel_versions = '{}'", "readme = 'x'", 'decided_at = now()']) {
      await expect(app.withTenant(A.tenantId, (tx) => tx.query(`update market_versions set ${sql} where id = $1`, [v.id])), sql).rejects.toThrow(/immutable/);
    }
    await expect(owner.withOwner((tx) => tx.query('update market_versions set archive_sha256 = $2 where id = $1', [v.id, rawSha()]))).rejects.toThrow(/immutable/);
    await expect(owner.withOwner((tx) => tx.query('delete from market_versions where id = $1', [v.id]))).rejects.toThrow(/cannot be deleted/);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set state = 'checking' where id = $1", [v.id]))).rejects.toThrow(/state-conflict/);
    await expect(owner.withOwner((tx) => tx.query("update market_archive_chunks set data = 'x' where archive_sha256 = $1", [v.sha]))).rejects.toThrow(/immutable/);
  });

  it('REQ-PLG-004 只有可重试原因码的 rejected 与 needs-decision 可重新检查', async () => {
    const e = await entry(A, A.admin1);
    const retry = await tversion(A, e.id, A.admin1, A.admin2, { state: 'rejected', reject: 'vulndb-unavailable' });
    await app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set state = 'checking', reject_code = null where id = $1", [retry.id]));
    const final = await tversion(A, e.id, A.admin1, A.admin2, { state: 'rejected', reject: 'sensitive-root' });
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set state = 'checking', reject_code = null where id = $1", [final.id]))).rejects.toThrow(/state-conflict/);
    const nd = await tversion(A, e.id, A.admin1, A.admin2);
    await app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set state = 'needs-decision' where id = $1", [nd.id]));
    await app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set state = 'checking' where id = $1", [nd.id]));
    const ret = await tversion(A, e.id, A.admin1, A.admin2, { state: 'returned' });
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set state = 'checking' where id = $1", [ret.id]))).rejects.toThrow(/state-conflict/);
    // Platform side: the same guard.
    await expect(app.withTenant(P.tenantId, async (tx) => {
      const pv = await pversion();
      await tx.query('select * from platform_market_recheck($1, $2)', [P.p1, pv.id]);
    })).rejects.toThrow(/state-conflict/);
  });

  it('REQ-PLG-004 决定只能由被分配的审核人写入', async () => {
    const e = await entry(A, A.admin1);
    const v = await tversion(A, e.id, A.admin1, A.admin2, { state: 'pending-review' });
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set state = 'published', decided_by = $2, decided_at = now() where id = $1", [v.id, A.admin1]))).rejects.toThrow(/reviewer-invalid/);
  });

  it('REQ-PLG-004 租户没有其他合格的租户管理员时平台管理员可兜底审核，否则不可', async () => {
    // B has a single tenant admin: the fallback (null, spec 045 decision 7) assigns an active, non-submitter platform admin;
    // a platform admin named by member id is refused.
    const eb = await entry(B, B.admin1);
    const vb = await tversion(B, eb.id, B.admin1, undefined);
    await expect(app.withTenant(B.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, $3)', [B.admin1, vb.id, P.p1]))).rejects.toThrow(/reviewer-invalid/);
    const fb = (await app.withTenant(B.tenantId, (tx) => tx.query<{ f: boolean }>('select market_assign_reviewer($1, $2, null) as f', [B.admin1, vb.id]))).rows[0]!.f;
    expect(fb).toBe(true);
    const assigned = (await owner.withOwner((tx) => tx.query<{ ok: boolean }>("select v.fallback_review and m.platform_admin and m.status = 'active' and m.id <> v.submitted_by as ok from market_versions v join members m on m.id = v.reviewer_id where v.id = $1", [vb.id]))).rows[0]!;
    expect(assigned.ok).toBe(true);
    // A has two: the fallback and a platform admin are refused.
    const ea = await entry(A, A.admin1);
    const va = await tversion(A, ea.id, A.admin1, undefined);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, $3)', [A.admin1, va.id, P.p1]))).rejects.toThrow(/reviewer-invalid/);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, null)', [A.admin1, va.id]))).rejects.toThrow(/reviewer-invalid/);
    // The submitter can never review; a plain member is not a reviewer; a non-admin cannot assign.
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, $3)', [A.admin1, va.id, A.admin1]))).rejects.toThrow(/reviewer-invalid/);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, $3)', [A.admin1, va.id, A.memberId]))).rejects.toThrow(/reviewer-invalid/);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, $3)', [A.memberId, va.id, A.admin2]))).rejects.toMatchObject({ code: '42501' });
    // Direct writes of the reviewer columns are not granted.
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('update market_versions set reviewer_id = $2 where id = $1', [va.id, A.admin2]))).rejects.toThrow(/permission denied/);
  });

  it('REQ-PLG-004 兜底审核的租户上下文只取自分配行，只能访问被分配的版本', async () => {
    const eb = await entry(B, B.admin1);
    const vb = await tversion(B, eb.id, B.admin1, undefined);
    await app.withTenant(B.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, null)', [B.admin1, vb.id]));
    // The database chose some platform admin; this test continues as P.p1 (pinned through the owner connection, setup only).
    await owner.withOwner((tx) => tx.query('update market_versions set reviewer_id = $2 where id = $1 and fallback_review', [vb.id, P.p1]));
    const assign = (m: string, v: string) => app.withPlatform((tx) => tx.query<{ tenant_id: string; version_id: string }>('select * from market_fallback_assignment($1, $2)', [m, v]));
    expect((await assign(P.p1, vb.id)).rowCount).toBe(0); // still checking
    await app.withTenant(B.tenantId, (tx) => tx.query("update market_versions set state = 'pending-review', version = '1.0.0', packages = '[]' where id = $1", [vb.id]));
    expect((await assign(P.p1, vb.id)).rows).toEqual([{ tenant_id: B.tenantId, version_id: vb.id }]);
    expect((await assign(P.p2, vb.id)).rowCount).toBe(0); // not the assigned one
    expect((await assign(P.p1, randomUUID())).rowCount).toBe(0); // forged id
    const ea = await entry(A, A.admin1);
    const va = await tversion(A, ea.id, A.admin1, A.admin2, { state: 'pending-review' });
    expect((await assign(P.p1, va.id)).rowCount).toBe(0); // another tenant's version
    const todo = await app.withPlatform((tx) => tx.query<{ version_id: string }>('select version_id from market_fallback_assignments($1)', [P.p1]));
    expect(todo.rows.map((r) => r.version_id)).toContain(vb.id);
    await app.withTenant(B.tenantId, (tx) => tx.query("update market_versions set state = 'published', decided_by = $2, decided_at = now(), published_at = now() where id = $1", [vb.id, P.p1]));
    expect((await assign(P.p1, vb.id)).rowCount).toBe(0); // decided
  });
});

describe('AC14 / AC18 安装守卫与撤回清单', () => {
  it('REQ-PLG-003 成员范围的安装与停用只能针对调用者本人', async () => {
    const e = await entry(A, A.admin1);
    const v = await tversion(A, e.id, A.admin1, A.admin2, { state: 'published' });
    const ins = (o: { scope: string; member?: string | null; space?: string | null; by: string; tenant?: string }) => app.withTenant(o.tenant ?? A.tenantId, (tx) => tx.query(
      "insert into plugin_installs (id, tenant_id, kind, scope, space_id, member_id, source, entry_id, package_name, version_id, archive_sha256, created_by) values ($1, $2, 'install', $3, $4, $5, 'tenant', $6, $7, $8, $9, $10)",
      [randomUUID(), A.tenantId, o.scope, o.space ?? null, o.member ?? null, e.id, e.name, v.id, v.sha, o.by]));
    await expect(ins({ scope: 'member', member: A.admin1, by: A.memberId })).rejects.toThrow(/check constraint/);
    await expect(ins({ scope: 'member', member: B.memberId, by: B.memberId })).rejects.toThrow(/foreign key|row-level/);
    await expect(ins({ scope: 'space', space: B.spaceId, by: A.admin1 })).rejects.toThrow(/foreign key/);
    await expect(ins({ scope: 'member', member: A.memberId, by: A.memberId, tenant: B.tenantId })).rejects.toThrow(/row-level security/);
    await ins({ scope: 'member', member: A.memberId, by: A.memberId });
    await expect(ins({ scope: 'member', member: A.memberId, by: A.memberId })).rejects.toThrow(/duplicate key/);
    await ins({ scope: 'space', space: A.spaceId, by: A.admin1 });
  });

  it('REQ-PLG-003 未发布、暂停、撤回清单中的版本不可安装（plugin_installs_guard）', async () => {
    const e = await entry(A, A.admin1);
    const ins = (v: { id: string; sha: Buffer }, memberId: string) => app.withTenant(A.tenantId, (tx) => tx.query(
      "insert into plugin_installs (id, tenant_id, kind, scope, member_id, source, entry_id, package_name, version_id, archive_sha256, created_by) values ($1, $2, 'install', 'member', $3, 'tenant', $4, $5, $6, $7, $3)",
      [randomUUID(), A.tenantId, memberId, e.id, e.name, v.id, v.sha]));
    const pending = await tversion(A, e.id, A.admin1, A.admin2, { state: 'pending-review' });
    await expect(ins(pending, A.memberId)).rejects.toThrow(/version-not-installable/);
    const pub = await tversion(A, e.id, A.admin1, A.admin2, { state: 'withdrawn' });
    await expect(ins(pub, A.memberId)).rejects.toThrow(/version-not-installable/);
    // Wrong hash for the version.
    const ok = await tversion(A, e.id, A.admin1, A.admin2, { state: 'pending-review' });
    await app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set version = '2.0.0' where id = $1", [ok.id]));
    await app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set state = 'published', decided_by = $2, decided_at = now(), published_at = now() where id = $1", [ok.id, A.admin2]));
    await expect(ins({ id: ok.id, sha: rawSha() }, A.memberId)).rejects.toThrow(/version-not-installable/);
    // Tenant revocation list.
    await app.withTenant(A.tenantId, (tx) => tx.query('insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by) values ($1, $2, $3, $4)', [A.tenantId, ok.sha, ok.id, A.admin1]));
    await expect(ins(ok, A.memberId)).rejects.toThrow(/version-not-installable/);
    expect((await app.withTenant(B.tenantId, (tx) => tx.query('select 1 from tenant_revoked_archives where archive_sha256 = $1', [ok.sha]))).rowCount).toBe(0);
    expect((await app.withTenant(A.tenantId, (tx) => tx.query<{ s: Buffer }>('select market_revoked_shas($1) as s', [[ok.sha, rawSha()]]))).rows.map((r) => r.s.toString('hex'))).toEqual([ok.sha.toString('hex')]);
    expect((await app.withTenant(B.tenantId, (tx) => tx.query('select market_revoked_shas($1)', [[ok.sha]]))).rowCount).toBe(0);
  });

  it('REQ-PLG-002 平台版本须开放且未阻断才可安装', async () => {
    const pv = await pversion();
    const ins = () => app.withTenant(A.tenantId, (tx) => tx.query(
      "insert into plugin_installs (id, tenant_id, kind, scope, source, entry_id, package_name, version_id, archive_sha256, created_by) values ($1, $2, 'install', 'tenant', 'platform', $3, $4, $5, $6, $7)",
      [randomUUID(), A.tenantId, pv.entryId, pv.name, pv.id, pv.sha, A.admin1]));
    await expect(ins()).rejects.toThrow(/version-not-installable/);
    await open(A, pv.entryId);
    await ins();
    await expect(open(A, randomUUID())).rejects.toThrow(/entry-not-found/);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('insert into platform_entry_openings (id, tenant_id, entry_id, opened_by) values ($1, $2, null, $3)', [randomUUID(), A.tenantId, A.memberId]))).rejects.toThrow(/market-forbidden/);
  });
});

describe('AC17 可见性与包源函数', () => {
  it('REQ-EGR-005 market_archive_visible 的全部真假格', async () => {
    const e = await entry(A, A.admin1);
    const pub = await tversion(A, e.id, A.admin1, A.admin2, { state: 'published' });
    const wd = await tversion(A, e.id, A.admin1, A.admin2, { state: 'withdrawn' });
    const pend = await tversion(A, e.id, A.admin1, A.admin2, { state: 'pending-review' });
    expect(await visible(A.tenantId, pub.sha)).toBe(true);
    expect(await visible(A.tenantId, wd.sha)).toBe(true);
    expect(await visible(A.tenantId, pend.sha)).toBe(false);
    expect(await visible(B.tenantId, pub.sha)).toBe(false);
    const pv = await pversion();
    expect(await visible(B.tenantId, pv.sha)).toBe(false);
    await open(B, null); // open all
    expect(await visible(B.tenantId, pv.sha)).toBe(true);
    await owner.withOwner((tx) => tx.query("insert into platform_version_blocks (tenant_id, version_id, conflicts) values ($1, $2, '{x@1.0.0}')", [B.tenantId, pv.id]));
    expect(await visible(B.tenantId, pv.sha)).toBe(false);
    const pv2 = await pversion();
    expect(await visible(B.tenantId, pv2.sha)).toBe(true);
    await app.withTenant(P.tenantId, (tx) => tx.query('select * from platform_market_withdraw($1, $2, $3, true, $4)', [P.p1, pv2.id, '合成原因', createHash('sha256').update('r').digest()]));
    expect(await visible(B.tenantId, pv2.sha)).toBe(false);
    expect(await visible(A.tenantId, pv2.sha)).toBe(false);
    await app.withTenant(A.tenantId, (tx) => tx.query('insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by) values ($1, $2, $3, $4)', [A.tenantId, wd.sha, wd.id, A.admin1]));
    expect(await visible(A.tenantId, wd.sha)).toBe(false);
    await owner.withOwner((tx) => tx.query("update tenants set status = 'disabled' where id = $1", [A.tenantId]));
    expect(await visible(A.tenantId, pub.sha)).toBe(false);
    await owner.withOwner((tx) => tx.query("update tenants set status = 'active' where id = $1", [A.tenantId]));
  });

  it('REQ-EGR-005 包源的租户与视图由数据库从准备授权推出', async () => {
    const e = await entry(A, A.admin1);
    const pub = await tversion(A, e.id, A.admin1, A.admin2, { state: 'published' });
    const other = await tversion(A, e.id, A.admin1, A.admin2, { state: 'published' });
    const inst = await personal(A, hostA);
    await prep(A, inst, [plugin(pub.sha)], { generation: 1, outcome: 'preparing' });
    const idx = (host: string, gen: number, sha: string) => pkgsrc.withPlatform((tx) => tx.query<{ tenant_id: string; visible: boolean; packages: unknown }>('select * from pkgsrc_archive_index($1, $2, $3, $4)', [inst, host, gen, sha]));
    const r = await idx(hostA, 1, pub.sha.toString('hex'));
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]!.tenant_id).toBe(A.tenantId);
    expect(r.rows[0]!.visible).toBe(true);
    const chunk = await pkgsrc.withPlatform((tx) => tx.query<{ data: Buffer }>('select * from pkgsrc_archive_chunk($1, $2, 1, $3, 0)', [inst, hostA, pub.sha.toString('hex')]));
    expect(chunk.rows[0]!.data.toString()).toBe('synthetic-chunk');
    expect((await idx(hostA, 1, other.sha.toString('hex'))).rowCount).toBe(0); // outside the view
    expect((await idx(`mk-${tag}-zz`, 1, pub.sha.toString('hex'))).rowCount).toBe(0); // another host
    expect((await idx(hostA, 2, pub.sha.toString('hex'))).rowCount).toBe(0); // no preparing record for gen 2
    await expect(idx(hostA, 1, pub.sha.toString('hex').toUpperCase())).rejects.toThrow(/64 lowercase hex/);
    await expect(idx(hostA, 1, 'abc')).rejects.toThrow(/64 lowercase hex/);
    // Revoked after the preparation was authorised: visible = false, no chunk.
    await app.withTenant(A.tenantId, (tx) => tx.query('insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by) values ($1, $2, $3, $4)', [A.tenantId, pub.sha, pub.id, A.admin1]));
    expect((await idx(hostA, 1, pub.sha.toString('hex'))).rows[0]).toMatchObject({ visible: false, packages: null });
    expect((await pkgsrc.withPlatform((tx) => tx.query('select * from pkgsrc_archive_chunk($1, $2, 1, $3, 0)', [inst, hostA, pub.sha.toString('hex')]))).rowCount).toBe(0);
  });
});

describe('AC16 / AC18 / AC13 启动前复核、定位与构建许可', () => {
  it('REQ-PLG-004 启动前复核只按准备记录上的夹具标记放行夹具', async () => {
    const e = await entry(A, A.admin1);
    const pub = await tversion(A, e.id, A.admin1, A.admin2, { state: 'published' });
    const inst = await personal(A, hostA);
    const adm = (gen: number) => app.withTenant(A.tenantId, async (tx) => (await tx.query<{ a: boolean }>('select market_generation_admissible($1, $2) as a', [inst, gen])).rows[0]!.a);
    expect(await adm(1)).toBe(false); // no successful record
    const fixtureSha = rawSha();
    await prep(A, inst, [plugin(pub.sha), plugin(fixtureSha, { fixture: true })], { generation: 1 });
    expect(await adm(1)).toBe(true);
    await prep(A, inst, [plugin(fixtureSha, { fixture: 'true' })], { generation: 2 });
    expect(await adm(2)).toBe(false); // the mark must be a JSON boolean on the record
    await prep(A, inst, [plugin(rawSha())], { generation: 3 });
    expect(await adm(3)).toBe(false);
    // Security review L5: a fixture mark on a hash the market knows does not bypass visibility (pending review here).
    const e2 = await entry(A, A.admin1);
    const pend = await tversion(A, e2.id, A.admin1, A.admin2, { state: 'pending-review' });
    await prep(A, inst, [plugin(pend.sha, { fixture: true })], { generation: 4 });
    expect(await adm(4)).toBe(false);
    expect(await app.withTenant(B.tenantId, async (tx) => (await tx.query<{ a: boolean }>('select market_generation_admissible($1, 1) as a', [inst])).rows[0]!.a)).toBe(false);
    await app.withTenant(A.tenantId, (tx) => tx.query('insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by) values ($1, $2, $3, $4)', [A.tenantId, pub.sha, pub.id, A.admin1]));
    expect(await adm(1)).toBe(false);
  });

  it('REQ-PLG-004 instances_with_archive 按杂凑定位，租户撤回只在本租户', async () => {
    const sha = rawSha();
    const ia = await personal(A, hostA);
    await prep(A, ia, [plugin(sha)], { generation: 1 });
    const find = (tenant: string | null) => app.withPlatform((tx) => tx.query<{ tenant_id: string; instance_id: string }>('select * from instances_with_archive($1, $2)', [sha, tenant]));
    expect((await find(null)).rows).toEqual([{ tenant_id: A.tenantId, instance_id: ia }]);
    expect((await find(A.tenantId)).rows).toHaveLength(1);
    expect((await find(B.tenantId)).rows).toHaveLength(0);
    await app.withTenant(A.tenantId, (tx) => tx.query("update kernel_instances set status = 'stopped' where id = $1", [ia]));
    expect((await find(null)).rows).toHaveLength(0);
  });

  it('NFR-SEC-010 构建许可按三元组读取批准与公共注册表记录', async () => {
    const t = triple(pkgName('b'));
    const adm = async () => (await app.withPlatform((tx) => tx.query('select * from market_build_admission($1)', [JSON.stringify([t])]))).rows[0];
    expect(await adm()).toMatchObject({ approved: false, public_record: false });
    await app.withTenant(P.tenantId, (tx) => tx.query('select platform_market_registry_import($1, $2, $3)', [P.p1, 'https://registry.example.invalid', JSON.stringify([t])]));
    expect(await adm()).toMatchObject({ approved: false, public_record: true });
    const id = randomUUID();
    await app.withTenant(P.tenantId, (tx) => tx.query("select platform_market_decision_create($1, $2, 'build-approval', $3, $4, $5, '{\"scripts\":[\"postinstall\"]}', $6, '合成理由', null, null, null)", [P.p1, id, t.name, t.version, t.integrity, createHash('sha256').update('d').digest()]));
    expect(await adm()).toMatchObject({ approved: true, public_record: true });
    await app.withTenant(P.tenantId, (tx) => tx.query('select * from platform_market_decision_revoke($1, $2)', [P.p1, id]));
    expect(await adm()).toMatchObject({ approved: false });
  });
});

describe('AC7 / AC8 / AC20 包决定、注册表记录与暂停', () => {
  it('REQ-PLG-006 公共注册表记录同一 name@version 不同完整性值被拒', async () => {
    const t = triple(pkgName('r'));
    await app.withTenant(P.tenantId, (tx) => tx.query('select platform_market_registry_import($1, $2, $3)', [P.p1, 'r', JSON.stringify([t])]));
    await expect(app.withTenant(P.tenantId, (tx) => tx.query('select platform_market_registry_import($1, $2, $3)', [P.p1, 'r', JSON.stringify([{ ...t, integrity: integrity('other') }])]))).rejects.toThrow(/registry-record-conflict/);
    expect((await app.withTenant(P.tenantId, (tx) => tx.query<{ n: number }>('select platform_market_registry_import($1, $2, $3) as n', [P.p1, 'r', JSON.stringify([t])]))).rows[0]!.n).toBe(0);
  });

  it('NFR-SEC-010 漏洞接受须有补偿控制与不超过 90 天的到期日，严重级别须第二名平台管理员确认', async () => {
    const t = triple(pkgName('v'));
    await app.withTenant(P.tenantId, (tx) => tx.query('select platform_market_registry_import($1, $2, $3)', [P.p1, 'r', JSON.stringify([t])]));
    // Security review H1: an acceptance names a scanner request exactly ({id, severity} digest, same severity).
    const vreq = async (id: string, severity: string) => {
      const detail = JSON.stringify({ id, severity });
      const sha = createHash('sha256').update(JSON.stringify({ id, severity })).digest();
      await app.withPlatform((tx) => tx.query("select platform_intake_request('vuln-acceptance', $1, $2, $3, $4, $5)", [t.name, t.version, t.integrity, detail, sha]));
      return { detail, sha };
    };
    const high = await vreq('CVE-0000-0001', 'HIGH');
    const create = (exp: string, sev: string, comp: string | null, q = high) => app.withTenant(P.tenantId, (tx) => tx.query<{ e: boolean }>(
      "select platform_market_decision_create($1, $2, 'vuln-acceptance', $3, $4, $5, $6, $7, '合成理由', $8, $9, now() + $10::interval) as e",
      [P.p1, randomUUID(), t.name, t.version, t.integrity, q.detail, q.sha, comp, sev, exp]));
    await expect(create('30 days', 'CRITICAL', '补偿控制')).rejects.toThrow(/request-mismatch/);
    await expect(create('30 days', 'HIGH', '补偿控制', { detail: high.detail, sha: rawSha() })).rejects.toThrow(/request-mismatch/);
    await expect(create('91 days', 'HIGH', '补偿控制')).rejects.toThrow(/check constraint/);
    await expect(create('30 days', 'HIGH', null)).rejects.toThrow(/check constraint/);
    expect((await create('30 days', 'HIGH', '补偿控制')).rows[0]!.e).toBe(true);
    const crit = randomUUID();
    const cq = await vreq('CVE-0000-0002', 'CRITICAL');
    const r = await app.withTenant(P.tenantId, (tx) => tx.query<{ e: boolean }>(
      "select platform_market_decision_create($1, $2, 'vuln-acceptance', $3, $4, $5, $6, $7, '合成理由', '补偿控制', 'CRITICAL', now() + interval '10 days') as e",
      [P.p1, crit, t.name, t.version, t.integrity, cq.detail, cq.sha]));
    expect(r.rows[0]!.e).toBe(false);
    await expect(app.withTenant(P.tenantId, (tx) => tx.query('select * from platform_market_decision_confirm($1, $2)', [P.p1, crit]))).rejects.toThrow(/state-conflict/);
    await app.withTenant(P.tenantId, (tx) => tx.query('select * from platform_market_decision_confirm($1, $2)', [P.p2, crit]));
    // Untraceable triple and an exemption without a matching request are refused.
    await expect(app.withTenant(P.tenantId, (tx) => tx.query("select platform_market_decision_create($1, $2, 'build-approval', 'nope', '1.0.0', $3, '{}', $4, 'r', null, null, null)", [P.p1, randomUUID(), integrity('n'), rawSha()]))).rejects.toThrow(/package-not-public/);
    await expect(app.withTenant(P.tenantId, (tx) => tx.query("select platform_market_decision_create($1, $2, 'sensitive-exemption', $3, $4, $5, '{}', $6, 'r', null, null, null)", [P.p1, randomUUID(), t.name, t.version, t.integrity, rawSha()]))).rejects.toThrow(/request-mismatch/);
    await expect(app.withPlatform((tx) => tx.query("select platform_intake_request('sensitive-exemption', 'nope', '1.0.0', $1, '{}', $2)", [integrity('n'), rawSha()]))).rejects.toThrow(/package-not-public/);
  });

  it('NFR-SEC-010 撤销包决定后依赖它的版本暂停新装（platform_decision_suspend 跨租户标记）', async () => {
    const t = triple(pkgName('s'));
    await app.withTenant(P.tenantId, (tx) => tx.query('select platform_market_registry_import($1, $2, $3)', [P.p1, 'r', JSON.stringify([t])]));
    const id = randomUUID();
    await app.withTenant(P.tenantId, (tx) => tx.query("select platform_market_decision_create($1, $2, 'build-approval', $3, $4, $5, '{}', $6, 'r', null, null, null)", [P.p1, id, t.name, t.version, t.integrity, rawSha()]));
    const ea = await entry(A, A.admin1);
    const va = await tversion(A, ea.id, A.admin1, A.admin2, { state: 'published', packages: [t] });
    const eb = await entry(B, B.admin1);
    const vb = await tversion(B, eb.id, B.admin1, undefined, { state: 'checking' });
    const pv = await pversion({ packages: [t] });
    const res = await app.withPlatform((tx) => tx.query<{ tenant_id: string | null; version_id: string }>('select * from platform_decision_suspend($1)', [id]));
    const got = res.rows.map((r) => `${r.tenant_id}:${r.version_id}`);
    expect(got).toContain(`${A.tenantId}:${va.id}`);
    expect(got).toContain(`null:${pv.id}`);
    expect(got).not.toContain(`${B.tenantId}:${vb.id}`);
    expect((await app.withTenant(A.tenantId, (tx) => tx.query<{ s: boolean }>('select install_suspended as s from market_versions where id = $1', [va.id]))).rows[0]!.s).toBe(true);
  });

  it('NFR-SEC-010 过期的漏洞接受由 platform_decisions_lapse 只返回一次', async () => {
    const t = triple(pkgName('l'));
    await app.withTenant(P.tenantId, (tx) => tx.query('select platform_market_registry_import($1, $2, $3)', [P.p1, 'r', JSON.stringify([t])]));
    const id = randomUUID();
    const lsha = createHash('sha256').update(JSON.stringify({ id: 'CVE-0000-0003', severity: 'HIGH' })).digest();
    const ldetail = JSON.stringify({ id: 'CVE-0000-0003', severity: 'HIGH' });
    await app.withPlatform((tx) => tx.query("select platform_intake_request('vuln-acceptance', $1, $2, $3, $4, $5)", [t.name, t.version, t.integrity, ldetail, lsha]));
    await app.withTenant(P.tenantId, (tx) => tx.query("select platform_market_decision_create($1, $2, 'vuln-acceptance', $3, $4, $5, $6, $7, 'r', 'c', 'HIGH', now() + interval '1 day')", [P.p1, id, t.name, t.version, t.integrity, ldetail, lsha]));
    await owner.withOwner((tx) => tx.query("update plugin_package_decisions set expires_at = now() - interval '1 minute', decided_at = now() - interval '2 days' where id = $1", [id]));
    const first = (await app.withPlatform((tx) => tx.query<{ platform_decisions_lapse: string }>('select platform_decisions_lapse()'))).rows.map((r) => r.platform_decisions_lapse);
    expect(first).toContain(id);
    const second = (await app.withPlatform((tx) => tx.query<{ platform_decisions_lapse: string }>('select platform_decisions_lapse()'))).rows.map((r) => r.platform_decisions_lapse);
    expect(second).not.toContain(id);
  });

  it('REQ-PLG-004 平台发布时与已开放租户冲突的版本在该租户被阻断', async () => {
    const shared = pkgName('c');
    const ea = await entry(A, A.admin1);
    await tversion(A, ea.id, A.admin1, A.admin2, { state: 'published', packages: [triple(shared, '1.0.0', 'tenant-copy')] });
    const first = await pversion();
    await open(A, first.entryId);
    const name = first.name;
    // A second version of the same platform entry that carries the conflicting triple.
    const sha = rawSha();
    const id = randomUUID();
    const blocks = await app.withTenant(P.tenantId, async (tx) => {
      await tx.query('select platform_market_import_version($1, $2, $3, $4, 10, $5)', [P.p1, first.entryId, id, sha, P.p2]);
      await tx.query('select platform_intake_finish($1, $2, null, $3)', [id, 'pending-review', { version: '2.0.0', packages: [triple(shared, '1.0.0', 'platform-copy')], kernelVersions: ['0.2.2-rc.1'] }]);
      return (await tx.query<{ blocked_tenant: string | null; conflicts: string[] | null }>("select * from platform_market_decide($1, $2, 'approve', $3, null)", [P.p2, id, sha])).rows;
    });
    expect(blocks.filter((b) => b.blocked_tenant === A.tenantId)).toEqual([{ entry_id: first.entryId, blocked_tenant: A.tenantId, conflicts: [`${shared}@1.0.0`] }]);
    expect(await visible(A.tenantId, sha)).toBe(false);
    expect(await visible(A.tenantId, first.sha)).toBe(true);
    expect(name).toBeTruthy();
    // The approval binds the archive hash and the reviewer.
    await expect(app.withTenant(P.tenantId, (tx) => tx.query("select * from platform_market_decide($1, $2, 'approve', $3, null)", [P.p2, id, rawSha()]))).rejects.toThrow(/archive-sha-mismatch|state-conflict/);
  });
});
