// Spec 044 (migration 0028): entry kind `data` and its immutability, the version's data declaration rules, `mcp_servers`
// as an object, the platform allowlist and runner pins (forced RLS, definer functions only), credential reference ownership,
// bindings, per-install tool confirmation and the catalog generation, role ceilings, session data mounts, auth_data_mount,
// data_tool_catalog, the evidence and reconciliation functions and the role grants. Synthetic data only.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPlugins } from '@guling/core';
import { Database, migrate, PgRevealDataToolSource, type Tx } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const dataPlane = new Database(localDbConfig('guling_dataplane'));
const hash32 = (s: string) => createHash('sha256').update(s).digest();
const iid = () => `dp-${randomUUID().slice(0, 12)}`;
const mountId = () => Array.from(randomBytes(16), (b) => 'abcdefghijklmnopqrstuvwxyz234567'[b % 32]).join('');
const sandboxKey = () => `sb-${Array.from(randomBytes(20), (b) => 'abcdefghijklmnopqrstuvwxyz234567'[b % 32]).join('')}`;
type S = Seed & { admin: string; admin2: string; platformAdmin: string };
let A: S;
let B: S;
const runners: string[] = [];

const asTenant = <T>(seed: Seed, fn: (tx: Tx) => Promise<T>) => app.withTenant(seed.tenantId, fn);

async function member(seed: Seed, o: { tenantAdmin?: boolean; platformAdmin?: boolean; roles?: string[] } = {}): Promise<string> {
  const id = randomUUID();
  await owner.withOwner(async (tx) => {
    await tx.query('insert into members (id, tenant_id, login, display_name, tenant_roles, platform_admin) values ($1, $2, $3, $4, $5, $6)',
      [id, seed.tenantId, `m${id.slice(0, 8)}`, '成员（合成）', o.tenantAdmin ? ['tenant_admin'] : [], o.platformAdmin ?? false]);
    await tx.query('insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, $4)', [seed.tenantId, seed.spaceId, id, o.roles ?? ['member']]);
  });
  return id;
}

/** A data entry with one published-shaped version row inserted by the owner (trigger rules are tested separately). */
async function entry(seed: S, kind: 'dsh' | 'data' = 'data'): Promise<{ entryId: string; versionId: string; sha: Buffer; name: string }> {
  const entryId = randomUUID();
  const versionId = randomUUID();
  const sha = randomBytes(32);
  const name = `@guling-dp/p-${entryId.slice(0, 6)}`;
  await asTenant(seed, async (tx) => {
    await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, kind) values ($1, $2, $3, $4, $5, $6)', [entryId, seed.tenantId, name, '合成数据插件', seed.admin, kind]);
    await tx.query('insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by) values ($1, $2, $3, $4, 10, $5)', [versionId, seed.tenantId, entryId, sha, seed.admin]);
  });
  return { entryId, versionId, sha, name };
}

/** `entry` and publish its version (reviewer admin2); data versions get a declaration on leaving `checking`. */
async function published(seed: S, kind: 'dsh' | 'data' = 'data'): Promise<{ entryId: string; versionId: string; sha: Buffer; name: string }> {
  const e = await entry(seed, kind);
  await asTenant(seed, async (tx) => {
    await tx.query('select market_assign_reviewer($1, $2, $3)', [seed.admin, e.versionId, seed.admin2]);
    const packages = JSON.stringify([{ name: e.name, version: '1.0.0', integrity: `sha512-${'B'.repeat(86)}==`, file: 'p-1.0.0.tgz', offset: 0, length: 4 }]);
    await tx.query(`update market_versions set state = 'pending-review', version = '1.0.0', packages = $2, kernel_versions = '{0.2.2-rc.1}'${kind === 'data' ? ", data_declaration = '{\"format\":1,\"servers\":[]}', data_admitted_kernels = '{0.2.2-rc.1}'" : ''} where id = $1`, [e.versionId, packages]);
    await tx.query("update market_versions set state = 'published', decided_by = $2, decided_at = now(), published_at = now() where id = $1", [e.versionId, seed.admin2]);
  });
  return e;
}

async function install(seed: S, e: { entryId: string; versionId: string; sha: Buffer; name: string }, scope: 'tenant' | 'space' = 'tenant'): Promise<string> {
  const id = randomUUID();
  await owner.withOwner((tx) =>
    tx.query(
      `insert into plugin_installs (id, tenant_id, kind, scope, space_id, source, entry_id, package_name, version_id, archive_sha256, created_by)
       values ($1, $2, 'install', $3, $4, 'tenant', $5, $6, $7, $8, $9)`,
      [id, seed.tenantId, scope, scope === 'space' ? seed.spaceId : null, e.entryId, e.name, e.versionId, e.sha, seed.admin],
    ),
  );
  return id;
}

async function personalSession(seed: S, member_?: string): Promise<{ instanceId: string; sessionId: string; credential: string; memberId: string }> {
  const memberId = member_ ?? (await member(seed));
  const instanceId = iid();
  const sessionId = randomUUID();
  const credential = createHash('sha256').update(randomUUID()).digest('hex');
  await owner.withOwner(async (tx) => {
    await tx.query(
      `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, status)
       values ($1, $2, 'pk', '0.2.2-rc.1', 'd', 'http://h', 'personal', 'dp-host', $3, $4, 'clinical', $5, 'ready')`,
      [instanceId, seed.tenantId, memberId, seed.spaceId, hash32(instanceId)],
    );
    await tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status) values ($1, $2, $3, $4, $5, 'clinical', 'active')", [sessionId, seed.tenantId, seed.spaceId, memberId, instanceId]);
    await tx.query('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id) values ($1, $2, $3, $4, $5, $6)', [credential, seed.tenantId, memberId, seed.spaceId, sessionId, instanceId]);
  });
  return { instanceId, sessionId, credential, memberId };
}

