// Spec 044 AC19 (server): every operation of data-gateway.yaml is served (handlers match the document), unauthenticated
// requests are 401, members 403, another tenant's objects 404; plus spec 044 AC1 / REQ-PLG-002: a platform import creates
// a data entry that a tenant opens and installs. Synthetic only.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadOpenApi } from '@guling/contracts/openapi';
import { operations } from '../src/openapi-routes.ts';
import { dataArchive, dataStack, type DataStack } from './data-stack.ts';
import { sha256 } from './market-stack.ts';

let s: DataStack;
beforeAll(async () => {
  s = await dataStack('dapi');
}, 180_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');

describe('AC19 管理接口', () => {
  it('REQ-DP-009 数据插件管理接口按 OpenAPI 实现且越权被拒', async () => {
    const p = await s.publishData({ serverName: `x${uniq()}`.slice(0, 8) });
    const installId = await s.installData(p);
    const ops = operations(loadOpenApi('data-gateway'));
    expect(ops.map((o) => o.operation.operationId).toSorted()).toEqual(['confirmDataTool', 'createDataAllowlistEntry', 'deleteDataAllowlistEntry', 'deleteDataSource', 'getDataPlugin', 'getSessionDataEvidence', 'listDataAllowlist', 'listDataPlugins', 'listDataRunners', 'listDataSources', 'putDataPluginBindings', 'putDataPluginSpaceRoles', 'refreshDataSource', 'registerDataSource', 'restartDataPlugin']);
    const id = randomUUID();
    const url = (path: string) => path.replace('{entryId}', id).replace('{sourceId}', id).replace('{installId}', installId).replace('{server}', 'synth').replace('{tool}', 'count_by_ward').replace('{spaceId}', s.spaceId).replace('{sessionId}', id);
    const bodyOf: Record<string, unknown> = {
      createDataAllowlistEntry: { tenantId: s.tenantId, cidr: '10.92.0.0/24', ports: [5432] },
      registerDataSource: { name: '合成', protocol: 'postgresql', hostname: 'db.synth-hosp.example', port: 5432 },
      putDataPluginBindings: { bindings: [] },
      confirmDataTool: { signatureSha256: 'f'.repeat(64), level: 'L1', purposes: ['clinical'], scopeSupport: 'none' },
      putDataPluginSpaceRoles: { roles: ['doctor'] },
    };
    for (const o of ops) {
      const path = url(o.path) + (o.operation.operationId === 'listDataAllowlist' ? `?tenantId=${s.tenantId}` : '');
      const body = bodyOf[o.operation.operationId];
      // Unauthenticated: 401.
      const anon = await s.app.inject({ method: o.method.toUpperCase() as 'GET', url: path, ...(body === undefined ? {} : { payload: body as object }) });
      expect(anon.statusCode, `${o.operation.operationId} anon`).toBe(401);
      // A member without any data plugin role: 403 (the evidence endpoint: 404, not their session).
      const m = await s.req(o.method.toUpperCase(), path, s.cookies.a!, body);
      expect(m.statusCode, `${o.operation.operationId} member`).toBe(o.operation.operationId === 'getSessionDataEvidence' ? 404 : 403);
    }
    // Another tenant's admin: the install is not theirs (404), the platform routes are not theirs (403).
    expect((await s.req('GET', `/api/admin/data-plugins/${installId}`, s.cookies.ua1!)).statusCode).toBe(404);
    expect((await s.req('PUT', `/api/admin/data-plugins/${installId}/bindings`, s.cookies.ua1!, { bindings: [] })).statusCode).toBe(404);
    expect((await s.req('GET', `/api/platform/data-runners`, s.cookies.ua1!)).statusCode).toBe(403);
    // The tenant admin's list and detail follow the document's shapes.
    const list = (await s.req('GET', '/api/admin/data-plugins', s.cookies.ta1!)).json() as Record<string, unknown>[];
    expect(list.find((x) => x.installId === installId)).toMatchObject({ entryId: p.entryId, versionId: p.versionId, archiveSha256: p.sha, scope: 'tenant', bindingsComplete: false, tools: { pending: 0, confirmed: 0, blocked: 0, writeUnsupported: 0 }, sandbox: 'none', calls24h: 0, denials24h: 0 });
    const d = (await s.req('GET', `/api/admin/data-plugins/${installId}`, s.cookies.ta1!)).json() as { declaration: { format: number }; toolList: unknown[]; bindings: unknown[] };
    expect([d.declaration.format, d.toolList.length, d.bindings]).toEqual([1, 4, []]);
  });

  it('REQ-PLG-002 平台导入可创建数据插件条目并在租户开放后安装', async () => {
    const name = `@dp/plat-${uniq()}`;
    const server = `p${uniq()}`.slice(0, 8);
    s.intake.mcpRows.set(name, [{ id: `${server}-mcp`, serverName: server, transport: 'stdio' }]);
    const a = dataArchive(name, '1.0.0', server);
    const entry = encodeURIComponent(JSON.stringify({ packageName: name, title: '合成平台数据插件', description: '合成', kind: 'data' }));
    const imp = await s.upload(`/api/platform/market/imports?expectSha256=${sha256(a.bytes)}&reviewerId=${s.members.p2}&entry=${entry}`, s.cookies.p1!, a.bytes);
    expect(imp.statusCode, imp.body).toBe(201);
    const v = imp.json() as { versionId: string; entryId: string; sha256: string };
    await s.intakeAll();
    const dec = await s.req('POST', `/api/platform/market/versions/${v.versionId}/decision`, s.cookies.p2!, { decision: 'approve', archiveSha256: v.sha256 });
    expect(dec.statusCode, dec.body).toBe(204);
    const body = { scope: 'tenant', source: 'platform', entryId: v.entryId, versionId: v.versionId };
    expect((await s.req('POST', '/api/market/installs', s.cookies.ta1!, body)).statusCode).toBe(409);
    expect((await s.req('POST', '/api/admin/market/platform-openings', s.cookies.ta1!, { entryId: v.entryId })).statusCode).toBe(201);
    const ins = await s.req('POST', '/api/market/installs', s.cookies.ta1!, body);
    expect(ins.statusCode, ins.body).toBe(201);
    // The data plugin view knows it as a data install of the tenant.
    expect(((await s.req('GET', '/api/admin/data-plugins', s.cookies.ta1!)).json() as { installId: string }[]).some((x) => x.installId === ins.json().installId)).toBe(true);
    // A member cannot install it.
    expect((await s.req('POST', '/api/market/installs', s.cookies.a!, { ...body, scope: 'member', spaceId: s.spaceId })).json().code).toBe('data-plugin-install-forbidden');
  });
});
