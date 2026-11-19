// Spec 042 (migration 0026): member row disables (RLS, composite key, grants), the preparation column, and SKILL.md bodies
// readable only through market_skill_body (visibility, revocation clearing, immutability). Synthetic data only.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';
import { effectivePrivileges } from './privileges.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
let A: Seed & { admin1: string; admin2: string };
let B: Seed;

async function member(seed: Seed, tenantAdmin = false): Promise<string> {
  const id = randomUUID();
  await owner.withOwner((tx) => tx.query('insert into members (id, tenant_id, login, display_name, tenant_roles) values ($1, $2, $3, $4, $5)',
    [id, seed.tenantId, `m${id.slice(0, 8)}`, '成员（合成）', tenantAdmin ? ['tenant_admin'] : []]));
  return id;
}
const rowDisable = (seed: Seed, memberId: string, rowId = 'fx-wb-tool', pkg = '@guling-fixture/wb-demo', tenant = seed.tenantId) =>
  app.withTenant(seed.tenantId, (tx) => tx.query('insert into plugin_row_disables (id, tenant_id, member_id, package_name, row_id) values ($1, $2, $3, $4, $5)', [randomUUID(), tenant, memberId, pkg, rowId]));

/** A published tenant version with recorded skill bodies. */
async function published(seed: Seed & { admin1: string; admin2: string }, bodies: Record<string, string>): Promise<{ id: string; sha: Buffer }> {
  const entryId = randomUUID();
  const id = randomUUID();
  const sha = randomBytes(32);
  await app.withTenant(seed.tenantId, async (tx) => {
    await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by) values ($1, $2, $3, $4, $5)', [entryId, seed.tenantId, `@guling-rd/p-${id.slice(0, 6)}`, '合成插件', seed.admin1]);
    await tx.query('insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by) values ($1, $2, $3, $4, 10, $5)', [id, seed.tenantId, entryId, sha, seed.admin1]);
    await tx.query('select market_assign_reviewer($1, $2, $3)', [seed.admin1, id, seed.admin2]);
    await tx.query("update market_versions set state = 'pending-review', version = '1.0.0', packages = '[]', kernel_versions = '{0.2.2-rc.1}', skill_bodies = $2 where id = $1", [id, JSON.stringify(bodies)]);
    await tx.query("update market_versions set state = 'published', decided_by = $2, decided_at = now(), published_at = now() where id = $1", [id, seed.admin2]);
  });
  return { id, sha };
}
const body = (seed: Seed, sha: Buffer, name: string) => app.withTenant(seed.tenantId, async (tx) => (await tx.query<{ b: string | null }>('select market_skill_body($1, $2) as b', [sha, name])).rows[0]?.b ?? null);

beforeAll(async () => {
  await migrate(owner);
  const a = await seedTenant(owner, 'rda');
  B = await seedTenant(owner, 'rdb');
  A = { ...a, admin1: '', admin2: '' };
  A.admin1 = await member(A, true);
  A.admin2 = await member(A, true);
});
afterAll(async () => {
  await Promise.all([owner.close(), app.close()]);
});

