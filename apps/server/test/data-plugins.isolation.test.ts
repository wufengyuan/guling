// Spec 044 AC2 / AC10 / AC14 (server, stand-in runner, fake kernel in personal mode): install rules for data plugins,
// role ceilings and narrowings, session data mounts (only from the current composition, recorded and reused on resume,
// not mounted on a name conflict or an unrecorded kernel version), me/plugins dataServers, and the audit rules of the
// management actions (granting actions undone on audit failure, protective ones in effect). Synthetic only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPlugins } from '@guling/core';
import { dataStack, type DataStack } from './data-stack.ts';

let s: DataStack;
beforeAll(async () => {
  s = await dataStack('dplg');
}, 180_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');
const audits = async (type: string) => (await s.owner.withOwner((tx) => tx.query<{ payload: string }>('select payload from audit_events where tenant_id = $1 and type = $2 order by seq', [s.tenantId, type]))).rows.map((r) => JSON.parse(r.payload).after as Record<string, unknown>);
const mounts = async (sessionId: string) => (await s.owner.withOwner((tx) => tx.query<{ mount_id: string; server: string; install_id: string; kernel_version: string }>('select mount_id, server, install_id, kernel_version from session_data_mounts where session_id = $1 order by server', [sessionId]))).rows;

describe('AC2 安装、范围与角色', () => {
  it('REQ-DP-009 只有租户管理员能以租户或空间范围安装数据插件', async () => {
    const p = await s.publishData({ serverName: `a${uniq()}`.slice(0, 8) });
    const body = (scope: string, extra: Record<string, unknown> = {}) => ({ scope, source: 'tenant', entryId: p.entryId, versionId: p.versionId, ...extra });
    const member = await s.req('POST', '/api/market/installs', s.cookies.a!, body('member', { spaceId: s.spaceId }));
    expect([member.statusCode, member.json().code]).toEqual([403, 'data-plugin-install-forbidden']);
    const owner = await s.req('POST', '/api/market/installs', s.cookies.owner!, body('space', { spaceId: s.spaceId }));
    expect([owner.statusCode, owner.json().code]).toEqual([403, 'data-plugin-install-forbidden']);
    const memberScope = await s.req('POST', '/api/market/installs', s.cookies.ta1!, body('member', { spaceId: s.spaceId }));
    expect([memberScope.statusCode, memberScope.json().code]).toEqual([400, 'data-plugin-scope']);
    // Another tenant's admin does not see the version at all.
    expect((await s.req('POST', '/api/market/installs', s.cookies.ua1!, body('tenant'))).statusCode).toBeGreaterThanOrEqual(400);
    expect((await s.req('POST', '/api/market/installs', s.cookies.ta1!, body('space', { spaceId: s.spaceId }))).statusCode).toBe(201);
  });

  it('REQ-DP-009 空间停用与按角色收窄只能收窄，空间负责人不能越过租户管理员的上限', async () => {
    const p = await s.publishData({ serverName: `r${uniq()}`.slice(0, 8) });
    const installId = await s.installData(p);
    const put = (who: string, b: Record<string, unknown>) => s.req('PUT', `/api/admin/spaces/${s.spaceId}/data-plugins/${installId}/roles`, s.cookies[who]!, b);
    expect((await put('a', { roles: ['doctor'] })).statusCode).toBe(403);
    expect((await put('owner', { ceilingRoles: ['doctor'] })).statusCode).toBe(403);
    expect((await put('ta1', { ceilingRoles: ['doctor', 'member'] })).json()).toMatchObject({ ceilingRoles: ['doctor', 'member'], roles: null, effectiveRoles: ['doctor', 'member'] });
    const over = await put('owner', { roles: ['nurse'] });
    expect([over.statusCode, over.json().code]).toEqual([400, 'roles-invalid']);
    expect((await put('owner', { roles: ['doctor'] })).json()).toMatchObject({ ceilingRoles: ['doctor', 'member'], roles: ['doctor'], effectiveRoles: ['doctor'] });
  });

  it('REQ-DP-009 调低角色上限时与已存收窄求交并审计，省略的字段保持不变', async () => {
    const p = await s.publishData({ serverName: `c${uniq()}`.slice(0, 8) });
    const installId = await s.installData(p);
    const put = (who: string, b: Record<string, unknown>) => s.req('PUT', `/api/admin/spaces/${s.spaceId}/data-plugins/${installId}/roles`, s.cookies[who]!, b);
    await put('ta1', { ceilingRoles: ['doctor', 'member'] });
    await put('owner', { roles: ['doctor', 'member'] });
    const low = await put('ta1', { ceilingRoles: ['member'] });
    expect(low.json()).toMatchObject({ ceilingRoles: ['member'], roles: ['member'], effectiveRoles: ['member'] });
    expect((await audits('data-plugin.space-roles')).find((a) => a.installId === installId && a.narrowedBy === 'ceiling')).toBeDefined();
    // Empty array: every role refused; null: not limited.
    expect((await put('ta1', { ceilingRoles: [] })).json()).toMatchObject({ ceilingRoles: [], effectiveRoles: [] });
    expect((await put('ta1', { ceilingRoles: null, roles: null })).json()).toMatchObject({ ceilingRoles: null, roles: null, effectiveRoles: null });
    // Unknown role names are refused.
    expect((await put('ta1', { ceilingRoles: ['no_such_role'] })).json().code).toBe('roles-invalid');
  });
});

describe('AC10 个人实例中的挂载', () => {
  it('REQ-DP-009 会话挂载只来自实例当前组合中的数据插件，恢复时沿用记录的挂载', async () => {
    const server = `m${uniq()}`.slice(0, 8);
    const p = await s.publishData({ serverName: server });
    const installId = await s.installData(p);
    await s.ready(installId, { server });
    const r = await s.req('POST', '/api/sessions', s.cookies.a!, { spaceId: s.spaceId, purpose: 'clinical' });
    expect(r.statusCode, r.body).toBe(201);
    const rows = await mounts(r.json().id);
    const mine = rows.find((m) => m.server === server);
    expect(mine).toMatchObject({ install_id: installId, kernel_version: '1.0.0', mount_id: dataPlugins.mountIdOf(installId, server) });
    // me/plugins shows the server and its mount state.
    const me = (await s.req('GET', `/api/me/plugins?spaceId=${s.spaceId}`, s.cookies.a!)).json() as { plugins: { installId: string; dataServers?: { serverName: string; mount: string }[] }[] };
    expect(me.plugins.find((x) => x.installId === installId)?.dataServers).toEqual([{ serverName: server, mount: expect.stringMatching(/^(mounted|restart-required)$/) }]);
    // Mount rows are immutable.
    await expect(s.owner.withOwner((tx) => tx.query("update session_data_mounts set server = 'x' where session_id = $1", [r.json().id]))).rejects.toThrow();
  });

  it('REQ-DP-009 内核版本没有 MCP 定义记录时不挂载', async () => {
    const server = `k${uniq()}`.slice(0, 8);
    const p = await s.publishData({ serverName: server });
    // A kernel version whose dialect has no mcpServersOf records no definitions: simulated on the owner connection (the
    // immutability triggers skipped for this synthetic setup only) by moving the record to another kernel version.
    await s.owner.withOwner(async (tx) => {
      await tx.query("set local session_replication_role = replica");
      await tx.query("update market_versions set mcp_servers = jsonb_build_object('9.9.9', mcp_servers->'1.0.0'), data_admitted_kernels = '{9.9.9}' where id = $1", [p.versionId]);
    });
    const installId = await s.installData(p);
    const r = await s.req('POST', '/api/sessions', s.cookies.b!, { spaceId: s.spaceId, purpose: 'clinical' });
    expect(r.statusCode, r.body).toBe(201);
    expect((await mounts(r.json().id)).find((m) => m.server === server)).toBeUndefined();
    const me = (await s.req('GET', `/api/me/plugins?spaceId=${s.spaceId}`, s.cookies.b!)).json() as { plugins: { installId: string; dataServers?: { mount: string }[] }[] };
    expect(me.plugins.find((x) => x.installId === installId)?.dataServers?.[0]?.mount).toBe('kernel-unsupported');
  });
});

describe('AC14 管理动作的审计', () => {
  it('REQ-AUD-001 数据插件的管理动作审计失败时授予性动作不生效、保护性动作照常执行', async () => {
    s.failAudit.add('data-allowlist.changed');
    const g = await s.req('POST', '/api/platform/data-allowlists', s.cookies.p1!, { tenantId: s.tenantId, cidr: '10.91.0.0/24', ports: [5432] });
    expect(g.statusCode).toBe(503);
    expect((await s.req('GET', `/api/platform/data-allowlists?tenantId=${s.tenantId}`, s.cookies.p1!)).json().some((e: { cidr: string }) => e.cidr === '10.91.0.0/24')).toBe(false);
    s.failAudit.delete('data-allowlist.changed');
    const e = await s.req('POST', '/api/platform/data-allowlists', s.cookies.p1!, { tenantId: s.tenantId, cidr: '10.91.0.0/24', ports: [5432] });
    expect(e.statusCode).toBe(201);
    // Protective: deletion takes effect even when its audit fails.
    s.failAudit.add('data-allowlist.changed');
    expect((await s.req('DELETE', `/api/platform/data-allowlists/${e.json().entryId}`, s.cookies.p1!)).statusCode).toBe(204);
    s.failAudit.delete('data-allowlist.changed');
    expect((await s.req('GET', `/api/platform/data-allowlists?tenantId=${s.tenantId}`, s.cookies.p1!)).json().some((x: { entryId: string }) => x.entryId === e.json().entryId)).toBe(false);
    // Granting: a confirmation whose audit fails is not stored.
    const server = `g${uniq()}`.slice(0, 8);
    const p = await s.publishData({ serverName: server });
    const installId = await s.installData(p);
    await s.ready(installId, { server, confirm: false });
    const t = ((await s.req('GET', `/api/admin/data-plugins/${installId}`, s.cookies.ta1!)).json() as { toolList: { tool: string; observedSignatureSha256: string }[] }).toolList.find((x) => x.tool === 'count_by_ward')!;
    s.failAudit.add('data-tool.confirmed');
    const c = await s.req('PUT', `/api/admin/data-plugins/${installId}/tools/${server}/count_by_ward`, s.cookies.ta1!, { signatureSha256: t.observedSignatureSha256, level: 'L1', purposes: ['clinical'], scopeSupport: 'none' });
    expect(c.statusCode).toBe(503);
    s.failAudit.delete('data-tool.confirmed');
    expect(((await s.req('GET', `/api/admin/data-plugins/${installId}`, s.cookies.ta1!)).json() as { toolList: { tool: string; state: string }[] }).toolList.find((x) => x.tool === 'count_by_ward')?.state).toBe('pending');
  });

  it('REQ-DP-009 确认只能收紧声明、签名须一致、写工具与 L3 规则（server）', async () => {
    const server = `t${uniq()}`.slice(0, 8);
    const p = await s.publishData({ serverName: server });
    const installId = await s.installData(p);
    await s.ready(installId, { server, confirm: false });
    const d = (await s.req('GET', `/api/admin/data-plugins/${installId}`, s.cookies.ta1!)).json() as { toolList: { tool: string; observedSignatureSha256: string }[] };
    const sig = (n: string) => d.toolList.find((x) => x.tool === n)!.observedSignatureSha256;
    const confirm = (tool: string, b: Record<string, unknown>) => s.req('PUT', `/api/admin/data-plugins/${installId}/tools/${server}/${tool}`, s.cookies.ta1!, { signatureSha256: sig(tool), scopeSupport: 'none', ...b });
    const loose = await confirm('list_ward_patients', { level: 'L1', purposes: ['clinical'] });
    expect([loose.statusCode, loose.json().code, loose.json().details]).toEqual([400, 'confirmation-loosens', ['level']]);
    expect((await confirm('list_ward_patients', { level: 'L2', purposes: ['clinical', 'research'], identifiers: { 'rows[].patient_id': 'patient' } })).json().details).toEqual(['purposes']);
    expect((await confirm('list_ward_patients', { level: 'L2', purposes: ['clinical'] })).json().details).toEqual(['identifiers']);
    expect((await s.req('PUT', `/api/admin/data-plugins/${installId}/tools/${server}/count_by_ward`, s.cookies.ta1!, { signatureSha256: 'f'.repeat(64), level: 'L1', purposes: ['clinical'], scopeSupport: 'none' })).json().code).toBe('signature-changed');
    expect((await confirm('write_note', { level: 'L2', purposes: ['clinical'] })).json().code).toBe('write-unsupported');
    expect((await confirm('count_by_ward', { level: 'L2', purposes: ['clinical'] })).statusCode).toBe(200);
    expect((await s.req('PUT', `/api/admin/data-plugins/${installId}/tools/${server}/count_by_ward`, s.cookies.a!, { signatureSha256: sig('count_by_ward'), level: 'L1', purposes: ['clinical'], scopeSupport: 'none' })).statusCode).toBe(403);
  });
});