async function source(seed: S, state: 'active' | 'disabled' = 'active'): Promise<string> {
  const id = randomUUID();
  await asTenant(seed, (tx) =>
    tx.query("insert into data_sources (id, tenant_id, name, protocol, hostname, port, pinned, created_by, state, disabled_reason) values ($1, $2, $3, 'postgresql', $4, 5432, '{172.30.141.30}', $5, $6, $7)", [
      id, seed.tenantId, `src-${id.slice(0, 6)}`, `pg-${id.slice(0, 6)}.example.internal`, seed.admin, state, state === 'disabled' ? 'outside-allowlist' : null,
    ]),
  );
  return id;
}

async function bind(seed: S, installId: string, sourceId: string, ref = `ref-${randomUUID().slice(0, 8)}`): Promise<string> {
  await asTenant(seed, async (tx) => {
    await tx.query('insert into data_credential_refs (tenant_id, credential_ref, install_id) values ($1, $2, $3)', [seed.tenantId, ref, installId]);
    await tx.query("insert into data_plugin_bindings (id, tenant_id, install_id, server, source_name, data_source_id, credential_ref, account_ack, created_by) values ($1, $2, $3, 'synth', 'pg', $4, $5, true, $6)", [
      randomUUID(), seed.tenantId, installId, sourceId, ref, seed.admin,
    ]);
  });
  return ref;
}

async function runtime(seed: S, installId: string, sha: Buffer, o: { state?: string; retireAfter?: string; tier?: 'personal' | 'executor' } = {}): Promise<string> {
  const key = sandboxKey();
  await asTenant(seed, (tx) =>
    tx.query('insert into data_plugin_runtime (tenant_id, sandbox_key, install_id, archive_sha256, server, runner_id, state, retire_after, tier) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
      seed.tenantId, key, installId, sha, 'synth', 'runner-t1', o.state ?? 'ready', o.retireAfter ?? null, o.tier ?? 'personal',
    ]),
  );
  return key;
}

/** Spec 024 batch B: a running executor of the healthy mount's personal session, on an executor-pool instance. */
async function executorOf(seed: S, h: { s: { sessionId: string; memberId: string } }): Promise<{ pool: string; child: string; executorId: string; credential: string }> {
  const pool = iid();
  const child = randomUUID();
  const executorId = randomUUID();
  const credential = createHash('sha256').update(randomUUID()).digest('hex');
  await owner.withOwner(async (tx) => {
    await tx.query("insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, status, instance_class, executor_routing) values ($1, $2, 'ex', '0.2.2-rc.1', 'd', 'http://h', 'ready', 'executor', 'per-session')", [pool, seed.tenantId]);
    await tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status, parent_session_id) values ($1, $2, $3, $4, $5, 'clinical', 'active', $6)", [child, seed.tenantId, seed.spaceId, h.s.memberId, pool, h.s.sessionId]);
    await tx.query("insert into executor_tasks (id, tenant_id, parent_session_id, child_session_id, number, member_id, space_id, routing, model, in_domain_at_start, parent_route_in_domain_at_start, status) values ($1, $2, $3, $4, 1, $5, $6, 'per-session', 'local-exec', true, true, 'running')", [executorId, seed.tenantId, h.s.sessionId, child, h.s.memberId, seed.spaceId]);
    await tx.query('insert into kernel_credentials (credential_hash, tenant_id, member_id, space_id, session_id, instance_id, parent_session_id) values ($1, $2, $3, $4, $5, $6, $7)', [credential, seed.tenantId, h.s.memberId, seed.spaceId, child, pool, h.s.sessionId]);
  });
  return { pool, child, executorId, credential };
}

async function mount(seed: S, sessionId: string, installId: string, e: { versionId: string; sha: Buffer }, id = mountId()): Promise<string> {
  await asTenant(seed, (tx) =>
    tx.query("insert into session_data_mounts (tenant_id, session_id, mount_id, install_id, version_source, version_id, archive_sha256, server, kernel_version) values ($1, $2, $3, $4, 'tenant', $5, $6, 'synth', '0.2.2-rc.1')", [
      seed.tenantId, sessionId, id, installId, e.versionId, e.sha,
    ]),
  );
  return id;
}

async function tool(seed: S, installId: string, sha: Buffer, versionId: string, name: string, o: { confirmed?: boolean; observed?: Buffer; confirmedSig?: Buffer } = {}): Promise<void> {
  const sig = o.observed ?? hash32(name);
  await asTenant(seed, (tx) =>
    tx.query(
      `insert into data_tools (id, tenant_id, install_id, archive_sha256, version_source, version_id, server, tool, declared, observed, observed_signature, observed_at, state, confirmed, confirmed_signature, confirmed_by, confirmed_at)
       values ($1, $2, $3, $4, 'tenant', $5, 'synth', $6, $7, $8, $9, now(), $10, $11, $12, $13, $14)`,
      [randomUUID(), seed.tenantId, installId, sha, versionId, name, JSON.stringify({ name, kind: 'read', level: 'L1' }), JSON.stringify({ name, description: '合成', inputSchema: {} }), sig,
        o.confirmed === false ? 'pending' : 'confirmed', o.confirmed === false ? null : JSON.stringify({ level: 'L1', purposes: ['clinical'] }), o.confirmed === false ? null : (o.confirmedSig ?? sig),
        o.confirmed === false ? null : seed.admin, o.confirmed === false ? null : new Date()],
    ),
  );
}

const reportLeak = (credential: string, m: string) => dataPlane.withPlatform((tx) => tx.query<{ ok: boolean }>('select data_report_credential_leak($1, $2) as ok', [credential, m]));
const authMount = (credential: string, m: string) => dataPlane.withPlatform((tx) => tx.query<Record<string, unknown>>('select * from auth_data_mount($1, $2)', [credential, m]));

/** A complete, healthy data mount for a fresh personal session; returns everything a test may vary. */
async function healthy(seed: S) {
  const e = await published(seed);
  const installId = await install(seed, e);
  const src = await source(seed);
  await bind(seed, installId, src);
  const key = await runtime(seed, installId, e.sha);
  const s = await personalSession(seed);
  const m = await mount(seed, s.sessionId, installId, e);
  return { e, installId, src, key, s, m };
}

