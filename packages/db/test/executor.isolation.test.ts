// Spec 024 (migration 0039): the executor gate of auth_tool_context, the child-session trigger, the executor placement,
// purge of child sessions, RLS and the data plane's column grants on executor_tasks. Synthetic data only.
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, PgCredentialStore, PgExecutorStore, PgTurnMarkers } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const dataPlane = new Database(localDbConfig('guling_dataplane'));
let A: Seed;
let B: Seed;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function executorInstance(seed: Seed): Promise<string> {
  const id = `px-${randomUUID().slice(0, 12)}`;
  await app.withTenant(seed.tenantId, (tx) => tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, executor_routing) values ($1, $2, 'ek', 'v', 'd', 'http://exec', 'executor', 'per-session')", [id, seed.tenantId]));
  return id;
}

async function rootSession(seed: Seed, purpose = 'clinical'): Promise<string> {
  const id = randomUUID();
  await app.withTenant(seed.tenantId, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, $6, 'active')", [id, seed.tenantId, seed.spaceId, seed.memberId, seed.instanceId, purpose]));
  return id;
}

async function child(seed: Seed, parent: string, instance: string, over: { member?: string; purpose?: string } = {}): Promise<string> {
  const id = randomUUID();
  await app.withTenant(seed.tenantId, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status, parent_session_id) values ($1, $2, $3, $4, $5, $6, 'active', $7)", [id, seed.tenantId, seed.spaceId, over.member ?? seed.memberId, instance, over.purpose ?? 'clinical', parent]));
  return id;
}

async function executor(seed: Seed, parent: string, childId: string, over: { status?: string; model?: string } = {}): Promise<string> {
  const id = randomUUID();
  await app.withTenant(seed.tenantId, async (tx) => {
    const n = (await tx.query<{ n: number }>('select coalesce(max(number), 0)::int + 1 as n from executor_tasks where parent_session_id = $1', [parent])).rows[0]!.n;
    await tx.query("insert into executor_tasks (id, tenant_id, parent_session_id, child_session_id, number, member_id, space_id, routing, model, in_domain_at_start, parent_route_in_domain_at_start) values ($1, $2, $3, $4, $5, $6, $7, 'per-session', $8, true, true)", [id, seed.tenantId, parent, childId, n, seed.memberId, seed.spaceId, over.model ?? 'local-exec']);
    if ((over.status ?? 'running') !== 'starting') await tx.query('update executor_tasks set status = $2 where id = $1', [id, over.status ?? 'running']);
  });
  return id;
}

async function credential(seed: Seed, session: string, instance: string, parent: string | null): Promise<string> {
  const raw = randomUUID();
  await app.withTenant(seed.tenantId, (tx) => tx.query('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id, parent_session_id) values ($1, $2, $3, $4, $5, $6, $7)', [sha(raw), seed.tenantId, seed.memberId, seed.spaceId, session, instance, parent]));
  return sha(raw);
}

const ctx = async (hash: string) => (await dataPlane.withPlatform((tx) => tx.query<{ session_id: string; purpose: string; executor_id: string | null; executor_model: string | null; instance_class: string }>('select session_id, purpose, executor_id, executor_model, instance_class from auth_tool_context($1)', [hash]))).rows[0];

async function setupExecutor(seed: Seed, purpose = 'clinical') {
  const parent = await rootSession(seed, purpose);
  const pool = await executorInstance(seed);
  const c = await child(seed, parent, pool, { purpose });
  const x = await executor(seed, parent, c);
  const hash = await credential(seed, c, pool, parent);
  return { parent, pool, child: c, executor: x, hash };
}

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'exa');
  B = await seedTenant(owner, 'exb');
});
afterAll(async () => {
  await Promise.all([owner.close(), app.close(), dataPlane.close()]);
});

