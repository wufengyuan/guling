// Spec 056 P1 (migration 0056): a data tool's role whitelist through the real stack — only tenant admins write it
// (space owners and members 403, another tenant's admin 404), roles must exist in the tenant, the tool must be declared,
// the plugin permission matrix shows the rule and the per-space effective roles (space ceiling ∩ rule), null removes it.
// The data plane's enforcement over data_tool_catalog is covered in packages/db (function) and apps/data-plane (PEP).
// Synthetic data only.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataStack, type DataStack } from './data-stack.ts';

let s: DataStack;
let install: string;
beforeAll(async () => {
  s = await dataStack('dtr');
  const p = await s.publishData({ serverName: 'synth' });
  install = await s.installData(p);
  await s.ready(install);
}, 300_000);
afterAll(async () => s?.close());

const url = (tool = 'count_by_ward', server = 'synth', id = install) => `/api/admin/data-plugins/${id}/tools/${server}/${tool}/roles`;
type Tool = { server: string; tool: string; toolRoles: string[] | null; effectiveRoles: string[] | null };
const tools = async (): Promise<Tool[]> => {
  const r = await s.req('GET', `/api/admin/plugin-permissions?spaceId=${s.spaceId}`, s.cookies.ta1!);
  expect(r.statusCode, r.body).toBe(200);
  return (r.json() as { rows: { kind: string; id: string; tools: Tool[] }[] }).rows.find((x) => x.kind === 'data' && x.id === install)!.tools;
};

describe('规格 056 P1 数据插件逐工具角色白名单', () => {
  it('REQ-DP-003 只有租户管理员能写；他租户管理员 404；角色须存在、工具须已声明', async () => {
    expect((await s.req('PUT', url(), s.cookies.owner!, { roles: ['doctor'] })).statusCode).toBe(403);
    expect((await s.req('PUT', url(), s.cookies.ua1!, { roles: ['doctor'] })).statusCode).toBe(404);
    expect((await s.req('PUT', url('no_such_tool'), s.cookies.ta1!, { roles: ['doctor'] })).statusCode).toBe(404);
    expect((await s.req('PUT', url('count_by_ward', 'synth', randomUUID()), s.cookies.ta1!, { roles: ['doctor'] })).statusCode).toBe(404);
    const bad = await s.req('PUT', url(), s.cookies.ta1!, { roles: ['no_such_role_x'] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code).toBe('roles-invalid');
  });

  it('REQ-DP-003 保存后矩阵显示规则与本空间生效角色（与空间上限求交）；null 删除规则', async () => {
    expect((await tools()).find((t) => t.tool === 'count_by_ward')!.toolRoles).toBeNull();
    const r = await s.req('PUT', url(), s.cookies.ta1!, { roles: ['member'] });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ installId: install, server: 'synth', tool: 'count_by_ward', roles: ['member'] });
    const t = (await tools()).find((x) => x.tool === 'count_by_ward')!;
    expect(t.toolRoles).toEqual(['member']);
    expect(t.effectiveRoles).toEqual(['member']);
    // A space ceiling without `member` leaves no role for the tool (the rule never widens). RLS of the rule rows: packages/db.
    expect((await s.req('PUT', `/api/admin/spaces/${s.spaceId}/data-plugins/${install}/roles`, s.cookies.ta1!, { ceilingRoles: ['doctor'] })).statusCode).toBe(200);
    expect((await tools()).find((x) => x.tool === 'count_by_ward')!.effectiveRoles).toEqual([]);
    expect((await s.req('PUT', url(), s.cookies.ta1!, { roles: null })).statusCode).toBe(200);
    expect((await tools()).find((x) => x.tool === 'count_by_ward')).toMatchObject({ toolRoles: null, effectiveRoles: ['doctor'] });
  });
});