beforeAll(async () => {
  await migrate(owner);
  for (const p of ['dpa', 'dpb'] as const) {
    const base = await seedTenant(owner, p);
    const s = { ...base, admin: '', admin2: '', platformAdmin: '' } as S;
    s.admin = await member(s, { tenantAdmin: true });
    s.admin2 = await member(s, { tenantAdmin: true });
    s.platformAdmin = await member(s, { platformAdmin: true });
    if (p === 'dpa') A = s;
    else B = s;
  }
});
afterAll(async () => {
  await owner.withOwner((tx) => tx.query('delete from data_runner_pins where runner_id = any($1)', [runners]));
  await Promise.all([owner.close(), app.close(), dataPlane.close()]);
});

describe('AC1 条目类别与数据声明', () => {
  it('REQ-DP-009 条目类别创建后不可修改', async () => {
    const e = await entry(A, 'data');
    await expect(asTenant(A, (tx) => tx.query("update market_entries set kind = 'dsh' where id = $1", [e.entryId]))).rejects.toThrow();
    await expect(owner.withOwner((tx) => tx.query("update market_entries set kind = 'dsh' where id = $1", [e.entryId]))).rejects.toThrow(/entry kind is immutable/);
    await expect(asTenant(A, (tx) => tx.query("insert into market_entries (id, tenant_id, package_name, title, created_by, kind) values ($1, $2, '@x/y-bad-kind', 't', $3, 'http')", [randomUUID(), A.tenantId, A.admin]))).rejects.toThrow(/kind_check/);
  });

  it('REQ-DP-009 data 条目的版本离开 checking 时须有声明，dsh 条目不能有声明，声明写入后不可修改', async () => {
    const d = await entry(A, 'data');
    const plain = await entry(A, 'dsh');
    await expect(asTenant(A, (tx) => tx.query("update market_versions set data_declaration = '{\"format\":1}' where id = $1", [plain.versionId]))).rejects.toThrow(/non-data entry/);
    await expect(asTenant(A, (tx) => tx.query("update market_versions set state = 'rejected', reject_code = 'data-declaration-missing' where id = $1", [d.versionId]))).resolves.toBeDefined();
    const d2 = await entry(A, 'data');
    await expect(owner.withOwner((tx) => tx.query("update market_versions set state = 'needs-decision' where id = $1", [d2.versionId]))).rejects.toThrow(/without a declaration/);
    await asTenant(A, (tx) => tx.query("update market_versions set data_declaration = '{\"format\":1,\"servers\":[]}', data_admitted_kernels = '{0.2.2-rc.1}' where id = $1", [d2.versionId]));
    await expect(asTenant(A, (tx) => tx.query("update market_versions set data_declaration = '{\"format\":1,\"servers\":[1]}' where id = $1", [d2.versionId]))).rejects.toThrow(/immutable/);
    await expect(asTenant(A, (tx) => tx.query("update market_versions set data_admitted_kernels = '{x}' where id = $1", [d2.versionId]))).rejects.toThrow(/immutable/);
  });

  it('REQ-DP-009 mcp_servers 只接受按内核版本的对象，现有的空数组已迁移为空对象', async () => {
    const e = await entry(A, 'dsh');
    await expect(owner.withOwner((tx) => tx.query("update market_versions set mcp_servers = '[]' where id = $1", [e.versionId]))).rejects.toThrow(/mcp_servers_check/);
    await owner.withOwner((tx) => tx.query(`update market_versions set mcp_servers = '{"0.2.2-rc.1":[{"rowId":"r","bundle":"b","serverName":"s","transport":"stdio"}]}' where id = $1`, [e.versionId]));
    const arrays = await owner.withOwner((tx) => tx.query<{ n: number }>("select (select count(*) from market_versions where jsonb_typeof(mcp_servers) = 'array') + (select count(*) from platform_plugin_versions where jsonb_typeof(mcp_servers) = 'array') as n"));
    expect(Number(arrays.rows[0]!.n)).toBe(0);
  });
});