describe('REQ-DP-002 auth_tool_context 执行者闸门', () => {
  it('REQ-DP-002 auth_tool_context 执行者闸门：父会话、运行中、截止时间、不可核验、用途取自父会话', async () => {
    const s = await setupExecutor(A, 'qc_audit');
    const c = await ctx(s.hash);
    expect(c).toMatchObject({ session_id: s.child, purpose: 'qc_audit', executor_id: s.executor, executor_model: 'local-exec', instance_class: 'executor' });
    const gates: [string, string][] = [
      ['executor not running', "update executor_tasks set status = 'sealing' where id = $X"],
      ['past the deadline', "update executor_tasks set deadline_at = now() - interval '1 second' where id = $X"],
      ['unverifiable', 'update executor_tasks set unverifiable_at = now() where id = $X'],
      ['parent closed', "update sessions set status = 'closed' where id = $P"],
      ['parent expired', "update sessions set expires_at = now() - interval '1 second' where id = $P"],
    ];
    for (const [label, sql] of gates) {
      const t = await setupExecutor(A);
      expect(await ctx(t.hash), `${label} (before)`).toBeDefined();
      await owner.withOwner((tx) => tx.query(sql.replace('$X', `'${t.executor}'`).replace('$P', `'${t.parent}'`)));
      expect(await ctx(t.hash), label).toBeUndefined();
    }
    // The member is deactivated: no context (the root gate already did this; the executor follows).
    const m = await setupExecutor(B);
    await owner.withOwner((tx) => tx.query("update members set status = 'disabled' where id = $1", [B.memberId]));
    expect(await ctx(m.hash)).toBeUndefined();
    await owner.withOwner((tx) => tx.query("update members set status = 'active' where id = $1", [B.memberId]));
  });

  it('REQ-KER-003 同一池实例上执行者 X 的凭据不能为执行者 Y 调用工具或数据挂载', async () => {
    const x = await setupExecutor(A);
    const y = await child(A, x.parent, x.pool);
    await executor(A, x.parent, y);
    // A credential naming Y's session but issued for X's parent on X's instance resolves to Y only (never X), and a
    // credential whose parent does not match its session is refused by the placement trigger.
    expect((await ctx(x.hash))!.session_id).toBe(x.child);
    const other = await rootSession(A);
    await expect(credential(A, y, x.pool, other)).rejects.toThrow(/executor-credential-session-mismatch/);
  });

  it('REQ-KER-003 执行者凭据只能绑定执行者类别实例', async () => {
    const parent = await rootSession(A);
    await expect(child(A, parent, A.instanceId)).rejects.toThrow(/executor-not-in-pool/);
    const pool = await executorInstance(A);
    // A root session or root credential on an executor-pool instance is refused.
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, 'clinical', 'active')", [randomUUID(), A.tenantId, A.spaceId, A.memberId, pool]))).rejects.toThrow(/executor-pool-root-session/);
    await expect(credential(A, parent, pool, null)).rejects.toThrow(/executor-pool-root-session/);
    // An executor credential on the space instance is refused.
    const c = await child(A, parent, pool);
    await expect(credential(A, c, A.instanceId, parent)).rejects.toThrow(/executor-not-in-pool/);
  });
});

describe('REQ-KER-003 子会话触发器', () => {
  it('REQ-KER-003 触发器拒绝深度 2，以及成员 / 空间 / 用途不一致', async () => {
    const s = await setupExecutor(A);
    await expect(child(A, s.child, s.pool)).rejects.toThrow(/executor-nested/);
    await expect(child(A, s.parent, s.pool, { purpose: 'research' })).rejects.toThrow(/executor-parent-mismatch/);
    await expect(child(A, s.parent, s.pool, { member: A.auditorId })).rejects.toThrow(/executor-parent-mismatch|foreign key|violates/);
    await expect(child(A, randomUUID(), s.pool)).rejects.toThrow();
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('update sessions set parent_session_id = null where id = $1', [s.child]))).rejects.toThrow();
  });
});

describe('REQ-SES-006 会话保留期只认根会话', () => {
  it('REQ-SES-006 sessions_to_purge 只返回根会话、purge_session 删除子会话', async () => {
    const s = await setupExecutor(A);
    await owner.withOwner(async (tx) => {
      await tx.query("update executor_tasks set status = 'completed' where id = $1", [s.executor]);
      await tx.query("update sessions set status = 'closed', closed_at = now() - interval '400 days' where id = any($1)", [[s.parent, s.child]]);
      await tx.query('update tenants set session_retention_days = 30 where id = $1', [A.tenantId]);
    });
    const listed = await owner.withTenant(A.tenantId, (tx) => tx.query<{ id: string }>('select id from sessions_to_purge(500)'));
    expect(listed.rows.map((r) => r.id)).not.toContain(s.child);
    const direct = await owner.withTenant(A.tenantId, (tx) => tx.query<{ outcome: string }>('select outcome from purge_session($1, 30)', [s.child]));
    expect(direct.rows[0]!.outcome).toBe('not-found');
  });
});

