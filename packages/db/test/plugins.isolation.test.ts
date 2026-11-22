// Spec 038 AC10 / AC6 / AC11 (migration 0022): tenant isolation of the plugin tables (RLS), immutable versions, the
// approver ≠ author check, the immutable session snapshot of bound draft plugins, the runner claim and the data plane's
// catalog function.
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const dataPlane = new Database(localDbConfig('guling_dataplane'));
let A: Seed;
let B: Seed;
const asOwner = (sql: string, params: unknown[] = []) => owner.withOwner((tx) => tx.query(sql, params));
const hash = (s: string) => createHash('sha256').update(s).digest();
const bundle = (name: string) => ({ format: 1, name, files: { 'src/main.ts': 'export default {};\n' } });
const manifest = [{ name: 'calc', kind: 'read', level: 'L1' }];
const slug = () => `p-x${randomUUID().slice(0, 8)}`;

interface Plugin {
  pluginId: string;
  draftId: string;
  name: string;
}

async function plugin(seed: Seed, name = slug()): Promise<Plugin> {
  const pluginId = randomUUID();
  const draftId = randomUUID();
  await app.withTenant(seed.tenantId, async (tx) => {
    await tx.query("insert into plugins (id, tenant_id, space_id, name, title, author_id) values ($1, $2, $3, $4, '合成插件', $5)", [pluginId, seed.tenantId, seed.spaceId, name, seed.memberId]);
    await tx.query('insert into plugin_drafts (id, tenant_id, plugin_id, author_id, bundle, bundle_hash) values ($1, $2, $3, $4, $5, $6)', [draftId, seed.tenantId, pluginId, seed.memberId, bundle(name), hash(name)]);
  });
  return { pluginId, draftId, name };
}

async function version(seed: Seed, p: Plugin, n: number, approvedBy: string | null): Promise<string> {
  const id = randomUUID();
  await app.withTenant(seed.tenantId, (tx) =>
    tx.query(
      'insert into plugin_versions (id, tenant_id, plugin_id, version, bundle, bundle_hash, manifest, manifest_hash, author_id, approved_by, approved_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())',
      [id, seed.tenantId, p.pluginId, n, bundle(p.name), hash(p.name), JSON.stringify(manifest), hash(`m-${p.name}`), seed.memberId, approvedBy],
    ),
  );
  return id;
}

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'plg');
  B = await seedTenant(owner, 'plb');
});
afterAll(async () => {
  // Assignments are pinned per runner id (a global key): leave none of this file's rows behind.
  await asOwner('delete from plugin_runner_assignments where tenant_id = any($1::uuid[])', [[A.tenantId, B.tenantId]]);
  await Promise.all([app.close(), dataPlane.close(), owner.close()]);
});