describe('AC3 平台表与允许清单', () => {
  it('REQ-DP-009 只有平台管理员能维护允许清单，平台表强制 RLS 且应用角色没有表权限', async () => {
    await expect(app.withPlatform((tx) => tx.query('select * from platform_data_allowlist'))).rejects.toThrow(/permission denied/);
    await expect(app.withPlatform((tx) => tx.query('select * from data_runner_pins'))).rejects.toThrow(/permission denied/);
    await expect(app.withPlatform((tx) => tx.query("select * from platform_data_allowlist_put($1, $2, '172.30.141.30/32', '{5432}', null, '合成')", [A.admin, A.tenantId]))).rejects.toThrow(/not a platform admin/);
    const put = await app.withPlatform((tx) => tx.query<{ id: string; ports: number[] }>("select * from platform_data_allowlist_put($1, $2, '172.30.141.30/32', '{5432,5432,8443}', null, '合成')", [A.platformAdmin, A.tenantId]));
    expect(put.rows[0]!.ports).toEqual([5432, 8443]);
    const forA = await asTenant(A, (tx) => tx.query<Record<string, unknown>>('select * from data_allowlist_for()'));
    expect(forA.rows.map((r) => r.id)).toContain(put.rows[0]!.id);
    expect(Object.keys(forA.rows[0]!)).toEqual(['id', 'cidr', 'ports', 'host_suffix']);
    expect((await asTenant(B, (tx) => tx.query('select * from data_allowlist_for()'))).rows.map((r) => (r as { id: string }).id)).not.toContain(put.rows[0]!.id);
    await expect(app.withPlatform((tx) => tx.query('select * from platform_data_allowlist_delete($1, $2)', [A.admin, put.rows[0]!.id]))).rejects.toThrow(/not a platform admin/);
    const del = await app.withPlatform((tx) => tx.query<{ tenant_id: string }>('select * from platform_data_allowlist_delete($1, $2)', [A.platformAdmin, put.rows[0]!.id]));
    expect(del.rows[0]!.tenant_id).toBe(A.tenantId);
    const rls = await owner.withOwner((tx) => tx.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('platform_data_allowlist','data_runner_pins','data_sources','data_credential_refs','data_plugin_bindings','data_tools','data_catalog_generations','data_plugin_space_roles','data_plugin_runtime','session_data_mounts')"));
    expect(rls.rows).toHaveLength(10);
    for (const r of rls.rows) expect([r.relname, r.relrowsecurity, r.relforcerowsecurity]).toEqual([r.relname, true, true]);
  });

  it('REQ-DP-009 运行器固定：首次记录，之后返回记录中的租户', async () => {
    const id = `runner-${randomUUID().slice(0, 8)}`;
    runners.push(id);
    const first = await app.withPlatform((tx) => tx.query<{ t: string }>('select data_runner_pin($1, $2) as t', [id, A.tenantId]));
    const again = await app.withPlatform((tx) => tx.query<{ t: string }>('select data_runner_pin($1, $2) as t', [id, B.tenantId]));
    expect([first.rows[0]!.t, again.rows[0]!.t]).toEqual([A.tenantId, A.tenantId]);
  });
});

describe('AC4 绑定与凭据引用', () => {
  it('REQ-DP-009 同一凭据引用不能被两个安装共用', async () => {
    const e1 = await published(A);
    const e2 = await published(A);
    const i1 = await install(A, e1);
    const i2 = await install(A, e2);
    const src = await source(A);
    const ref = await bind(A, i1, src);
    await expect(asTenant(A, (tx) => tx.query('insert into data_credential_refs (tenant_id, credential_ref, install_id) values ($1, $2, $3)', [A.tenantId, ref, i2]))).rejects.toThrow(/duplicate key/);
    // A binding of the second install cannot borrow the first install's reference.
    await expect(asTenant(A, (tx) => tx.query("insert into data_plugin_bindings (id, tenant_id, install_id, server, source_name, data_source_id, credential_ref, account_ack, created_by) values ($1, $2, $3, 'synth', 'pg', $4, $5, true, $6)", [randomUUID(), A.tenantId, i2, src, ref, A.admin]))).rejects.toThrow(/foreign key/);
    await expect(asTenant(A, (tx) => tx.query("insert into data_plugin_bindings (id, tenant_id, install_id, server, source_name, data_source_id, credential_ref, account_ack, created_by) values ($1, $2, $3, 'synth', 'fhir', $4, $5, false, $6)", [randomUUID(), A.tenantId, i1, src, ref, A.admin]))).rejects.toThrow(/account_ack/);
  });

  it('REQ-DP-009 工具确认按安装记录，同一归档的两个安装互不沿用', async () => {
    const e = await published(A);
    const i1 = await install(A, e);
    const i2 = await install(A, e, 'space');
    await tool(A, i1, e.sha, e.versionId, 'count_by_ward');
    await tool(A, i2, e.sha, e.versionId, 'count_by_ward', { confirmed: false });
    const rows = await asTenant(A, (tx) => tx.query<{ install_id: string; state: string }>('select install_id, state from data_tools where archive_sha256 = $1 order by state', [e.sha]));
    expect(rows.rows.map((r) => [r.install_id, r.state])).toEqual([[i1, 'confirmed'], [i2, 'pending']]);
    await expect(tool(A, i1, e.sha, e.versionId, 'count_by_ward')).rejects.toThrow(/duplicate key/);
  });

  it('REQ-DP-009 目录代号在确认、重开与绑定变化时递增', async () => {
    const e = await published(A);
    const i = await install(A, e);
    const gen = async () => Number((await asTenant(A, (tx) => tx.query<{ g: string }>('select generation as g from data_catalog_generations where install_id = $1', [i]))).rows[0]?.g ?? 0);
    await tool(A, i, e.sha, e.versionId, 't1', { confirmed: false });
    const g1 = await gen();
    await asTenant(A, (tx) => tx.query("update data_tools set state = 'blocked', blocked_reason = 'tool-blocked' where install_id = $1", [i]));
    const g2 = await gen();
    await bind(A, i, await source(A));
    const g3 = await gen();
    expect(g1).toBeGreaterThanOrEqual(1);
    expect(g2).toBe(g1 + 1);
    expect(g3).toBe(g2 + 1);
  });
});

describe('AC2 角色上限与收窄', () => {
  it('REQ-DP-009 空间负责人的收窄必须在租户管理员的上限之内', async () => {
    const e = await published(A);
    const i = await install(A, e);
    await asTenant(A, (tx) => tx.query("insert into data_plugin_space_roles (tenant_id, install_id, space_id, ceiling_roles, roles, updated_by) values ($1, $2, $3, '{member,doctor}', '{member}', $4)", [A.tenantId, i, A.spaceId, A.admin]));
    await expect(asTenant(A, (tx) => tx.query("update data_plugin_space_roles set roles = '{nurse}' where install_id = $1", [i]))).rejects.toThrow(/roles-invalid/);
    await asTenant(A, (tx) => tx.query("update data_plugin_space_roles set roles = '{}' where install_id = $1", [i]));
    await asTenant(A, (tx) => tx.query("update data_plugin_space_roles set ceiling_roles = null, roles = '{nurse}' where install_id = $1", [i]));
  });
});

describe('AC10 / AC11 会话数据挂载与 auth_data_mount', () => {
  it('REQ-DP-010 会话数据挂载写入后不可修改并随会话删除', async () => {
    const h = await healthy(A);
    await expect(asTenant(A, (tx) => tx.query("update session_data_mounts set server = 'other' where mount_id = $1", [h.m]))).rejects.toThrow(/permission denied/);
    await expect(owner.withOwner((tx) => tx.query("update session_data_mounts set server = 'other' where mount_id = $1", [h.m]))).rejects.toThrow(/immutable/);
    await owner.withOwner(async (tx) => {
      await tx.query('delete from kernel_credentials where session_id = $1', [h.s.sessionId]);
      await tx.query('delete from sessions where id = $1', [h.s.sessionId]);
    });
    const left = await owner.withOwner((tx) => tx.query('select 1 from session_data_mounts where session_id = $1', [h.s.sessionId]));
    expect(left.rows).toHaveLength(0);
  });

  it('REQ-DP-010 本会话的健康挂载返回运行器、沙箱与目录代号，他会话的挂载 id 为空', async () => {
    const h = await healthy(A);
    const r = await authMount(h.s.credential, h.m);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ refusal: null, sandbox_key: h.key, runner_id: 'runner-t1', install_id: h.installId, server: 'synth', kernel_version: '0.2.2-rc.1', instance_id: h.s.instanceId });
    expect(Number(r.rows[0]!.generation)).toBeGreaterThanOrEqual(1);
    const other = await personalSession(A);
    expect((await authMount(other.credential, h.m)).rows).toHaveLength(0);
    // Another tenant's credential never sees it either.
    const b = await personalSession(B);
    expect((await authMount(b.credential, h.m)).rows).toHaveLength(0);
    expect((await authMount(h.s.credential, 'not-a-mount-id!')).rows).toHaveLength(0);
  });

  it('REQ-DP-010 执行者会话的凭据没有父会话的数据挂载（自己的挂载行之外一律为空）', async () => {
    const h = await healthy(A);
    const x = await executorOf(A, h);
    // Without its own row (the server copies the parent's mounts when it opens the executor): nothing.
    expect((await authMount(x.credential, h.m)).rows).toHaveLength(0);
  });

  it('REQ-DP-009 执行者的数据挂载为父会话挂载与委派工具的交集，只在生产监听上可用（数据库一侧：执行者层沙箱、逐次复判）', async () => {
    const h = await healthy(A);
    const execKey = await runtime(A, h.installId, h.e.sha, { tier: 'executor' });
    const x = await executorOf(A, h);
    await mount(A, x.child, h.installId, h.e, h.m);
    const r = await authMount(x.credential, h.m);
    expect(r.rows).toHaveLength(1);
    // The executor tier's sandbox, never the personal one (AC28); the personal credential keeps the personal sandbox.
    expect(r.rows[0]).toMatchObject({ refusal: null, sandbox_key: execKey, session_id: x.child, instance_id: x.pool });
    expect((await authMount(h.s.credential, h.m)).rows[0]).toMatchObject({ sandbox_key: h.key });
    // Not running / past the deadline / unverifiable: no row.
    for (const set of ["status = 'completed'", "deadline_at = now() - interval '1 second'", 'unverifiable_at = now()']) {
      await owner.withOwner((tx) => tx.query(`update executor_tasks set ${set} where id = $1`, [x.executorId]));
      expect((await authMount(x.credential, h.m)).rows, set).toHaveLength(0);
      await owner.withOwner((tx) => tx.query("update executor_tasks set status = 'running', deadline_at = now() + interval '10 minutes', unverifiable_at = null where id = $1", [x.executorId]));
    }
    expect((await authMount(x.credential, h.m)).rows).toHaveLength(1);
  });

  it('REQ-DP-009 执行者启动后绑定或挂载被撤销即拒绝（数据库一侧）', async () => {
    const h = await healthy(A);
    await runtime(A, h.installId, h.e.sha, { tier: 'executor' });
    const x = await executorOf(A, h);
    await mount(A, x.child, h.installId, h.e, h.m);
    expect((await authMount(x.credential, h.m)).rows[0]).toMatchObject({ refusal: null });
    // A data source of the binding disabled: refused on the next call.
    await asTenant(A, (tx) => tx.query("update data_sources set state = 'disabled', disabled_reason = 'outside-allowlist' where id = $1", [h.src]));
    expect((await authMount(x.credential, h.m)).rows[0]).toMatchObject({ refusal: 'data-plugin-unavailable' });
    await asTenant(A, (tx) => tx.query("update data_sources set state = 'active', disabled_reason = null where id = $1", [h.src]));
    // The parent's session closed: nothing.
    await owner.withOwner((tx) => tx.query("update sessions set status = 'closed' where id = $1", [h.s.sessionId]));
    expect((await authMount(x.credential, h.m)).rows).toHaveLength(0);
  });

  it('REQ-DP-009 父会话的挂载已不同（另一个归档）即拒绝', async () => {
    const h = await healthy(A);
    await runtime(A, h.installId, h.e.sha, { tier: 'executor' });
    const x = await executorOf(A, h);
    // The child's row names another archive than the parent's current one.
    await asTenant(A, (tx) => tx.query("insert into session_data_mounts (tenant_id, session_id, mount_id, install_id, version_source, version_id, archive_sha256, server, kernel_version) values ($1, $2, $3, $4, 'tenant', $5, $6, 'synth', '0.2.2-rc.1')", [A.tenantId, x.child, h.m, h.installId, h.e.versionId, hash32('other-archive')]));
    expect((await authMount(x.credential, h.m)).rows).toHaveLength(0);
  });

  it('NFR-SEC-009 显示复判只看个人层；运行时行的层级唯一约束', async () => {
    const h = await healthy(A);
    await runtime(A, h.installId, h.e.sha, { tier: 'executor', state: 'stopped' });
    const rows = (await dataPlane.withTenant(A.tenantId, (tx) => tx.query<{ refusal: string | null }>('select refusal from reveal_data_tool($1, $2, $3)', [h.s.sessionId, h.m, 'count_by_ward']))).rows;
    expect(rows[0]?.refusal ?? null).toBeNull();
    await expect(runtime(A, h.installId, h.e.sha, { tier: 'executor' })).rejects.toThrow(/duplicate|unique/);
  });

  it('NFR-SEC-008 数据平面报告的凭据回显只标记本凭据挂载的运行时行，之后挂载被拒（安全审查 L5）', async () => {
    const h = await healthy(A);
    const other = await personalSession(A);
    expect((await reportLeak(other.credential, h.m)).rows[0]!.ok).toBe(false);
    expect((await authMount(h.s.credential, h.m)).rows[0]).toMatchObject({ refusal: null });
    expect((await reportLeak(h.s.credential, h.m)).rows[0]!.ok).toBe(true);
    expect((await authMount(h.s.credential, h.m)).rows[0]).toMatchObject({ refusal: 'data-plugin-unavailable' });
    const row = (await owner.withOwner((tx) => tx.query<{ leak_reported_at: Date | null }>('select leak_reported_at from data_plugin_runtime where tenant_id = $1 and sandbox_key = $2', [A.tenantId, h.key]))).rows[0];
    expect(row?.leak_reported_at).not.toBeNull();
  });

  it('REQ-DP-009 安装卸载、空间禁用、安全撤回、数据源停用与沙箱未就绪均拒绝 data-plugin-unavailable', async () => {
    const refusal = async (h: Awaited<ReturnType<typeof healthy>>) => (await authMount(h.s.credential, h.m)).rows[0]?.refusal;
    const h1 = await healthy(A);
    await owner.withOwner((tx) => tx.query("update data_plugin_runtime set state = 'starting' where sandbox_key = $1", [h1.key]));
    expect(await refusal(h1)).toBe('data-plugin-unavailable');
    const h2 = await healthy(A);
    await owner.withOwner((tx) => tx.query("update data_sources set state = 'disabled', disabled_reason = 'mixed' where id = $1", [h2.src]));
    expect(await refusal(h2)).toBe('data-plugin-unavailable');
    const h3 = await healthy(A);
    await owner.withOwner((tx) => tx.query('insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by) values ($1, $2, $3, $4)', [A.tenantId, h3.e.sha, h3.e.versionId, A.admin]));
    expect(await refusal(h3)).toBe('data-plugin-unavailable');
    const h4 = await healthy(A);
    await owner.withOwner((tx) => tx.query("insert into plugin_installs (id, tenant_id, kind, scope, space_id, package_name, created_by) values ($1, $2, 'disable', 'space', $3, $4, $5)", [randomUUID(), A.tenantId, A.spaceId, h4.e.name, A.admin]));
    expect(await refusal(h4)).toBe('data-plugin-unavailable');
    const h5 = await healthy(A);
    await owner.withOwner(async (tx) => {
      await tx.query('delete from data_plugin_bindings where install_id = $1', [h5.installId]);
      await tx.query('delete from plugin_installs where id = $1', [h5.installId]);
    });
    expect(await refusal(h5)).toBe('data-plugin-unavailable');
  });

  it('REQ-DP-009 版本排空期满或旧沙箱已停止即 data-version-retired', async () => {
    const h = await healthy(A);
    await owner.withOwner((tx) => tx.query("update data_plugin_runtime set state = 'draining', retire_after = now() - interval '1 second' where sandbox_key = $1", [h.key]));
    expect((await authMount(h.s.credential, h.m)).rows[0]!.refusal).toBe('data-version-retired');
  });

  it('REQ-DP-009 返回本空间的角色上限与收窄', async () => {
    const h = await healthy(A);
    await asTenant(A, (tx) => tx.query("insert into data_plugin_space_roles (tenant_id, install_id, space_id, ceiling_roles, roles, updated_by) values ($1, $2, $3, '{member}', null, $4)", [A.tenantId, h.installId, A.spaceId, A.admin]));
    const r = (await authMount(h.s.credential, h.m)).rows[0]!;
    expect([r.ceiling_roles, r.roles]).toEqual([['member'], null]);
  });

  it('REQ-DP-009 data_tool_catalog 只由挂载推出租户与杂凑，只返回签名一致的已确认工具', async () => {
    const h = await healthy(A);
    await tool(A, h.installId, h.e.sha, h.e.versionId, 'count_by_ward');
    await tool(A, h.installId, h.e.sha, h.e.versionId, 'stale_tool', { confirmedSig: hash32('old') });
    await tool(A, h.installId, h.e.sha, h.e.versionId, 'pending_tool', { confirmed: false });
    const cat = await dataPlane.withPlatform((tx) => tx.query<{ tool: string }>('select * from data_tool_catalog($1, $2)', [h.s.credential, h.m]));
    expect(cat.rows.map((r) => r.tool)).toEqual(['count_by_ward']);
    const other = await personalSession(A);
    expect((await dataPlane.withPlatform((tx) => tx.query('select * from data_tool_catalog($1, $2)', [other.credential, h.m]))).rows).toHaveLength(0);
  });

  it('REQ-DP-009 guling_dataplane 不能读绑定、凭据引用、数据源与工具表', async () => {
    for (const t of ['data_plugin_bindings', 'data_credential_refs', 'data_sources', 'data_tools', 'data_plugin_runtime', 'session_data_mounts', 'platform_data_allowlist']) {
      await expect(dataPlane.withPlatform((tx) => tx.query(`select 1 from ${t} limit 1`))).rejects.toThrow(/permission denied/);
    }
  });
});