describe('NFR-SEC-001 executor_tasks RLS 与 guling_dataplane 列级授权', () => {
  it('NFR-SEC-001 executor_tasks RLS 与 guling_dataplane 列级授权', async () => {
    const s = await setupExecutor(A);
    expect((await app.withTenant(B.tenantId, (tx) => tx.query('select id from executor_tasks where id = $1', [s.executor]))).rows).toEqual([]);
    // The data plane may write exactly the three ledger columns.
    await dataPlane.withTenant(A.tenantId, (tx) => tx.query("update executor_tasks set l3_served_at = now(), ledger_epoch = $2 where id = $1", [s.executor, 'a'.repeat(32)]));
    await dataPlane.withTenant(A.tenantId, (tx) => tx.query('update executor_tasks set unverifiable_at = now() where id = $1', [s.executor]));
    for (const set of ["status = 'completed'", 'deadline_at = now()', "model = 'x'"]) await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query(`update executor_tasks set ${set} where id = $1`, [s.executor]))).rejects.toThrow(/permission denied/);
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query('delete from executor_tasks where id = $1', [s.executor]))).rejects.toThrow(/permission denied/);
    // The server cannot touch the ledger columns.
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('update executor_tasks set ledger_epoch = null where id = $1', [s.executor]))).rejects.toThrow(/permission denied/);
    // Other service roles have no privilege at all.
    for (const role of ['guling_gateway', 'guling_archiver', 'guling_pkgsrc']) {
      const r = await owner.withOwner((tx) => tx.query<{ n: number }>("select count(*)::int as n from information_schema.role_table_grants where table_name = 'executor_tasks' and grantee = $1", [role]));
      expect(r.rows[0]!.n, role).toBe(0);
    }
  });
});

describe('NFR-SEC-001 执行者凭据与安全审查修订（迁移 0043）', () => {
  it('NFR-SEC-001 revokeSession 级联吊销子会话凭据', async () => {
    const s = await setupExecutor(A);
    const root = await credential(A, s.parent, A.instanceId, null);
    await new PgCredentialStore(app).revokeSession(A.tenantId, s.parent);
    const rows = (await owner.withOwner((tx) => tx.query<{ credential_hash: string; revoked: boolean }>('select credential_hash, revoked_at is not null as revoked from kernel_credentials where credential_hash = any($1::text[])', [[root, s.hash]]))).rows;
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.revoked)).toBe(true);
    expect(await ctx(s.hash)).toBeUndefined();
  });

  it('NFR-SEC-001 server 对 executor_tasks 的 insert 只能写创建时的列', async () => {
    const parent = await rootSession(A);
    const pool = await executorInstance(A);
    const c = await child(A, parent, pool);
    for (const [col, value] of [['status', 'running'], ['l3_served_at', new Date()], ['ledger_epoch', 'a'.repeat(32)], ['unverifiable_at', new Date()], ['seal_mode', 'B']] as const) {
      await expect(app.withTenant(A.tenantId, (tx) => tx.query(`insert into executor_tasks (id, tenant_id, parent_session_id, child_session_id, number, member_id, space_id, routing, model, in_domain_at_start, parent_route_in_domain_at_start, ${col}) values ($1, $2, $3, $4, 1, $5, $6, 'per-session', 'm', true, true, $7)`, [randomUUID(), A.tenantId, parent, c, A.memberId, A.spaceId, value])), col).rejects.toThrow(/permission denied/);
    }
    // The store's insert answers undefined for an existing id (idempotent path, security review L3).
    const store = new PgExecutorStore(app);
    const row = { id: randomUUID(), tenantId: A.tenantId, parentSessionId: parent, childSessionId: c, number: 1, memberId: A.memberId, spaceId: A.spaceId, routing: 'per-session' as const, model: 'm', inDomainAtStart: true, parentRouteInDomainAtStart: true, tools: null, humanTurnId: null };
    expect(await store.insert(row)).toMatchObject({ deadlineAt: expect.any(Date) });
    expect(await store.insert(row)).toBeUndefined();
  });

  it('NFR-PRIV-002 方式 B 记入父会话，路由锁只列出活动的父会话', async () => {
    const store = new PgExecutorStore(app);
    const live = await rootSession(A);
    const closed = await rootSession(A);
    await store.markParentWrapped(A.tenantId, live);
    await store.markParentWrapped(A.tenantId, closed);
    await app.withTenant(A.tenantId, (tx) => tx.query("update sessions set status = 'closed' where id = $1", [closed]));
    const listed = await store.wrappedParents(A.tenantId, A.spaceId);
    expect(listed).toContain(live);
    expect(listed).not.toContain(closed);
    expect(await store.wrappedParents(B.tenantId)).not.toContain(live);
    // A child session is never marked; the data plane cannot write the column.
    const s = await setupExecutor(A);
    await expect(store.markParentWrapped(A.tenantId, s.child)).rejects.toThrow();
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query('update sessions set l3_wrapped_at = null where id = $1', [live]))).rejects.toThrow(/permission denied/);
  });

  it('REQ-SES-006 共享实例会话的回合来源经 auth_tool_context 返回', async () => {
    const parent = await rootSession(A);
    const hash = await credential(A, parent, A.instanceId, null);
    const origin = async () => (await dataPlane.withPlatform((tx) => tx.query<{ turn_origin: string | null }>('select turn_origin from auth_tool_context($1)', [hash]))).rows[0]?.turn_origin ?? null;
    const turns = new PgTurnMarkers(app);
    expect(await origin()).toBeNull();
    await turns.begin(A.tenantId, parent, 'executor');
    expect(await origin()).toBe('executor');
    await turns.end(A.tenantId, parent, A.instanceId);
    expect(await origin()).toBeNull();
    await turns.begin(A.tenantId, parent, 'human');
    expect(await origin()).toBe('human');
    await turns.end(A.tenantId, parent, A.instanceId);
  });
});

