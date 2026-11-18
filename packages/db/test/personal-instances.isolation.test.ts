// Spec 039 (migration 0023): the personal key's partial unique index, immutable identity columns, host pin
// registration / release, executor placement, turn markers, function privileges and the quota-count guard.
// Synthetic data only.
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';
import { effectivePrivileges } from './privileges.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const gateway = new Database(localDbConfig('guling_gateway'));
const dataPlane = new Database(localDbConfig('guling_dataplane'));
let A: Seed;
let B: Seed;
const tag = randomUUID().slice(0, 6);
const hosts = [`pt-${tag}-1`, `pt-${tag}-2`, `pt-${tag}-3`];
const hash32 = (s: string) => createHash('sha256').update(s).digest();
const iid = () => `pi-${randomUUID().slice(0, 12)}`;

async function personal(seed: Seed, o: { id?: string; host?: string; status?: string; purpose?: string; member?: string; retained?: boolean } = {}): Promise<string> {
  const id = o.id ?? iid();
  await app.withTenant(seed.tenantId, (tx) =>
    tx.query(
      `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, status, data_retained)
       values ($1, $2, 'pk', 'v', 'd', 'http://h', 'personal', $3, $4, $5, $6, $7, $8, $9)`,
      [id, seed.tenantId, o.host ?? hosts[0], o.member ?? seed.memberId, seed.spaceId, o.purpose ?? 'clinical', hash32(id), o.status ?? 'ready', o.retained ?? false],
    ),
  );
  return id;
}

async function session(seed: Seed, instanceId: string): Promise<string> {
  const id = randomUUID();
  await app.withTenant(seed.tenantId, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, 'clinical', 'active')", [id, seed.tenantId, seed.spaceId, seed.memberId, instanceId]));
  return id;
}

const credential = (seed: Seed, sessionId: string, instanceId: string, parent: string | null) =>
  app.withTenant(seed.tenantId, (tx) =>
    tx.query('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id, parent_session_id) values ($1, $2, $3, $4, $5, $6, $7)', [
      createHash('sha256').update(randomUUID()).digest('hex'), seed.tenantId, seed.memberId, seed.spaceId, sessionId, instanceId, parent,
    ]),
  );

const pin = (seed: Seed, host: string, sup: string) =>
  app.withTenant(seed.tenantId, (tx) => tx.query("select runtime_host_pin($1, $2, 'personal', $3, $4, $5)", [host, seed.tenantId, '-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----', `kid${randomUUID().slice(0, 8)}`, sup]));

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'pia');
  B = await seedTenant(owner, 'pib');
});
afterAll(async () => {
  await owner.withOwner((tx) => tx.query('delete from runtime_host_pins where host_id = any($1)', [hosts]));
  await Promise.all([owner.close(), app.close(), gateway.close(), dataPlane.close()]);
});

describe('AC1 个人键', () => {
  it('REQ-SES-010 同键只有一个 starting、ready 或 draining 的实例', async () => {
    const first = await personal(A, { purpose: 'research' });
    await expect(personal(A, { purpose: 'research' })).rejects.toThrow(/kernel_instances_personal_key/);
    await app.withTenant(A.tenantId, (tx) => tx.query("update kernel_instances set status = 'draining' where id = $1", [first]));
    await expect(personal(A, { purpose: 'research', status: 'starting' })).rejects.toThrow(/kernel_instances_personal_key/);
    await app.withTenant(A.tenantId, (tx) => tx.query("update kernel_instances set status = 'stopped' where id = $1", [first]));
    await expect(personal(A, { purpose: 'research', status: 'starting' })).resolves.toBeTypeOf('string');
  });

  it('REQ-SES-010 实例身份列不可修改', async () => {
    const id = await personal(A, { purpose: 'qc_audit' });
    for (const set of ["instance_class = 'space'", 'member_id = $2', `space_id = $2`, "purpose = 'research'", `host_id = '${hosts[1]}'`]) {
      await expect(app.withTenant(A.tenantId, (tx) => tx.query(`update kernel_instances set ${set} where id = $1`, set.includes('$2') ? [id, A.auditorId] : [id]))).rejects.toThrow();
    }
    // Non-identity columns stay writable.
    await app.withTenant(A.tenantId, (tx) => tx.query('update kernel_instances set last_turn_ended_at = now(), pending_composition = true where id = $1', [id]));
  });

  it('REQ-SES-010 个人实例四元组与 host_id 必须齐全', async () => {
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, composition_hash) values ($1, $2, 'k', 'v', 'd', 'h', 'personal', $3)", [iid(), A.tenantId, hash32('x')]))).rejects.toThrow();
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, member_id) values ($1, $2, 'k', 'v', 'd', 'h', $3)", [iid(), A.tenantId, A.memberId]))).rejects.toThrow();
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, trial) values ($1, $2, 'k', 'v', 'd', 'h', 'space', true)", [iid(), A.tenantId]))).rejects.toThrow(/trial_class/);
  });
});