const audit = (seed: Seed, type: string, payload: Record<string, unknown>) =>
  asTenant(seed, (tx) => tx.query("insert into audit_events (tenant_id, seq, created_at, type, actor, target, payload, alg, prev_hash, hash) values ($1, 0, now(), $2, 'system', 'data', $3, 'sha256', repeat('0', 64), repeat('0', 64))", [seed.tenantId, type, JSON.stringify({ after: payload })]));

describe('AC14 / AC15 证据与对账', () => {

  it('REQ-CH-008 数据证据接口只对会话本人可用且只返回白名单字段', async () => {
    const h = await healthy(A);
    await audit(A, 'data.called', { callId: 'c1', sessionId: h.s.sessionId, installId: h.installId, server: 'synth', tool: 'count_by_ward', decision: 'allow', reason: 'allow', level: 'L1', redacted: 0, handles: 0, undeclared: { phone: 2 }, resultBytes: 10, durationMs: 3, kernelVersion: '0.2.2-rc.1', secretish: 'x' });
    const own = await asTenant(A, (tx) => tx.query<Record<string, unknown>>("select * from data_called_for_session($1, $2, now() - interval '1 hour', now() + interval '1 minute')", [h.s.sessionId, h.s.memberId]));
    expect(own.rows).toHaveLength(1);
    expect(own.rows[0]).toMatchObject({ call_id: 'c1', server: 'synth', tool: 'count_by_ward', undeclared: 2 });
    expect(Object.keys(own.rows[0]!)).not.toContain('secretish');
    const other = await member(A);
    expect((await asTenant(A, (tx) => tx.query("select * from data_called_for_session($1, $2, now() - interval '1 hour', now() + interval '1 minute')", [h.s.sessionId, other]))).rows).toHaveLength(0);
  });

  it('NFR-SEC-009 data_calls_unmatched 只返回 5 分钟前有意图行而无结果行的调用 id 与时间', async () => {
    const callId = `c-${randomUUID()}`;
    await owner.withOwner((tx) => tx.query("insert into audit_events (tenant_id, seq, created_at, type, actor, target, payload, alg, prev_hash, hash) values ($1, 0, now(), 'data.calling', 'system', 'data', $2, 'sha256', repeat('0', 64), repeat('0', 64))", [B.tenantId, JSON.stringify({ after: { callId } })]));
    const recent = await app.withPlatform((tx) => tx.query<{ call_id: string }>("select * from data_calls_unmatched($1, now() - interval '1 hour')", [B.tenantId]));
    expect(recent.rows.map((r) => r.call_id)).not.toContain(callId);
    expect(Object.keys((await app.withPlatform((tx) => tx.query("select * from data_calls_unmatched($1, now() - interval '1 day')", [B.tenantId]))).fields.reduce((o, f) => ({ ...o, [f.name]: 1 }), {}))).toEqual(['call_id', 'at']);
  });
});