describe('NFR-PRIV-002 方式 B 标记的复审修订（迁移 0044）', () => {
  const gateway = new Database(localDbConfig('guling_gateway'));
  afterAll(async () => gateway.close());
  const facts = async (instanceId: string) => (await gateway.platformQuery<{ l3_wrapped: boolean }>('select l3_wrapped from auth_model_instance($1, 0)', [instanceId])).rows[0]?.l3_wrapped;

  it('NFR-PRIV-002 数据平面不能读取 l3_wrapped_at，任何角色都不能把它清空', async () => {
    const store = new PgExecutorStore(app);
    const parent = await rootSession(A);
    await store.markParentWrapped(A.tenantId, parent);
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query('select l3_wrapped_at from sessions where id = $1', [parent]))).rejects.toThrow(/permission denied/);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('update sessions set l3_wrapped_at = null where id = $1', [parent]))).rejects.toThrow(/l3-wrapped-immutable/);
    await expect(owner.withOwner((tx) => tx.query('update sessions set l3_wrapped_at = null where id = $1', [parent]))).rejects.toThrow(/l3-wrapped-immutable/);
  });

  it('NFR-PRIV-002 跨租户清扫只返回活动的方式 B 根会话 id；网关的实例事实带 l3_wrapped', async () => {
    const store = new PgExecutorStore(app);
    const live = await rootSession(A);
    const closed = await rootSession(B);
    await store.markParentWrapped(A.tenantId, live);
    await store.markParentWrapped(B.tenantId, closed);
    await app.withTenant(B.tenantId, (tx) => tx.query("update sessions set status = 'closed' where id = $1", [closed]));
    const all = await store.wrappedAll(1000);
    expect(all).toContainEqual({ tenantId: A.tenantId, id: live });
    expect(all.map((r) => r.id)).not.toContain(closed);
    await expect(dataPlane.withPlatform((tx) => tx.query('select * from ops_l3_wrapped_sessions(10)'))).rejects.toThrow(/permission denied/);
    expect(await facts(A.instanceId)).toBe(true);
    expect(await facts(B.instanceId)).toBe(false);
  });
});

describe('REQ-DP-002 已交出 L3 的执行者所在池实例（迁移 0045，规格 024 AC27 审查修订 M6）', () => {
  const gateway = new Database(localDbConfig('guling_gateway'));
  afterAll(async () => gateway.close());
  const served = async (instanceId: string) => (await gateway.platformQuery<{ executor_l3_served: boolean }>('select executor_l3_served from auth_model_instance($1, 0)', [instanceId])).rows[0]?.executor_l3_served;

  it('REQ-DP-002 auth_model_instance 在池实例上有已交出 L3 的未结束执行者时返回 executor_l3_served', async () => {
    const s = await setupExecutor(A);
    expect(await served(s.pool)).toBe(false);
    await dataPlane.withTenant(A.tenantId, (tx) => tx.query('update executor_tasks set l3_served_at = now(), ledger_epoch = $2 where id = $1', [s.executor, 'a'.repeat(32)]));
    expect(await served(s.pool)).toBe(true);
    // Ended executor whose child session is closed: no longer counted.
    await owner.withOwner(async (tx) => {
      await tx.query("update executor_tasks set status = 'completed', ended_at = now() where id = $1", [s.executor]);
      await tx.query("update sessions set status = 'closed' where id = $1", [s.child]);
    });
    expect(await served(s.pool)).toBe(false);
  });
});