describe('规格 042 AC6 成员行停用表', () => {
  it('REQ-PLG-003 按行停用记录跨租户不可见', async () => {
    await rowDisable(A, A.memberId, `fx-rls-${randomUUID().slice(0, 6)}`);
    expect((await app.withTenant(B.tenantId, (tx) => tx.query('select 1 from plugin_row_disables where member_id = $1', [A.memberId]))).rowCount).toBe(0);
    expect((await app.withTenant(A.tenantId, (tx) => tx.query('select 1 from plugin_row_disables where member_id = $1', [A.memberId]))).rowCount).toBeGreaterThan(0);
    // with check: a row for another tenant cannot be written from this tenant's context.
    await expect(app.withTenant(B.tenantId, (tx) => tx.query('insert into plugin_row_disables (id, tenant_id, member_id, package_name, row_id) values ($1, $2, $3, $4, $5)', [randomUUID(), A.tenantId, A.memberId, '@guling-fixture/x', 'r']))).rejects.toMatchObject({ code: '42501' });
    // Composite key: a member of another tenant cannot be referenced.
    await expect(rowDisable(B, A.memberId, 'r2')).rejects.toMatchObject({ code: '23503' });
  });

  it('REQ-PLG-003 行停用的唯一约束、格式检查与 guling_app 的权限', async () => {
    const m = await member(A);
    await rowDisable(A, m, 'fx-unique');
    await expect(rowDisable(A, m, 'fx-unique')).rejects.toMatchObject({ code: '23505' });
    await expect(rowDisable(A, m, '../bad')).rejects.toMatchObject({ code: '23514' });
    await expect(rowDisable(A, m, 'ok', 'Not A Package')).rejects.toMatchObject({ code: '23514' });
    const p = await effectivePrivileges(owner, 'guling_app');
    expect(p.has('select:plugin_row_disables.row_id')).toBe(true);
    expect(p.has('insert:plugin_row_disables.row_id')).toBe(true);
    expect(p.has('delete:plugin_row_disables')).toBe(true);
    expect([...p].filter((x) => x.startsWith('update:plugin_row_disables.'))).toEqual([]);
    // Member deletion cascades (member erasure path).
    await owner.withOwner((tx) => tx.query('delete from members where id = $1', [m]));
    expect((await owner.withOwner((tx) => tx.query('select 1 from plugin_row_disables where member_id = $1', [m]))).rowCount).toBe(0);
  });

  it('REQ-PLG-003 准备记录的行停用列缺省为空数组', async () => {
    const cols = await owner.withOwner((tx) => tx.query<{ d: string }>("select column_default as d from information_schema.columns where table_name = 'profile_preparations' and column_name = 'member_disabled_rows'"));
    expect(cols.rows[0]!.d).toContain('{}');
  });
});

describe('规格 042 AC10 SKILL.md 正文只经定义者函数读取', () => {
  it('REQ-PLG-007 应用角色不能直接读取 skill_bodies，只能经 market_skill_body', async () => {
    const p = await effectivePrivileges(owner, 'guling_app');
    expect(p.has('select:market_versions.skill_bodies')).toBe(false);
    expect(p.has('select:platform_plugin_versions.skill_bodies')).toBe(false);
    expect(p.has('select:market_versions.skills')).toBe(true);
    expect(p.has('execute:market_skill_body')).toBe(true);
    const v = await published(A, { 'wb-notes': '合成说明' });
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select skill_bodies from market_versions where id = $1', [v.id]))).rejects.toMatchObject({ code: '42501' });
    expect(await body(A, v.sha, 'wb-notes')).toBe('合成说明');
    expect(await body(A, v.sha, 'other')).toBeNull();
    expect(await body(A, v.sha, '../x')).toBeNull();
    expect(await body(B, v.sha, 'wb-notes')).toBeNull();
  });

  it('REQ-PLG-007 已发布版本的正文只能清空，撤回清单写入即清空且不再返回', async () => {
    const v = await published(A, { 'wb-notes': '合成说明' });
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set skill_bodies = '{\"wb-notes\":\"改写\"}' where id = $1", [v.id]))).rejects.toThrow(/immutable/);
    await app.withTenant(A.tenantId, (tx) => tx.query('insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by) values ($1, $2, $3, $4)', [A.tenantId, v.sha, v.id, A.admin1]));
    expect(await body(A, v.sha, 'wb-notes')).toBeNull();
    const left = await owner.withOwner((tx) => tx.query<{ b: unknown }>('select skill_bodies as b from market_versions where id = $1', [v.id]));
    expect(left.rows[0]!.b).toBeNull();
  });

  it('REQ-PLG-007 不是已发布或已撤回的版本不返回正文', async () => {
    const v = await published(A, { 'wb-notes': '合成说明' });
    await app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set state = 'withdrawn', withdrawn_reason = '合成' where id = $1", [v.id]));
    expect(await body(A, v.sha, 'wb-notes')).toBe('合成说明');
    await app.withTenant(A.tenantId, (tx) => tx.query("update market_versions set state = 'revoked', revoked_at = now() where id = $1", [v.id]));
    expect(await body(A, v.sha, 'wb-notes')).toBeNull();
  });

  it('REQ-PLG-007 下架（retired）条目的版本不返回正文，与平台分支一致（安全审查 L3）', async () => {
    const v = await published(A, { 'wb-notes': '合成说明' });
    expect(await body(A, v.sha, 'wb-notes')).toBe('合成说明');
    await app.withTenant(A.tenantId, (tx) => tx.query("update market_entries set status = 'retired' where id = (select entry_id from market_versions where id = $1)", [v.id]));
    expect(await body(A, v.sha, 'wb-notes')).toBeNull();
  });
});