describe('AC10 插件表', () => {
  it('NFR-SEC-001 插件表 RLS、版本不可变、批准人不等于作者', async () => {
    const p = await plugin(A);
    const v1 = await version(A, p, 1, A.auditorId);
    await app.withTenant(A.tenantId, (tx) => tx.query('update plugins set current_version_id = $2 where id = $1', [p.pluginId, v1]));

    // RLS: another tenant sees none of the four tables' rows and cannot write rows for tenant A.
    await asOwner("insert into plugin_runner_assignments (runner_id, tenant_id, class, plugin_id, version_id, bundle_hash, status) values ($1, $2, 'production', $3, $4, $5, 'ready')", [`t-rls-${randomUUID().slice(0, 8)}`, A.tenantId, p.pluginId, v1, hash(p.name)]);
    for (const table of ['plugins', 'plugin_drafts', 'plugin_versions', 'plugin_runner_assignments']) {
      const seen = await app.withTenant(B.tenantId, (tx) => tx.query<{ n: number }>(`select count(*)::int as n from ${table} where tenant_id = $1`, [A.tenantId]));
      expect(seen.rows[0]!.n, table).toBe(0);
      const own = await app.withTenant(A.tenantId, (tx) => tx.query<{ n: number }>(`select count(*)::int as n from ${table} where tenant_id = $1`, [A.tenantId]));
      expect(own.rows[0]!.n, table).toBeGreaterThan(0);
      const rls = await asOwner("select relrowsecurity as e, relforcerowsecurity as f from pg_class where relname = $1 and relnamespace = 'public'::regnamespace", [table]);
      expect(rls.rows[0], table).toEqual({ e: true, f: true });
    }
    await expect(app.withTenant(B.tenantId, (tx) => tx.query("insert into plugins (tenant_id, space_id, name, title) values ($1, $2, $3, 't')", [A.tenantId, A.spaceId, slug()]))).rejects.toThrow();
    // The data plane has no direct access to the plugin tables; the application role cannot insert assignments.
    for (const table of ['plugins', 'plugin_drafts', 'plugin_versions', 'plugin_runner_assignments']) {
      await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query(`select 1 from ${table} limit 1`)), table).rejects.toThrow(/permission denied/);
    }
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("insert into plugin_runner_assignments (runner_id, tenant_id, class, plugin_id, draft_id, bundle_hash) values ('t-x', $1, 'trial', $2, $3, $4)", [A.tenantId, p.pluginId, p.draftId, hash('x')]))).rejects.toThrow(/permission denied/);

    // Versions are immutable: no content change, no delete; only the person columns may be cleared.
    const changes: [string, unknown[]][] = [
      ["bundle = '{}'", []],
      ['bundle_hash = $2', [hash('o')]],
      ["manifest = '[]'", []],
      ['manifest_hash = $2', [hash('o')]],
      ['version = 9', []],
      ['fallback = true', []],
      ["approved_at = now() - interval '1 day'", []],
      ['author_id = $2', [A.auditorId]],
    ];
    for (const [set, extra] of changes) {
      await expect(asOwner(`update plugin_versions set ${set} where id = $1`, [v1, ...extra]), set).rejects.toThrow(/immutable|violates/);
    }
    await expect(asOwner('delete from plugin_versions where id = $1', [v1])).rejects.toThrow();
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update plugin_versions set manifest = '[]' where id = $1", [v1]))).rejects.toThrow(/permission denied/);
    await asOwner('update plugin_versions set author_id = null, approved_by = null where id = $1', [v1]);
    // A published plugin cannot be deleted (its versions keep it).
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('delete from plugins where id = $1', [p.pluginId]))).rejects.toThrow();

    // The approver is never the author.
    await expect(version(A, p, 2, A.memberId)).rejects.toThrow(/check/);
    await version(A, p, 2, A.auditorId);
    // Version numbers are unique per plugin.
    await expect(version(A, p, 2, A.auditorId)).rejects.toThrow();
  });

  it('plugin names are p-<slug> and unique per tenant; the current version is a version of the same plugin', async () => {
    const name = slug();
    await plugin(A, name);
    await expect(plugin(A, name)).rejects.toThrow();
    await plugin(B, name);
    for (const bad of ['bmi', 'p-', 'p-B', 'p-1x', `p-${'a'.repeat(30)}`]) await expect(plugin(A, bad), bad).rejects.toThrow();
    const p1 = await plugin(A);
    const p2 = await plugin(A);
    const v = await version(A, p2, 1, A.auditorId);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('update plugins set current_version_id = $2 where id = $1', [p1.pluginId, v]))).rejects.toThrow();
    await expect(asOwner("update plugins set name = 'p-renamed' where id = $1", [p1.pluginId])).rejects.toThrow(/immutable/);
  });

  it('a submitted draft is frozen and needs a passed check of the current bundle', async () => {
    const p = await plugin(A);
    const submit = (extra = '') => app.withTenant(A.tenantId, (tx) => tx.query(`update plugin_drafts set state = 'submitted', submitted_at = now(), synthetic_only = true${extra} where id = $1`, [p.draftId]));
    await expect(submit()).rejects.toThrow(/check/);
    await app.withTenant(A.tenantId, (tx) =>
      tx.query("update plugin_drafts set check_status = 'passed', checked_bundle_hash = bundle_hash, check_manifest = $2, check_manifest_hash = $3, check_problems = '[]', check_advisories = '[]', checked_at = now() where id = $1", [p.draftId, JSON.stringify(manifest), hash('m')]),
    );
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update plugin_drafts set state = 'submitted', submitted_at = now() where id = $1", [p.draftId]))).rejects.toThrow(/check/);
    await submit();
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('update plugin_drafts set bundle_hash = $2 where id = $1', [p.draftId, hash('other')]))).rejects.toThrow(/frozen/);
    await expect(asOwner('update plugin_drafts set author_id = $2 where id = $1', [p.draftId, A.auditorId])).rejects.toThrow(/immutable/);
    await app.withTenant(A.tenantId, (tx) => tx.query("update plugin_drafts set state = 'editing', review_note = '合成意见' where id = $1", [p.draftId]));
  });
});

