// Spec 045 security review L1: no list is silently truncated. Instance lists (personal view and all kernel instances),
// connector plugins of a space and the tenant market's reviewer candidates are read with cap + 1 and refused over the cap
// (`result-too-large`, 503); the personal quota's running count is counted, not taken from a capped list. Real PostgreSQL,
// synthetic data only.
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONNECTOR_PLUGINS_CAP, Database, INSTANCE_LIST_CAP, migrate, PERSONAL_LIST_CAP, PgInstanceStore, PgPersonalStore, PgPluginStore, PgTenantMarketRepository, REVIEWER_CANDIDATES_CAP } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const host = `lc-${randomUUID().slice(0, 6)}`;
const hash32 = (s: string) => createHash('sha256').update(s).digest();
let A: Seed;

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'lcap');
  await app.withTenant(A.tenantId, (tx) => tx.query("select runtime_host_pin($1, $2, 'personal', $3, $4, $5)", [host, A.tenantId, '-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----', `kid${randomUUID().slice(0, 8)}`, `sup-${host}`]));
}, 120_000);
afterAll(async () => {
  await owner.withOwner((tx) => tx.query('delete from runtime_host_pins where host_id = $1', [host]));
  await app.close();
  await owner.close();
});

async function personalRows(n: number, status: string, retained: boolean): Promise<void> {
  await owner.withOwner(async (tx) => {
    for (let i = 0; i < n; i++) {
      const id = `lc-${randomUUID().slice(0, 12)}`;
      await tx.query(
        `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, status, data_retained)
         values ($1, $2, 'pk', 'v', 'd', 'http://h', 'personal', $3, $4, $5, 'clinical', $6, $7, $8)`,
        [id, A.tenantId, host, A.memberId, A.spaceId, hash32(id), status, retained],
      );
    }
  });
}

describe('规格 045 安全审查 L1：列表不截断', () => {
  it('REQ-SES-010 个人实例列表与实例列表超过上限即 result-too-large，运行数按计数', async () => {
    const personal = new PgPersonalStore(app);
    const instances = new PgInstanceStore(app);
    await personalRows(1, 'ready', false);
    expect(await personal.runningCount(A.tenantId)).toBe(1);
    // exactly at the cap: listed in full (the seed's shared instance counts toward the all-instances list)
    await personalRows(PERSONAL_LIST_CAP - 1, 'stopped', true);
    expect((await personal.list(A.tenantId)).length).toBe(PERSONAL_LIST_CAP);
    await expect(instances.list(A.tenantId)).rejects.toMatchObject({ publicCode: 'result-too-large' });
    expect(INSTANCE_LIST_CAP).toBe(PERSONAL_LIST_CAP);
    await personalRows(1, 'stopped', true);
    await expect(personal.list(A.tenantId)).rejects.toMatchObject({ publicCode: 'result-too-large' });
    await expect(personal.list(A.tenantId, A.memberId)).rejects.toMatchObject({ publicCode: 'result-too-large' });
    // the running count does not depend on the list
    expect(await personal.runningCount(A.tenantId)).toBe(1);
  });

  it('REQ-PLG-001 空间的连接器插件超过上限即 result-too-large', async () => {
    const store = new PgPluginStore(app);
    await owner.withOwner(async (tx) => {
      for (let i = 0; i < CONNECTOR_PLUGINS_CAP; i++) await tx.query("insert into plugins (id, tenant_id, space_id, name, title, author_id) values ($1, $2, $3, $4, '合成插件', $5)", [randomUUID(), A.tenantId, A.spaceId, `p-lc${randomUUID().slice(0, 8)}`, A.memberId]);
    });
    expect((await store.listPlugins(A.tenantId, A.spaceId)).length).toBe(CONNECTOR_PLUGINS_CAP);
    await owner.withOwner((tx) => tx.query("insert into plugins (id, tenant_id, space_id, name, title, author_id) values ($1, $2, $3, $4, '合成插件', $5)", [randomUUID(), A.tenantId, A.spaceId, `p-lc${randomUUID().slice(0, 8)}`, A.memberId]));
    await expect(store.listPlugins(A.tenantId, A.spaceId)).rejects.toMatchObject({ publicCode: 'result-too-large' });
  });

  it('REQ-PLG-004 审核人候选超过上限即 result-too-large', async () => {
    const repo = new PgTenantMarketRepository(app);
    const admins = async (n: number) => owner.withOwner(async (tx) => {
      for (let i = 0; i < n; i++) await tx.query("insert into members (id, tenant_id, login, display_name, tenant_roles) values ($1, $2, $3, '管理员（合成）', '{tenant_admin}')", [randomUUID(), A.tenantId, `lc${randomUUID().slice(0, 8)}`]);
    });
    await admins(REVIEWER_CANDIDATES_CAP);
    expect((await repo.reviewerCandidates(A.tenantId, A.memberId)).length).toBe(REVIEWER_CANDIDATES_CAP);
    await admins(1);
    await expect(repo.reviewerCandidates(A.tenantId, A.memberId)).rejects.toMatchObject({ publicCode: 'result-too-large' });
  });
});