describe('替换的函数与授予', () => {
  it('NFR-SEC-009 auth_tool_context 与 auth_model_instance 另返回内核版本与组合杂凑', async () => {
    const s = await personalSession(A);
    const ctx = await dataPlane.withPlatform((tx) => tx.query<{ kernel_version: string; composition_hash: Buffer; turn_started_at: Date | null }>('select kernel_version, composition_hash, turn_started_at from auth_tool_context($1)', [s.credential]));
    expect(ctx.rows[0]!.kernel_version).toBe('0.2.2-rc.1');
    expect(Buffer.from(ctx.rows[0]!.composition_hash).equals(hash32(s.instanceId))).toBe(true);
    const gw = new Database(localDbConfig('guling_gateway'));
    try {
      const m = await gw.withPlatform((tx) => tx.query<{ kernel_version: string; member_id: string }>('select kernel_version, member_id from auth_model_instance($1, 30)', [s.instanceId]));
      expect(m.rows[0]).toMatchObject({ kernel_version: '0.2.2-rc.1', member_id: s.memberId });
    } finally {
      await gw.close();
    }
  });

  it('REQ-DP-009 新函数固定 search_path 且只授予所列角色', async () => {
    const fns: Record<string, string[]> = {
      platform_data_allowlist_put: ['guling_app'], platform_data_allowlist_delete: ['guling_app'], platform_data_allowlist_list: ['guling_app'], data_allowlist_for: ['guling_app'],
      data_runner_pin: ['guling_app'], auth_data_mount: ['guling_dataplane'], data_tool_catalog: ['guling_dataplane'], data_called_for_session: ['guling_app'],
      data_calls_unmatched: ['guling_app'], data_sandboxes_with_archive: ['guling_app'], data_report_credential_leak: ['guling_dataplane'],
    };
    const roles = ['guling_app', 'guling_dataplane', 'guling_gateway', 'guling_archiver'];
    for (const [fn, granted] of Object.entries(fns)) {
      const r = await owner.withOwner((tx) => tx.query<{ cfg: string[] | null; role: string; ok: boolean }>(
        'select p.proconfig as cfg, r.rolname as role, has_function_privilege(r.rolname, p.oid, \'execute\') as ok from pg_proc p, pg_roles r where p.proname = $1 and r.rolname = any($2)', [fn, roles]));
      expect(r.rows.length, fn).toBe(roles.length);
      expect(r.rows[0]!.cfg, fn).toEqual(['search_path=pg_catalog, public, pg_temp']);
      expect(r.rows.filter((x) => x.ok).map((x) => x.role).toSorted(), fn).toEqual(granted);
    }
  });
});

