// Spec 023 T001 / T005 / T007 (migration 0038) on the compose database: disclosures and the reveal budget are reachable by
// the data plane only, isolated by tenant, without delete on disclosures (cascade with the session), `last_at` the only
// updatable column; the reveal context and pending-write sources read only granted columns. Synthetic data only.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, PgHandleStore, PgHumanTurnSource, PgRevealBudgetStore, PgRevealContextSource } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';
import { effectivePrivileges } from './privileges.ts';

const owner = new Database(localDbConfig());
const dataPlane = new Database(localDbConfig('guling_dataplane'));
let A: Seed;
let B: Seed;
const h = (c: string) => `h_${c.repeat(20)}`;
/** The tenant's own handle scheme (spec 021: rows must carry it; pinned in beforeAll). */
const schemeOf = async (tenantId: string) => (await owner.withOwner((tx) => tx.query<{ s: number }>('select handle_scheme::int as s from tenants where id = $1', [tenantId]))).rows[0]!.s;

async function session(seed: Seed, o: { purpose?: string; parent?: string } = {}): Promise<string> {
  const id = randomUUID();
  await owner.withOwner(async (tx) => {
    await tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, $6, 'active')", [id, seed.tenantId, seed.spaceId, seed.memberId, seed.instanceId, o.purpose ?? 'clinical']);
    if (o.parent !== undefined) {
      await tx.query("insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id, parent_session_id, expires_at) values ($1, $2, $3, $4, $5, $6, $7, now() + interval '1 hour')", [`hd-${randomBytes(8).toString('hex')}`, seed.tenantId, seed.memberId, seed.spaceId, id, seed.instanceId, o.parent]);
    }
  });
  return id;
}

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'hd');
  B = await seedTenant(owner, 'hd');
  // Spec 021: a tenant stores handles only once its scheme is pinned (the data plane pins it on first use).
  for (const t of [A, B]) await dataPlane.withTenant(t.tenantId, (tx) => tx.query('select handle_scheme_pin()'));
}, 120_000);
afterAll(async () => {
  await Promise.all([owner.close(), dataPlane.close()]);
});

