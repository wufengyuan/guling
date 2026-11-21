// Spec 045 T005 (AC2, AC12, design 2.7): the permission page's expectation table against the server, cell by cell, with
// exact status codes; and the platform area is unreachable for non platform admins. Synthetic data only.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MATRIX_ROLES, PERMISSION_MATRIX, type MatrixRole } from '@guling/contracts';
import { marketStack, type MarketStack } from './market-stack.ts';
import { seedGrant, tenantCodeOf } from './grant-fixture.ts';

let s: MarketStack;
let otherSpace: string;
const cookie: Partial<Record<MatrixRole, string>> = {};
beforeAll(async () => {
  s = await marketStack('pmx');
  otherSpace = (await s.req('POST', '/api/admin/spaces', s.cookies.p1!, { name: `其他空间（合成）-${randomUUID().slice(0, 6)}` })).json().id as string;
  const login = `pmx-aud-${randomUUID().slice(0, 6)}`;
  expect((await s.req('POST', '/api/admin/members', s.cookies.p1!, { login, displayName: '审计员（合成）', password: 'market-password-1', tenantRoles: ['auditor'] })).statusCode).toBe(201);
  const code = (await s.owner.withOwner((tx) => tx.query<{ code: string }>('select code from tenants where id = $1', [s.tenantId]))).rows[0]!.code;
  const r = await s.app.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantCode: code, login, password: 'market-password-1' } });
  // platform_admin: a platform admin without tenant roles (u0 of tenant U); the others are tenant T's members.
  Object.assign(cookie, { platform_admin: s.cookies.u0!, tenant_admin: s.cookies.ta1!, space_owner: s.cookies.owner!, member: s.cookies.a!, auditor: `guling_session=${r.cookies.find((c) => c.name === 'guling_session')!.value}` });
  // Spec 048 (`grants` row): one synthetic grant request in tenant T and one in tenant U, so "empty" means not visible.
  await seedGrant(s, { adminCookie: s.cookies.p1!, tenantCode: code, spaceId: s.spaceId });
  const uSpace = (await s.req('POST', '/api/admin/spaces', s.cookies.ua1!, { name: `U 空间（合成）-${randomUUID().slice(0, 6)}` })).json().id as string;
  const uOwner = (await s.req('POST', '/api/admin/members', s.cookies.ua1!, { login: `pmx-uo-${randomUUID().slice(0, 6)}`, displayName: '空间负责人（合成）', password: 'market-password-1' })).json().id as string;
  await s.req('PUT', `/api/admin/spaces/${uSpace}/members/${uOwner}`, s.cookies.ua1!, { roles: ['space_owner', 'member'] });
  await seedGrant(s, { adminCookie: s.cookies.ua1!, tenantCode: await tenantCodeOf(s, s.tenantU), spaceId: uSpace });
}, 180_000);
afterAll(async () => s?.close());

const url = (path: string, space: string, tenantId: string) => path.replace('{spaceId}', space).replace('{tenantId}', tenantId);

describe('AC2 权限说明表', () => {
  it('REQ-CH-009 权限说明表与服务端授权期望表一致', async () => {
    const mismatches: string[] = [];
    for (const row of PERMISSION_MATRIX) {
      for (const role of MATRIX_ROLES) {
        const cell = row.cells[role];
        const tenantId = role === 'platform_admin' ? s.tenantU : s.tenantId;
        const checks: [string, number][] = 'own' in cell
          ? [[url(row.operation.path, s.spaceId, tenantId), cell.own.allow], [url(row.operation.path, otherSpace, tenantId), cell.own.deny]]
          : [[url(row.operation.path, s.spaceId, s.tenantId), 'allow' in cell ? cell.allow : 'empty' in cell ? cell.empty : cell.deny]];
        for (const [u, want] of checks) {
          const r = await s.req(row.operation.method, u, cookie[role]!);
          if (r.statusCode !== want) mismatches.push(`${row.id} ${role} ${u}: ${r.statusCode} ≠ ${want}`);
          // Spec 048: `{ empty: 200 }` — the request succeeds with nothing visible.
          else if ('empty' in cell && r.body !== '[]') mismatches.push(`${row.id} ${role} ${u}: not empty`);
          else if ('allow' in cell && row.id === 'grants' && r.body === '[]') mismatches.push(`${row.id} ${role} ${u}: empty`);
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('REQ-CH-009 平台区页面对非平台管理员不可达', async () => {
    const platform = ['/api/platform/market/versions', '/api/platform/market/package-requests', '/api/platform/market/package-decisions', '/api/platform/market/revocation-requests', '/api/platform/market/tenant-reviews', `/api/platform/data-allowlists?tenantId=${s.tenantId}`, '/api/platform/data-runners', '/api/admin/tenants'];
    for (const who of ['ta1', 'owner', 'a'] as const) {
      for (const u of platform) expect((await s.req('GET', u, s.cookies[who]!)).statusCode, `${who} ${u}`).toBe(403);
    }
    for (const u of platform) expect((await s.req('GET', u, s.cookies.u0!)).statusCode, `u0 ${u}`).toBe(200);
  });
});