describe('AC15 数据插件句柄的显示复判（规格 023，迁移 0038 reveal_data_tool）', () => {
  it('REQ-DP-004 dp 命名空间的显示复判', async () => {
    const h = await healthy(A);
    const declared = { name: 'list_ward_patients', kind: 'read', level: 'L2', purposes: ['clinical'], identifiers: { 'rows[].patient_id': 'patient' }, scopeSupport: 'none', resultFormat: 'structured' };
    const confirmed = { level: 'L2', purposes: ['clinical'], scopeSupport: 'none', identifiers: { 'rows[].patient_id': 'patient' } };
    const sig = hash32('list_ward_patients-sig');
    await asTenant(A, (tx) =>
      tx.query(
        `insert into data_tools (id, tenant_id, install_id, archive_sha256, version_source, version_id, server, tool, declared, observed, observed_signature, observed_at, state, confirmed, confirmed_signature, confirmed_by, confirmed_at)
         values ($1, $2, $3, $4, 'tenant', $5, 'synth', 'list_ward_patients', $6, $7, $8, now(), 'confirmed', $9, $8, $10, now())`,
        [randomUUID(), A.tenantId, h.installId, h.e.sha, h.e.versionId, JSON.stringify(declared), JSON.stringify({ name: 'list_ward_patients', description: '合成', inputSchema: {} }), sig, JSON.stringify(confirmed), A.admin],
      ),
    );
    const src = new PgRevealDataToolSource(dataPlane);
    const now = await src.now(A.tenantId, h.s.sessionId, h.m, 'list_ward_patients');
    expect(now).toMatchObject({ refusal: null, descriptor: { connector: dataPlugins.dataHandleNamespace(h.installId), name: dataPlugins.dataToolInternalName(h.m, 'list_ward_patients'), identifiers: { 'rows[].patient_id': 'patient' } } });
    // Another tenant's context sees nothing; an unknown tool or mount is undefined.
    expect(await src.now(B.tenantId, h.s.sessionId, h.m, 'list_ward_patients')).toBeUndefined();
    expect(await src.now(A.tenantId, h.s.sessionId, h.m, 'nope')).toBeUndefined();
    // Source disabled → the definer function's refusal (not permitted at reveal).
    await asTenant(A, (tx) => tx.query("update data_sources set state = 'disabled', disabled_reason = 'outside-allowlist' where id = $1", [h.src]));
    expect((await src.now(A.tenantId, h.s.sessionId, h.m, 'list_ward_patients'))?.refusal).toBe('data-plugin-unavailable');
    await asTenant(A, (tx) => tx.query("update data_sources set state = 'active', disabled_reason = null where id = $1", [h.src]));
    // Signature changed (observation no longer the confirmed one) → no tool.
    await owner.withOwner((tx) => tx.query("update data_tools set observed_signature = $2 where install_id = $1 and tool = 'list_ward_patients'", [h.installId, hash32('changed')]));
    expect(await src.now(A.tenantId, h.s.sessionId, h.m, 'list_ward_patients')).toBeUndefined();
  });
});