describe('AC6 试跑会话快照', () => {
  it('REQ-FAC-002 会话的草稿插件快照不可改，auth_tool_context 返回它', async () => {
    const p = await plugin(A);
    const sid = randomUUID();
    const snapshot = [{ draftId: p.draftId, bundleHash: hash(p.name).toString('hex'), runnerId: 'plugin-runner-t1' }];
    await app.withTenant(A.tenantId, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, plugin_drafts) values ($1, $2, $3, $4, $5, 'clinical', $6)", [sid, A.tenantId, A.spaceId, A.memberId, A.instanceId, JSON.stringify(snapshot)]));
    await expect(asOwner("update sessions set plugin_drafts = '[]' where id = $1", [sid])).rejects.toThrow();
    await expect(asOwner('update sessions set plugin_drafts = null where id = $1', [sid])).rejects.toThrow(/immutable/);
    await asOwner("update sessions set status = 'active' where id = $1", [sid]);
    for (const bad of ['[]', '{}', JSON.stringify([1, 2, 3, 4])]) {
      await expect(app.withTenant(A.tenantId, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, plugin_drafts) values ($1, $2, $3, $4, $5, 'clinical', $6)", [randomUUID(), A.tenantId, A.spaceId, A.memberId, A.instanceId, bad])), bad).rejects.toThrow();
    }
    const cols = await asOwner("select pg_get_function_result('auth_tool_context(text)'::regprocedure) as r");
    expect((cols.rows[0] as { r: string }).r).toMatch(/instance_trial boolean, preset_author boolean, plugin_drafts jsonb, instance_class text, host_id text, domain_only boolean, turn_active boolean, executable_since_rebuild boolean, session_kind text, kernel_version text, composition_hash bytea, turn_started_at timestamp with time zone, instance_evaluation boolean[,)]/); // + instance_evaluation (spec 027, 0037); later columns appended after it (spec 024, 0039)
  });
});

