// Spec 044 AC3 / AC4 (server, stand-in runner): the platform allowlist, registration through the runner's DNS answer
// judged by the server (generic refusal, specific reason only in the audit), refresh (repin, disable), allowlist removal,
// bindings (active source, existing reference, least-privilege acknowledgement, never a credential value). Synthetic only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataStack, SYNTH_HOSTS, type DataStack } from './data-stack.ts';

let s: DataStack;
beforeAll(async () => {
  s = await dataStack('dsrc');
}, 180_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');
const audits = async (type: string) => (await s.owner.withOwner((tx) => tx.query<{ payload: string }>('select payload from audit_events where tenant_id = $1 and type = $2 order by seq', [s.tenantId, type]))).rows.map((r) => JSON.parse(r.payload).after as Record<string, unknown>);
const register = (hostname: string, port = 5432, who = 'ta1') => s.req('POST', '/api/admin/data-sources', s.cookies[who]!, { name: `源-${uniq()}`, protocol: 'postgresql', hostname, port });

describe('AC3 允许清单、登记与地址钉住', () => {
  it('REQ-DP-009 只有平台管理员能维护允许清单，只有租户管理员能登记数据源', async () => {
    expect((await s.req('POST', '/api/platform/data-allowlists', s.cookies.ta1!, { tenantId: s.tenantId, cidr: '10.88.0.0/24', ports: [5432] })).statusCode).toBe(403);
    expect((await s.req('GET', `/api/platform/data-allowlists?tenantId=${s.tenantId}`, s.cookies.a!)).statusCode).toBe(403);
    const ok = await s.req('POST', '/api/platform/data-allowlists', s.cookies.p1!, { tenantId: s.tenantId, cidr: '10.88.0.0/24', ports: [5432], note: '合成说明' });
    expect(ok.statusCode, ok.body).toBe(201);
    for (const bad of [{ cidr: '10.0.0.0/8' }, { cidr: '127.0.0.0/24' }, { cidr: '169.254.169.254/32' }, { cidr: '172.30.20.0/24' }, { cidr: '2001:db8::/48' }, { cidr: 'fd00::/32' }]) {
      const r = await s.req('POST', '/api/platform/data-allowlists', s.cookies.p1!, { tenantId: s.tenantId, ports: [5432], ...bad });
      expect([r.statusCode, r.json().code], bad.cidr).toEqual([400, 'allowlist-entry-invalid']);
    }
    // A note with sensitive data is refused (synthetic identity number).
    expect((await s.req('POST', '/api/platform/data-allowlists', s.cookies.p1!, { tenantId: s.tenantId, cidr: '10.89.0.0/24', ports: [5432], note: '110105199001011234' })).json().code).toBe('text-sensitive');
    s.runner.answers.set('db1.synth-hosp.example', { a: ['10.88.0.5'], aaaa: [] });
    expect((await register('db1.synth-hosp.example', 5432, 'a')).statusCode).toBe(403);
    expect((await register('db1.synth-hosp.example', 5432, 'owner')).statusCode).toBe(403);
    expect((await s.req('GET', '/api/admin/data-sources', s.cookies.a!)).statusCode).toBe(403);
    const reg = await register('db1.synth-hosp.example');
    expect(reg.statusCode, reg.body).toBe(201);
    expect(reg.json()).toMatchObject({ hostname: 'db1.synth-hosp.example', port: 5432, state: 'active', pinned: ['10.88.0.5'], allowlistEntryId: ok.json().entryId });
    expect((await register('db1.synth-hosp.example')).json().code).toBe('source-exists');
    expect((await audits('data-allowlist.changed')).some((a) => a.op === 'add' && a.cidr === '10.88.0.0/24')).toBe(true);
  });

  it('REQ-DP-009 登记被拒时租户管理员只看到通用原因，具体原因只在审计中', async () => {
    for (const h of ['10.88.0.9', 'localhost', 'single', '127.1', '0x7f.0.0.1', '2130706433']) {
      const r = await register(h);
      expect([r.statusCode, r.json().code], h).toEqual([400, 'hostname-invalid']);
    }
    s.runner.answers.set('loop.synth-hosp.example', { a: ['127.0.0.1'], aaaa: [] });
    s.runner.answers.set('out.synth-hosp.example', { a: ['10.99.0.1'], aaaa: [] });
    s.runner.answers.set('mix.synth-hosp.example', { a: ['10.88.0.6', '10.99.0.1'], aaaa: [] });
    s.runner.answers.set('self.synth-hosp.example', { a: ['172.30.141.20'], aaaa: [] });
    s.runner.answers.set('gone.synth-hosp.example', { a: [], aaaa: [] });
    const want: Record<string, string> = { 'loop.synth-hosp.example': 'always-denied', 'out.synth-hosp.example': 'outside-allowlist', 'mix.synth-hosp.example': 'mixed', 'self.synth-hosp.example': 'always-denied', 'gone.synth-hosp.example': 'resolve-failed' };
    for (const h of Object.keys(want)) {
      const r = await register(h);
      expect([r.statusCode, r.json().code, r.json().details], h).toEqual([422, 'source-not-allowed', undefined]);
      expect(r.body).not.toContain(want[h]!);
    }
    const rejected = await audits('data-source.rejected');
    for (const [h, reason] of Object.entries(want)) expect(rejected.find((a) => a.hostname === h)?.reason, h).toBe(reason);
    // The runner's own interface address is denied even inside an allowlist entry.
    await s.req('POST', '/api/platform/data-allowlists', s.cookies.p1!, { tenantId: s.tenantId, cidr: '172.30.141.0/24', ports: [5432] });
    expect((await register('self.synth-hosp.example')).json().code).toBe('source-not-allowed');
    // Runner unavailable: 503.
    s.runner.unavailable = true;
    s.runner.answers.set('db9.synth-hosp.example', { a: ['10.88.0.9'], aaaa: [] });
    expect((await register('db9.synth-hosp.example')).json().code).toBe('data-runner-unavailable');
    s.runner.unavailable = false;
  });

  it('REQ-DP-009 运行器不可用（监督判定不可用或租户不符）时登记不经运行器解析即 503（安全审查 L3）', async () => {
    s.runner.answers.set('db8.synth-hosp.example', { a: ['10.88.0.8'], aaaa: [] });
    s.runner.supervisorDown = true;
    const before = s.runner.calls.length;
    expect((await register('db8.synth-hosp.example')).json().code).toBe('data-runner-unavailable');
    expect(s.runner.calls.slice(before).some((c) => c.startsWith('resolve'))).toBe(false);
    s.runner.supervisorDown = false;
    // A runner reporting another tenant: never resolved, and the pin keeps the configured tenant.
    s.runner.reportedTenant = s.tenantU;
    const mid = s.runner.calls.length;
    expect((await register('db8.synth-hosp.example')).json().code).toBe('data-runner-unavailable');
    expect(s.runner.calls.slice(mid).some((c) => c.startsWith('resolve'))).toBe(false);
    s.runner.reportedTenant = undefined;
    const pin = (await s.owner.withOwner((tx) => tx.query<{ tenant_id: string }>('select tenant_id from data_runner_pins where runner_id = $1', [s.runner.id]))).rows;
    expect(pin.map((r) => r.tenant_id)).toEqual([s.tenantId]);
    expect((await register('db8.synth-hosp.example')).statusCode).toBe(201);
  });

  it('REQ-DP-009 刷新时地址变化但仍合格即重新钉住并下发运行器', async () => {
    s.runner.answers.set('db2.synth-hosp.example', { a: ['10.88.0.20'], aaaa: [] });
    const id = (await register('db2.synth-hosp.example')).json().sourceId as string;
    s.runner.answers.set('db2.synth-hosp.example', { a: ['10.88.0.21', '10.88.0.22'], aaaa: [] });
    const r = await s.req('POST', `/api/admin/data-sources/${id}/refresh`, s.cookies.ta1!);
    expect(r.json()).toMatchObject({ state: 'active', pinned: ['10.88.0.21', '10.88.0.22'] });
    expect((await audits('data-source.repinned')).some((a) => a.sourceId === id)).toBe(true);
    // Runner unavailable: pins kept, still active, 503.
    s.runner.unavailable = true;
    expect((await s.req('POST', `/api/admin/data-sources/${id}/refresh`, s.cookies.ta1!)).statusCode).toBe(503);
    s.runner.unavailable = false;
    expect((await s.req('GET', '/api/admin/data-sources', s.cookies.ta1!)).json().find((x: { sourceId: string }) => x.sourceId === id)).toMatchObject({ state: 'active', pinned: ['10.88.0.21', '10.88.0.22'] });
  });

  it('REQ-DP-009 解析变化超出允许清单即停用数据源并停止数据沙箱', async () => {
    s.runner.answers.set('db3.synth-hosp.example', { a: ['10.88.0.30'], aaaa: [] });
    const id = (await register('db3.synth-hosp.example')).json().sourceId as string;
    // DNS rebinding toward a guling service address: refresh disables (never repins).
    s.runner.answers.set('db3.synth-hosp.example', { a: ['172.30.20.10'], aaaa: [] });
    const r = await s.req('POST', `/api/admin/data-sources/${id}/refresh`, s.cookies.ta1!);
    expect(r.json()).toMatchObject({ state: 'disabled', disabledReason: 'always-denied', pinned: ['10.88.0.30'] });
    expect((await audits('data-source.disabled')).find((a) => a.sourceId === id)?.reason).toBe('always-denied');
    // Back to a covered address: re-enabled and repinned.
    s.runner.answers.set('db3.synth-hosp.example', { a: ['10.88.0.31'], aaaa: [] });
    expect((await s.req('POST', `/api/admin/data-sources/${id}/refresh`, s.cookies.ta1!)).json()).toMatchObject({ state: 'active', pinned: ['10.88.0.31'] });
  });

  it('REQ-DP-009 允许清单删除条目即停用不再被覆盖的数据源', async () => {
    const e = await s.req('POST', '/api/platform/data-allowlists', s.cookies.p1!, { tenantId: s.tenantId, cidr: '10.90.0.0/24', ports: [5432] });
    s.runner.answers.set('db4.synth-hosp.example', { a: ['10.90.0.4'], aaaa: [] });
    const id = (await register('db4.synth-hosp.example')).json().sourceId as string;
    expect((await s.req('DELETE', `/api/platform/data-allowlists/${e.json().entryId}`, s.cookies.ta1!)).statusCode).toBe(403);
    expect((await s.req('DELETE', `/api/platform/data-allowlists/${e.json().entryId}`, s.cookies.p1!)).statusCode).toBe(204);
    expect((await s.req('GET', '/api/admin/data-sources', s.cookies.ta1!)).json().find((x: { sourceId: string }) => x.sourceId === id)).toMatchObject({ state: 'disabled', disabledReason: 'allowlist-removed' });
    expect((await s.req('DELETE', `/api/platform/data-allowlists/${e.json().entryId}`, s.cookies.p1!)).statusCode).toBe(404);
  });
});

describe('AC4 绑定与凭据', () => {
  it('REQ-DP-009 绑定只接受启用的数据源、存在的凭据引用与最小权限确认，接口从不返回凭据', async () => {
    const p = await s.publishData();
    const installId = await s.installData(p);
    const { pg, fhir } = await s.ready(installId, { confirm: false });
    const put = (b: Record<string, unknown>[]) => s.req('PUT', `/api/admin/data-plugins/${installId}/bindings`, s.cookies.ta1!, { bindings: b });
    const ok = (ref = 'pg-ro-x1') => [{ server: 'synth', source: 'pg', dataSourceId: pg, credentialRef: ref, accountAck: true }, { server: 'synth', source: 'fhir', dataSourceId: fhir, credentialRef: 'fhir-ro-x1', accountAck: true }];
    s.refs.add('fhir-ro-x1');
    expect((await put(ok().map((b) => ({ ...b, accountAck: false })))).json().code).toBe('account-ack-required');
    const missing = await put(ok('pg-missing'));
    expect([missing.statusCode, missing.json().code]).toEqual([422, 'credential-missing']);
    expect((await put([{ server: 'synth', source: 'nope', dataSourceId: pg, credentialRef: 'pg-ro-x1', accountAck: true }])).statusCode).toBe(400);
    expect((await s.req('PUT', `/api/admin/data-plugins/${installId}/bindings`, s.cookies.a!, { bindings: ok() })).statusCode).toBe(403);
    s.refs.add('pg-ro-x1');
    const good = await put(ok());
    expect(good.statusCode, good.body).toBe(200);
    expect(good.json()).toHaveLength(2);
    // A disabled source cannot be bound.
    s.runner.answers.set(SYNTH_HOSTS.pg, { a: ['172.30.20.11'], aaaa: [] });
    await s.req('POST', `/api/admin/data-sources/${pg}/refresh`, s.cookies.ta1!);
    expect((await put(ok('pg-ro-x2'))).statusCode).toBe(400);
    s.runner.answers.set(SYNTH_HOSTS.pg, { a: ['10.77.0.30'], aaaa: [] });
    await s.req('POST', `/api/admin/data-sources/${pg}/refresh`, s.cookies.ta1!);
    // Responses and audits name references only (no value exists anywhere in this suite).
    const detail = await s.req('GET', `/api/admin/data-plugins/${installId}`, s.cookies.ta1!);
    expect(detail.json().bindings.map((b: { credentialRef: string }) => b.credentialRef).toSorted()).toEqual(['fhir-ro-x1', 'pg-ro-x1']);
    expect((await audits('data-binding.changed')).filter((a) => a.installId === installId).length).toBeGreaterThanOrEqual(2);
    // A source still bound cannot be deleted.
    expect((await s.req('DELETE', `/api/admin/data-sources/${pg}`, s.cookies.ta1!)).json().code).toBe('source-in-use');
  });

  it('REQ-DP-009 同一凭据引用不能被两个安装共用（server）', async () => {
    const p1 = await s.publishData({ serverName: 'synthb' });
    const i1 = await s.installData(p1, 'space', s.spaceId);
    await s.ready(i1, { refs: ['shared-pg-1', 'shared-fhir-1'], confirm: false, server: 'synthb' });
    const p2 = await s.publishData({ serverName: 'synthc' });
    const otherSpace = (await s.req('POST', '/api/admin/spaces', s.cookies.p1!, { name: `合成-${uniq()}` })).json().id as string;
    const i2 = await s.installData(p2, 'space', otherSpace);
    s.refs.add('shared-pg-1');
    const own = `own-${uniq()}`;
    s.refs.add(own);
    const r = await s.req('PUT', `/api/admin/data-plugins/${i2}/bindings`, s.cookies.ta1!, { bindings: [
      { server: 'synthc', source: 'pg', dataSourceId: s.sources.get('pg'), credentialRef: 'shared-pg-1', accountAck: true },
      { server: 'synthc', source: 'fhir', dataSourceId: s.sources.get('fhir'), credentialRef: own, accountAck: true },
    ] });
    expect([r.statusCode, r.json().code]).toEqual([409, 'credential-shared']);
  });
});