const putRule = (seed: S, installId: string, toolName: string, roles: string[]) =>
  asTenant(seed, (tx) => tx.query('insert into data_tool_role_rules (tenant_id, install_id, server, tool, roles, updated_by) values ($1, $2, $3, $4, $5, $6)', [seed.tenantId, installId, 'synth', toolName, roles, seed.admin]));

describe('规格 056 P1 数据插件逐工具角色白名单（迁移 0056）', () => {

  it('REQ-DP-003 data_tool_catalog 逐工具返回规则（无规则为 null），只取本挂载的安装', async () => {
    const h = await healthy(A);
    await tool(A, h.installId, h.e.sha, h.e.versionId, 'count_by_ward');
    await tool(A, h.installId, h.e.sha, h.e.versionId, 'list_ward_patients');
    await putRule(A, h.installId, 'count_by_ward', ['nurse']);
    const cat = await dataPlane.withPlatform((tx) => tx.query<{ tool: string; tool_roles: string[] | null }>('select tool, tool_roles from data_tool_catalog($1, $2)', [h.s.credential, h.m]));
    expect(cat.rows).toEqual([{ tool: 'count_by_ward', tool_roles: ['nurse'] }, { tool: 'list_ward_patients', tool_roles: null }]);
    // Another install's rule for the same tool name never leaks into this mount.
    const other = await healthy(A);
    await tool(A, other.installId, other.e.sha, other.e.versionId, 'list_ward_patients');
    await putRule(A, other.installId, 'list_ward_patients', []);
    const again = await dataPlane.withPlatform((tx) => tx.query<{ tool: string; tool_roles: string[] | null }>('select tool, tool_roles from data_tool_catalog($1, $2)', [h.s.credential, h.m]));
    expect(again.rows.find((r) => r.tool === 'list_ward_patients')!.tool_roles).toBeNull();
  });

  it('REQ-DP-003 规则变化（新增、修改、删除）使目录代号递增（数据面缓存随之失效）', async () => {
    const h = await healthy(A);
    await tool(A, h.installId, h.e.sha, h.e.versionId, 'count_by_ward');
    const gen = async () => Number((await authMount(h.s.credential, h.m)).rows[0]!.generation);
    const g0 = await gen();
    await putRule(A, h.installId, 'count_by_ward', ['doctor']);
    const g1 = await gen();
    await asTenant(A, (tx) => tx.query("update data_tool_role_rules set roles = '{nurse}' where install_id = $1", [h.installId]));
    const g2 = await gen();
    await asTenant(A, (tx) => tx.query('delete from data_tool_role_rules where install_id = $1', [h.installId]));
    const g3 = await gen();
    expect([g1 > g0, g2 > g1, g3 > g2]).toEqual([true, true, true]);
  });

  it('REQ-DP-003 reveal_data_tool 返回同一规则（显示复判与调用一致）', async () => {
    const h = await healthy(A);
    await tool(A, h.installId, h.e.sha, h.e.versionId, 'count_by_ward');
    await putRule(A, h.installId, 'count_by_ward', ['nurse']);
    const r = await dataPlane.withTenant(A.tenantId, (tx) => tx.query<{ tool_roles: string[] | null }>('select tool_roles from reveal_data_tool($1, $2, $3)', [h.s.sessionId, h.m, 'count_by_ward']));
    expect(r.rows[0]!.tool_roles).toEqual(['nurse']);
  });

  it('REQ-TEN-002 规则表强制 RLS：他租户读不到、写不进；角色数组的约束；数据面不能直接读表', async () => {
    const h = await healthy(A);
    await putRule(A, h.installId, 'count_by_ward', ['doctor']);
    expect((await app.withTenant(B.tenantId, (tx) => tx.query('select 1 from data_tool_role_rules where install_id = $1', [h.installId]))).rows).toHaveLength(0);
    await expect(app.withTenant(B.tenantId, (tx) => tx.query('insert into data_tool_role_rules (tenant_id, install_id, server, tool, roles, updated_by) values ($1, $2, $3, $4, $5, $6)', [A.tenantId, h.installId, 'synth', 'x', ['doctor'], A.admin]))).rejects.toThrow(/row-level security|violates/);
    await expect(putRule(A, h.installId, 'bad_tool', Array.from({ length: 17 }, (_, i) => `r${i}`))).rejects.toThrow(/check constraint/);
    await expect(asTenant(A, (tx) => tx.query('insert into data_tool_role_rules (tenant_id, install_id, server, tool, roles, updated_by) values ($1, $2, $3, $4, $5, $6)', [A.tenantId, h.installId, 'synth', 'nulls', [null], A.admin]))).rejects.toThrow(/check constraint/);
    await expect(dataPlane.withTenant(A.tenantId, (tx) => tx.query('select 1 from data_tool_role_rules limit 1'))).rejects.toThrow(/permission denied/);
  });
});