describe('AC11 运行容器分配与插件目录', () => {
  it('NFR-SEC-001 plugin_runner_claim pins a free runner to the calling tenant; the catalog lists only live assignments', async () => {
    const p = await plugin(A);
    const q = await plugin(B);
    const tag = randomUUID().slice(0, 8);
    const [r1, r2] = [`t-${tag}-1`, `t-${tag}-2`];
    const claim = (seed: Seed, x: Plugin) =>
      app.withTenant(seed.tenantId, (tx) => tx.query<{ id: string | null }>('select plugin_runner_claim($1, $2, $3, $4, null, $5, $6) as id', ['trial', [r1, r2], x.pluginId, x.draftId, seed.memberId, hash(x.name)]));
    expect((await claim(A, p)).rows[0]!.id).toBe(r1);
    expect((await claim(B, q)).rows[0]!.id).toBe(r2);
    expect((await claim(A, p)).rows[0]!.id).toBeNull();
    // Tenant B cannot see tenant A's assignment; an assignment never changes tenant or bundle.
    const seen = await app.withTenant(B.tenantId, (tx) => tx.query('select runner_id from plugin_runner_assignments where runner_id = $1', [r1]));
    expect(seen.rows).toEqual([]);
    await expect(asOwner('update plugin_runner_assignments set bundle_hash = $2 where runner_id = $1', [r1, hash('o')])).rejects.toThrow(/pinned/);
    // Without a tenant context the claim is refused; a plugin of another tenant cannot be claimed for.
    await expect(app.withPlatform((tx) => tx.query("select plugin_runner_claim('trial', $1, $2, $3, null, null, $4)", [[`t-${tag}-3`], p.pluginId, p.draftId, hash('x')]))).rejects.toThrow();
    await expect(app.withTenant(B.tenantId, (tx) => tx.query("select plugin_runner_claim('trial', $1, $2, $3, null, null, $4)", [[`t-${tag}-3`], p.pluginId, p.draftId, hash('x')]))).rejects.toThrow();

    await app.withTenant(A.tenantId, (tx) => tx.query("update plugin_runner_assignments set status = 'ready', runner_instance = '4242' where runner_id = $1", [r1]));
    const catalog = await dataPlane.withPlatform((tx) => tx.query<{ runner_id: string; tenant_id: string; plugin_name: string; status: string; manifest_hash: Buffer | null }>('select * from plugin_catalog_assignments() where runner_id = any($1)', [[r1, r2]]));
    expect(catalog.rows.map((r) => [r.runner_id, r.tenant_id, r.plugin_name, r.status]).toSorted()).toEqual([
      [r1, A.tenantId, p.name, 'ready'],
      [r2, B.tenantId, q.name, 'loading'],
    ]);
    // The sweep function returns tenant ids only (each loop then reads per tenant under RLS).
    const tenants = await app.withPlatform((tx) => tx.query<{ tenant_id: string }>('select * from plugin_sweep_tenants()'));
    expect(tenants.fields.map((f) => f.name)).toEqual(['tenant_id']);
    expect(tenants.rows.map((r) => r.tenant_id)).toEqual(expect.arrayContaining([A.tenantId, B.tenantId]));
    // A retired plugin's trial assignment leaves the catalog.
    await app.withTenant(A.tenantId, (tx) => tx.query("update plugins set status = 'retired' where id = $1", [p.pluginId]));
    const after = await dataPlane.withPlatform((tx) => tx.query('select runner_id from plugin_catalog_assignments() where runner_id = $1', [r1]));
    expect(after.rows).toEqual([]);
    // The application role cannot read the catalog function; the data plane cannot claim.
    await expect(app.withPlatform((tx) => tx.query('select * from plugin_catalog_assignments()'))).rejects.toThrow(/permission denied/);
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query("select plugin_runner_claim('trial', '{}', $1, null, null, null, $2)", [p.pluginId, hash('x')]))).rejects.toThrow(/permission denied/);
  });

  it('NFR-SEC-001 调用后异常标记只针对 ready 且实例一致的分配；每位作者同时只占一个试跑运行容器', async () => {
    const p = await plugin(A);
    const q = await plugin(A);
    const tag = randomUUID().slice(0, 8);
    const [r1, r2] = [`m-${tag}-1`, `m-${tag}-2`];
    const claim = (x: Plugin) => app.withTenant(A.tenantId, (tx) => tx.query<{ id: string | null }>('select plugin_runner_claim($1, $2, $3, $4, null, $5, $6) as id', ['trial', [r1, r2], x.pluginId, x.draftId, A.memberId, hash(x.name)]));
    // The previous test left this author's assignment in place: start from none.
    await app.withTenant(A.tenantId, (tx) => tx.query("delete from plugin_runner_assignments where author_id = $1 and class = 'trial'", [A.memberId]));
    expect((await claim(p)).rows[0]!.id).toBe(r1);
    // L5: the same author's second plugin gets no second runner while the first assignment exists.
    expect((await claim(q)).rows[0]!.id).toBeNull();
    const mark = (instance: string | null) => dataPlane.withPlatform((tx) => tx.query<{ ok: boolean }>('select plugin_runner_mark_anomalous($1, $2) as ok', [r1, instance]));
    // L3: loading assignments and null instances are never marked.
    expect((await mark(null)).rows[0]!.ok).toBe(false);
    await app.withTenant(A.tenantId, (tx) => tx.query("update plugin_runner_assignments set status = 'ready', runner_instance = '77' where runner_id = $1", [r1]));
    expect((await mark(null)).rows[0]!.ok).toBe(false);
    expect((await mark('78')).rows[0]!.ok).toBe(false);
    expect((await mark('77')).rows[0]!.ok).toBe(true);
    expect((await mark('77')).rows[0]!.ok).toBe(false);
    const row = await app.withTenant(A.tenantId, (tx) => tx.query<{ status: string }>('select status from plugin_runner_assignments where runner_id = $1', [r1]));
    expect(row.rows[0]!.status).toBe('restarted');
    await app.withTenant(A.tenantId, (tx) => tx.query('delete from plugin_runner_assignments where runner_id = $1', [r1]));
    expect((await claim(q)).rows[0]!.id).toBe(r1);
    await app.withTenant(A.tenantId, (tx) => tx.query('delete from plugin_runner_assignments where runner_id = $1', [r1]));
  });
});