describe('AC2 宿主固定', () => {
  it('REQ-TEN-001 固定登记不能接管另一租户的有效固定', async () => {
    const h = hosts[1]!;
    await pin(A, h, 'sup-1');
    await expect(pin(B, h, 'sup-1')).rejects.toThrow(/host-pinned-elsewhere/);
    // RLS: B does not see A's pin.
    expect((await app.withTenant(B.tenantId, (tx) => tx.query('select 1 from runtime_host_pins where host_id = $1', [h]))).rowCount).toBe(0);
    expect((await app.withTenant(A.tenantId, (tx) => tx.query('select 1 from runtime_host_pins where host_id = $1', [h]))).rowCount).toBe(1);
    // A tenant argument other than the current tenant is refused.
    await expect(app.withTenant(B.tenantId, (tx) => tx.query("select runtime_host_pin($1, $2, 'personal', 'k', 'kid12345678', 's')", [h, A.tenantId]))).rejects.toThrow(/tenant mismatch/);
    // After a recycle (new supervisor instance) and release, B may pin.
    const retained = await personal(A, { host: h, status: 'stopped', retained: true, purpose: 'research' });
    await expect(pin(B, h, 'sup-2')).rejects.toThrow(/host-not-released/);
    const s = await session(A, retained);
    // M1: the release names the registration it observed; a stale observation or a live instance on the host refuses.
    await expect(app.withTenant(B.tenantId, (tx) => tx.query('select personal_host_release($1, $2, $3)', [h, A.tenantId, 'sup-other']))).rejects.toThrow(/pin-changed/);
    await expect(app.withTenant(B.tenantId, (tx) => tx.query('select personal_host_release($1, $2, $3)', [h, B.tenantId, 'sup-1']))).rejects.toThrow(/pin-changed/);
    const live = await personal(A, { host: h, status: 'ready', purpose: 'qc_audit', member: A.auditorId });
    await expect(app.withTenant(B.tenantId, (tx) => tx.query('select personal_host_release($1, $2, $3)', [h, A.tenantId, 'sup-1']))).rejects.toThrow(/host-busy/);
    await owner.withOwner((tx) => tx.query("update kernel_instances set status = 'stopped' where id = $1", [live]));
    const n = await app.withTenant(B.tenantId, (tx) => tx.query<{ n: number }>('select personal_host_release($1, $2, $3) as n', [h, A.tenantId, 'sup-1']));
    expect(n.rows[0]!.n).toBe(1);
    const row = (await owner.withOwner((tx) => tx.query<{ status: string; data_retained: boolean }>('select status, data_retained from kernel_instances where id = $1', [retained]))).rows[0]!;
    expect(row).toEqual({ status: 'stopped', data_retained: false });
    expect((await owner.withOwner((tx) => tx.query<{ status: string }>('select status from sessions where id = $1', [s]))).rows[0]!.status).toBe('interrupted');
    expect((await owner.withOwner((tx) => tx.query("select 1 from audit_events where tenant_id = $1 and type = 'runtime.host-released' and target = $2", [A.tenantId, h]))).rowCount).toBe(1);
    await pin(B, h, 'sup-2');
    expect((await owner.withOwner((tx) => tx.query<{ tenant_id: string }>('select tenant_id from runtime_host_pins where host_id = $1', [h]))).rows[0]!.tenant_id).toBe(B.tenantId);
  });

  it('REQ-TEN-001 auth_stamp_host 只返回登记，网关与数据平面可调用', async () => {
    const h = hosts[2]!;
    await pin(A, h, 'sup-x');
    for (const db of [gateway, dataPlane]) {
      const r = await db.withPlatform((tx) => tx.query<{ tenant_id: string; host_class: string }>('select tenant_id, host_class from auth_stamp_host($1)', [h]));
      expect(r.rows).toEqual([{ tenant_id: A.tenantId, host_class: 'personal' }]);
    }
    // L6: an unpin with a stale observation (another supervisor instance) is refused and leaves the pin.
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select runtime_host_unpin($1, $2, $3)', [h, A.tenantId, 'sup-older']))).rejects.toThrow(/pin-changed/);
    expect((await gateway.withPlatform((tx) => tx.query('select 1 from auth_stamp_host($1)', [h]))).rowCount).toBe(1);
    await app.withTenant(A.tenantId, (tx) => tx.query('select runtime_host_unpin($1, $2, $3)', [h, A.tenantId, 'sup-x']));
    expect((await gateway.withPlatform((tx) => tx.query('select 1 from auth_stamp_host($1)', [h]))).rowCount).toBe(0);
  });
});