describe('NFR-SEC-001 handle_disclosures 与 handle_reveal_budget（规格 023 T001）', () => {
  it('NFR-SEC-001 handle_disclosures：RLS 跨租户为 0 行、guling_app 无任何权限、guling_dataplane 无 delete 且只能 update last_at、会话删除时级联', async () => {
    const app = await effectivePrivileges(owner, 'guling_app');
    expect([...app].filter((p) => p.includes('handle_disclosures') || p.includes('handle_reveal_budget') || p === 'execute:reveal_data_tool')).toEqual([]);
    const dp = await effectivePrivileges(owner, 'guling_dataplane');
    expect(dp.has('delete:handle_disclosures')).toBe(false);
    expect([...dp].filter((p) => p.startsWith('update:handle_disclosures.'))).toEqual(['update:handle_disclosures.last_at']);
    expect(dp.has('select:session_events.payload')).toBe(false);
    expect(dp.has('select:session_events.type')).toBe(true);
    expect(dp.has('select:kernel_credentials.credential_hash')).toBe(false);

    const s = await session(A);
    await dataPlane.withTenant(A.tenantId, (tx) => tx.query("insert into handle_disclosures (tenant_id, session_id, handle, connector, tool, scope, identifying_args) values ($1, $2, $3, 'his', 'patient_find', 'own', false)", [A.tenantId, s, h('a')]));
    const seenB = await dataPlane.withTenant(B.tenantId, (tx) => tx.query('select 1 from handle_disclosures'));
    expect(seenB.rowCount).toBe(0);
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query('delete from handle_disclosures'))).rejects.toThrow(/permission denied/);
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query("update handle_disclosures set scope = 'space'"))).rejects.toThrow(/permission denied/);
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query("insert into handle_disclosures (tenant_id, session_id, handle, connector, tool, scope, identifying_args, break_glass_id) values ($1, $2, $3, 'his', 't', 'own', false, gen_random_uuid())", [A.tenantId, s, h('b')]))).rejects.toThrow(/check constraint/);
    await owner.withOwner((tx) => tx.query('delete from sessions where id = $1', [s]));
    expect((await owner.withOwner((tx) => tx.query('select 1 from handle_disclosures where session_id = $1', [s]))).rowCount).toBe(0);
  });

  it('REQ-DP-004 披露在映射之后登记、每次披露更新 last_at、窗口按数据库时间', async () => {
    const s = await session(A);
    const store = new PgHandleStore(dataPlane);
    const row = { handle: h('c'), namespace: 'his:patient', scheme: await schemeOf(A.tenantId), sealedEnc: randomBytes(64) };
    const d = { sessionId: s, connector: 'his', tool: 'patient_find', scope: 'own' as const, identifyingArgs: false, handles: [h('c')] };
    await store.save(A.tenantId, [row]);
    await store.disclose(A.tenantId, d);
    const first = await owner.withOwner((tx) => tx.query<{ last_at: Date }>('select last_at from handle_disclosures where session_id = $1', [s]));
    expect(first.rowCount).toBe(1);
    await owner.withOwner((tx) => tx.query("update handle_disclosures set first_at = first_at - interval '25 hours', last_at = last_at - interval '25 hours' where session_id = $1", [s]));
    expect(await store.disclosures(A.tenantId, s, [h('c')])).toEqual([]);
    await store.disclose(A.tenantId, d);
    expect((await store.disclosures(A.tenantId, s, [h('c')])).map((r) => r.tool)).toEqual(['patient_find']);
    expect(await store.disclosures(B.tenantId, s, [h('c')])).toEqual([]);
  });

  it('REQ-DP-004 预算持久化：按表重建、超过 24 小时的行被清理（reveal-budget）', async () => {
    const budget = new PgRevealBudgetStore(dataPlane);
    await budget.record(A.tenantId, A.memberId, [h('d'), h('e')]);
    expect((await budget.snapshot(A.tenantId)).map((r) => r.handle).toSorted()).toEqual([h('d'), h('e')]);
    expect(await budget.snapshot(B.tenantId)).toEqual([]);
    await owner.withOwner((tx) => tx.query("update handle_reveal_budget set counted_at = now() - interval '25 hours' where tenant_id = $1 and handle = $2", [A.tenantId, h('d')]));
    expect(await budget.purge(A.tenantId)).toBe(1);
    expect((await budget.snapshot(A.tenantId)).map((r) => r.handle)).toEqual([h('e')]);
  });

  it('REQ-DP-004 显示上下文与人工轮次：列级读取、子会话的 parent_session_id、他租户不可见', async () => {
    const root = await session(A);
    const child = await session(A, { parent: root });
    const src = new PgRevealContextSource(dataPlane);
    const ctx = await src.load(A.tenantId, A.memberId, root);
    expect(ctx).toMatchObject({ sessionMemberId: A.memberId, active: true, parentSessionId: null, instanceClass: 'space', instanceTrial: false, evaluation: false, purpose: 'clinical', sessionKind: 'standard' });
    expect((await src.load(A.tenantId, A.memberId, child))!.parentSessionId).toBe(root);
    expect(await src.load(B.tenantId, A.memberId, root)).toBeUndefined();
    const turns = new PgHumanTurnSource(dataPlane);
    expect(await turns.lastUserMessageAt(A.tenantId, root)).toBeUndefined();
  });

  it('REQ-DP-004 审计写入失败或既有映射不可读时不登记披露（数据库部分：映射不可读、命名空间不符）', async () => {
    const s = await session(A);
    const store = new PgHandleStore(dataPlane);
    // A handle without a readable mapping (legacy rows with sealed_enc null can no longer exist: the column is not null
    // since spec 021) and a row of another connector.
    await store.save(A.tenantId, [{ handle: h('g'), namespace: 'lis:sample', scheme: await schemeOf(A.tenantId), sealedEnc: randomBytes(64) }]);
    await store.disclose(A.tenantId, { sessionId: s, connector: 'his', tool: 'patient_find', scope: 'own', identifyingArgs: false, handles: [h('f'), h('g')] });
    expect(await store.disclosures(A.tenantId, s, [h('f'), h('g')])).toEqual([]);
  });
});