describe('AC6 执行者放置', () => {
  it('NFR-SEC-008 执行者凭据不能绑定个人实例', async () => {
    const inst = await personal(A, { purpose: 'clinical', member: A.auditorId });
    await owner.withOwner((tx) => tx.query("insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, '{member}') on conflict do nothing", [A.tenantId, A.spaceId, A.auditorId]));
    const parent = await session(A, A.instanceId);
    const child = await session(A, A.instanceId);
    // insert
    await expect(credential(A, child, inst, parent)).rejects.toThrow(/executor-in-personal-instance/);
    // missing instance row
    await expect(credential(A, child, 'no-such-instance', parent)).rejects.toThrow(/executor-in-personal-instance/);
    // update of instance_id
    await credential(A, child, A.instanceId, parent);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('update kernel_credentials set instance_id = $1 where session_id = $2', [inst, child]))).rejects.toThrow(/permission denied|executor-in-personal-instance/);
    await expect(owner.withOwner((tx) => tx.query('update kernel_credentials set instance_id = $1 where session_id = $2', [inst, child]))).rejects.toThrow(/executor-in-personal-instance/);
    // A non-executor credential may bind a personal instance.
    await expect(credential(A, child, inst, null)).resolves.toBeDefined();
  });
});

describe('AC9 回合标记', () => {
  it('REQ-SES-010 turn_active 30 分钟后为假，clear_all_turn_markers 清除全部租户', async () => {
    const inst = await personal(B, { purpose: 'qc_audit' });
    const s = await session(B, inst);
    const cred = createHash('sha256').update(randomUUID()).digest('hex');
    await app.withTenant(B.tenantId, (tx) => tx.query('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id) values ($1, $2, $3, $4, $5, $6)', [cred, B.tenantId, B.memberId, B.spaceId, s, inst]));
    const ctx = () => dataPlane.withPlatform((tx) => tx.query<{ turn_active: boolean; instance_class: string; host_id: string }>('select turn_active, instance_class, host_id from auth_tool_context($1)', [cred]));
    expect((await ctx()).rows[0]).toEqual({ turn_active: false, instance_class: 'personal', host_id: hosts[0] });
    await app.withTenant(B.tenantId, (tx) => tx.query('update sessions set turn_id = gen_random_uuid(), turn_started_at = now() where id = $1', [s]));
    expect((await ctx()).rows[0]!.turn_active).toBe(true);
    await app.withTenant(B.tenantId, (tx) => tx.query("update sessions set turn_started_at = now() - interval '31 minutes' where id = $1", [s]));
    expect((await ctx()).rows[0]!.turn_active).toBe(false);
    await expect(app.withTenant(B.tenantId, (tx) => tx.query('update sessions set turn_id = null where id = $1', [s]))).rejects.toThrow(/turn_pair/);
    await app.withPlatform((tx) => tx.query('select clear_all_turn_markers()'));
    expect((await owner.withOwner((tx) => tx.query('select 1 from sessions where turn_id is not null'))).rowCount).toBe(0);
    const m = await gateway.withPlatform((tx) => tx.query<{ instance_class: string; domain_only: boolean; host_id: string }>('select instance_class, domain_only, host_id from auth_model_instance($1, 30)', [inst]));
    expect(m.rows[0]).toEqual({ instance_class: 'personal', domain_only: false, host_id: hosts[0] });
  });
});

describe('AC10 / AC16 名额与设置', () => {
  it('REQ-SES-010 personal_instance_counts 拒绝不属于当前租户的参数', async () => {
    await expect(app.withTenant(B.tenantId, (tx) => tx.query('select * from personal_instance_counts($1, $2)', [A.tenantId, A.memberId]))).rejects.toThrow(/tenant mismatch/);
    const r = await app.withTenant(A.tenantId, (tx) => tx.query<{ member_running: number; tenant_running: number }>('select * from personal_instance_counts($1, $2)', [A.tenantId, A.memberId]));
    expect(r.rows[0]!.tenant_running).toBeGreaterThanOrEqual(r.rows[0]!.member_running);
  });

  it('REQ-SES-010 个人实例设置的范围校验与审计', async () => {
    await owner.withOwner((tx) => tx.query("update members set tenant_roles = '{tenant_admin}' where id = $1", [A.auditorId]));
    const set = (args: unknown[]) => app.withTenant(A.tenantId, (tx) => tx.query('select set_tenant_personal_settings($1, $2, $3, $4, $5)', [...args, A.auditorId]));
    for (const bad of [[0, 3, 30, null], [null, 21, 30, null], [null, 3, 4, null], [null, 3, 30, 255], [null, 3, 30, 70000]]) await expect(set(bad)).rejects.toThrow(/personal-settings-invalid/);
    await set([10, 5, 60, 1024]);
    const t = (await owner.withOwner((tx) => tx.query('select personal_instance_max, personal_instance_member_max, personal_idle_minutes, personal_disk_quota_mib from tenants where id = $1', [A.tenantId]))).rows[0];
    expect(t).toEqual({ personal_instance_max: 10, personal_instance_member_max: 5, personal_idle_minutes: 60, personal_disk_quota_mib: 1024 });
    expect((await owner.withOwner((tx) => tx.query("select 1 from audit_events where tenant_id = $1 and type = 'tenant.personal-settings-changed'", [A.tenantId]))).rowCount).toBe(1);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select set_tenant_personal_settings(1, 3, 30, null, $1)', [A.memberId]))).rejects.toThrow(/tenant administrator/);
  });
});

describe('L3 函数权限', () => {
  const fns: Record<string, string[]> = {
    runtime_host_pin: ['guling_app'], runtime_host_unpin: ['guling_app'], personal_host_release: ['guling_app'], clear_all_turn_markers: ['guling_app'],
    personal_capacity_overview: ['guling_app'], set_tenant_personal_settings: ['guling_app'], auth_stamp_host: ['guling_gateway', 'guling_dataplane'],
    auth_model_instance: ['guling_gateway'], auth_tool_context: ['guling_dataplane'], personal_host_drop: [],
  };
  it('NFR-SEC-001 新函数固定 search_path、对 public 撤销执行，只授予设计所列角色', async () => {
    const roles = ['guling_app', 'guling_gateway', 'guling_dataplane', 'guling_archiver'];
    const privs = Object.fromEntries(await Promise.all(roles.map(async (r) => [r, await effectivePrivileges(owner, r)] as const)));
    for (const [fn, allowed] of Object.entries(fns)) {
      for (const r of roles) expect(privs[r]!.has(`execute:${fn}`), `${r} ${fn}`).toBe(allowed.includes(r));
    }
    const cfg = await owner.withOwner((tx) => tx.query<{ proname: string; proconfig: string[] | null; pub: boolean }>(
      "select proname, proconfig, has_function_privilege('public', p.oid, 'EXECUTE') as pub from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and proname = any($1)",
      [[...Object.keys(fns), 'personal_instance_counts', 'kernel_credentials_executor_placement', 'kernel_instances_identity_immutable']]));
    for (const row of cfg.rows) {
      expect(row.proconfig?.some((c) => c.startsWith('search_path=')), row.proname).toBe(true);
      expect(row.pub, row.proname).toBe(false);
    }
  });
});
