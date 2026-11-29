// Spec 051: plugin apps — listing, the reviewed browser module (audited open, fail closed) and the HTTP envelope bound to
// the caller's own session, its instance and an app of that instance. Synthetic data only.
import { describe, expect, it } from 'vitest';
import type { AuditEvent, HostClass, Principal } from '../src/index.ts';
import { clientPathOf, DomainError, PluginAppService, type PluginAppDeps, type PluginAppHttpRequest } from '../src/index.ts';

const P = { tenantId: 't1', memberId: 'm1' } as Principal;
const SHA_APP = 'a'.repeat(64);
const SHA_PLAIN = 'b'.repeat(64);
const MANIFEST = { name: '@demo/pipeline', version: '1.0.0', exports: { '.': './index.js', './client': './client.js' }, dsh: { client: { platform: 'web' }, bundle: { patch: './cordis.patch.yml' } } };

function rig(o: Partial<PluginAppDeps> & { cls?: HostClass; auditFails?: boolean; status?: string; revoked?: boolean } = {}) {
  const audits: AuditEvent[] = [];
  const reads: string[] = [];
  const http: { host: string; inst: string; r: PluginAppHttpRequest }[] = [];
  const deps: PluginAppDeps = {
    session: async (p, id) => {
      if (id !== 's1' || p.memberId !== 'm1') throw new DomainError('not-found', '会话不存在');
      return { id: 's1', status: o.status ?? 'active', tenantId: 't1', memberId: 'm1', instanceId: 'pi-1' };
    },
    instanceClass: () => o.cls ?? 'personal',
    hostOf: async () => 'host-1',
    currentArchives: async () => [{ sha256: SHA_APP, name: '@demo/pipeline' }, { sha256: SHA_PLAIN, name: '@demo/skills' }],
    catalog: async () => [
      { sha256: SHA_APP, packageName: '@demo/pipeline', version: '1.0.0', title: '演示流水线', hints: ['executable', 'dsh-client'], state: 'published', blocked: false, installSuspended: false },
      { sha256: SHA_PLAIN, packageName: '@demo/skills', version: '2.0.0', title: '技能', hints: [], state: 'published', blocked: false, installSuspended: false },
    ],
    archive: async (_t, _i, sha) => (sha === SHA_APP ? Buffer.from('archive') : null),
    visible: async () => o.revoked !== true,
    readFile: async (_a, pkg, path) => {
      reads.push(`${pkg.name}@${pkg.version}:${path}`);
      if (path === 'package.json') return Buffer.from(JSON.stringify(MANIFEST));
      if (path === 'client.js') return Buffer.from("window.__ModuleLoader__.load({ id: '@demo/pipeline', factory() { return {}; } })");
      throw new Error('file-not-found');
    },
    appHttp: async (host, inst, r) => {
      http.push({ host, inst, r });
      return { status: 200, headers: [['content-type', 'application/json'], ['set-cookie', 'x=1'], ['content-security-policy', "default-src 'none'"]], bodyBase64: Buffer.from('{"ok":true}').toString('base64') };
    },
    audit: { record: (e) => (o.auditFails ? Promise.reject(new Error('down')) : void audits.push(e)) },
    ...o,
  };
  return { svc: new PluginAppService(deps), audits, reads, http };
}

describe('REQ-PLG-001 插件应用（规格 051）', () => {
  it('只列出当前代中带界面模块（dsh-client）的插件；非个人 / 创作实例的会话没有应用；他人会话 404', async () => {
    expect(await rig().svc.list(P, 's1')).toEqual({ apps: [{ id: '@demo/pipeline', title: '演示流水线', version: '1.0.0' }] });
    expect(await rig({ cls: 'production' }).svc.list(P, 's1')).toEqual({ apps: [] });
    await expect(rig().svc.list({ tenantId: 't1', memberId: 'm2' } as Principal, 's1')).rejects.toMatchObject({ code: 'not-found' });
  });

  it('界面模块取自审核归档的 package.json 与 exports["./client"]；每次打开写审计，审计失败即拒绝', async () => {
    const r = rig();
    const m = await r.svc.module(P, 's1', '@demo/pipeline');
    expect(m).toMatchObject({ id: '@demo/pipeline', version: '1.0.0' });
    expect(m.source).toContain('__ModuleLoader__');
    expect(r.reads).toEqual(['@demo/pipeline@1.0.0:package.json', '@demo/pipeline@1.0.0:client.js']);
    await r.svc.module(P, 's1', '@demo/pipeline');
    expect(r.reads).toHaveLength(2); // cached by archive hash
    expect(r.audits.map((a) => [a.type, a.target, (a.after as { archiveSha256: string }).archiveSha256])).toEqual([['plugin-app.opened', 's1', SHA_APP], ['plugin-app.opened', 's1', SHA_APP]]);
    await expect(rig({ auditFails: true }).svc.module(P, 's1', '@demo/pipeline')).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    await expect(r.svc.module(P, 's1', '@demo/skills')).rejects.toMatchObject({ publicCode: 'plugin-app-not-found' });
    await expect(r.svc.module(P, 's1', '../x')).rejects.toMatchObject({ publicCode: 'plugin-app-not-found' });
  });

  it('HTTP 转发绑定本人会话的实例与该应用；只转发 content-type / accept；响应头只留白名单', async () => {
    const r = rig();
    const res = await r.svc.fetch(P, 's1', '@demo/pipeline', { method: 'POST', path: '/pipeline/run?demo=1', headers: { 'Content-Type': 'text/csv', Cookie: 'guling_session=x', Authorization: 'Bearer y', 'X-Guling-Session': 'z' }, bodyBase64: Buffer.from('a,b\n').toString('base64') });
    expect(r.http).toEqual([{ host: 'host-1', inst: 'pi-1', r: { method: 'POST', path: '/pipeline/run?demo=1', headers: { 'content-type': 'text/csv' }, bodyBase64: Buffer.from('a,b\n').toString('base64') } }]);
    expect(res).toEqual({ status: 200, headers: [['content-type', 'application/json']], bodyBase64: Buffer.from('{"ok":true}').toString('base64') });
    for (const bad of [{ path: 'http://evil/x' }, { path: '//evil/x' }, { path: '/a b' }, { method: 'CONNECT' }]) {
      await expect(r.svc.fetch(P, 's1', '@demo/pipeline', { method: 'GET', path: '/', headers: {}, bodyBase64: '', ...bad })).rejects.toMatchObject({ code: expect.stringMatching(/invalid/) });
    }
    await expect(r.svc.fetch(P, 's1', '@demo/skills', { method: 'GET', path: '/', headers: {}, bodyBase64: '' })).rejects.toMatchObject({ publicCode: 'plugin-app-not-found' });
    expect(r.http).toHaveLength(1);
  });

  it('规格 051 修订：加载状态经隧道读古灵回环路由，只留插件行；插件不能请求 /__guling/ 路径', async () => {
    const body = { plugins: [{ moduleName: '@demo/pipeline', enabled: true, phase: 'active' }, { moduleName: 'bad', enabled: true, phase: 'failed', diagnostic: 'Error: boom' }, { moduleName: '@deepseek-ai/dsh-acp-app', enabled: true, phase: 'active' }, { moduleName: 'file:///opt/guling/dsh/guling-connection.mjs', enabled: true, phase: 'active' }] };
    const r = rig({ appHttp: async (host, inst, req) => (r.http.push({ host, inst, r: req }), { status: 200, headers: [], bodyBase64: Buffer.from(JSON.stringify(body)).toString('base64') }) });
    expect(await r.svc.status(P, 's1')).toEqual({ running: true, plugins: [{ packageName: '@demo/pipeline', enabled: true, phase: 'active' }, { packageName: 'bad', enabled: true, phase: 'failed', diagnostic: 'Error: boom' }] });
    expect(r.http[0]!.r).toMatchObject({ method: 'GET', path: '/__guling/plugin-status' });
    for (const path of ['/__guling/plugin-status', '/api/../__guling/plugin-status', '/api/%2e%2e/__guling/plugin-status', '/api%2F..%2F__guling']) {
      await expect(r.svc.fetch(P, 's1', '@demo/pipeline', { method: 'GET', path, headers: {}, bodyBase64: '' })).rejects.toMatchObject({ publicCode: 'plugin-app-request-invalid' });
    }
    await r.svc.fetch(P, 's1', '@demo/pipeline', { method: 'GET', path: '/api/x?file=a%2Fb', headers: {}, bodyBase64: '' });
    expect(await rig({ hostOf: async () => undefined }).svc.status(P, 's1')).toEqual({ running: false, plugins: [] });
    expect(await rig({ cls: 'nonprod' }).svc.status(P, 's1')).toEqual({ running: false, plugins: [] });
  });

  it('读文件沙箱忙（intake-busy）时排队重试；同一模块的并发打开只读一次', async () => {
    let busy = 2;
    let active = 0;
    let maxActive = 0;
    const reads: string[] = [];
    const r = rig({
      readFile: async (_a, _pkg, path) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((x) => setTimeout(x, 5));
        active--;
        if (busy-- > 0) throw new Error('intake-busy');
        reads.push(path);
        return path === 'package.json' ? Buffer.from(JSON.stringify(MANIFEST)) : Buffer.from('/* client */');
      },
    });
    const all = await Promise.all([1, 2, 3].map(() => r.svc.module(P, 's1', '@demo/pipeline')));
    expect(all.every((m) => m.source === '/* client */')).toBe(true);
    expect(reads).toEqual(['package.json', 'client.js']);
    expect(maxActive).toBe(1);
  });

  it('规格 051 修订：创作实例当前代中的草稿试用也有插件界面（以根包名为题，须带 dsh-client 提示）；个人实例不列草稿', async () => {
    const SHA_DRAFT = 'c'.repeat(64);
    const drafts = async () => [{ sha256: SHA_DRAFT, rootName: '@local/csv-nulls', rootVersion: '0.1.0', hints: ['dsh-client'] }, { sha256: 'd'.repeat(64), rootName: '@local/no-ui', rootVersion: '0.1.0', hints: [] }];
    const current = async () => [{ sha256: SHA_DRAFT, name: '@local/csv-nulls' }, { sha256: 'd'.repeat(64), name: '@local/no-ui' }];
    // The pool reports an authoring instance's host class as 'personal-nonprod' (RuntimePool.instanceClassOf); 2026-11-29
    // self-test: the service compared against 'authoring', so authoring sessions never got any plugin app tile.
    expect((await rig({ cls: 'personal-nonprod', drafts, currentArchives: current }).svc.list(P, 's1')).apps).toEqual([{ id: '@local/csv-nulls', title: '@local/csv-nulls（草稿）', version: '0.1.0' }]);
    expect((await rig({ cls: 'personal-nonprod', drafts, currentArchives: current }).svc.status(P, 's1')).running).toBe(true);
    expect((await rig({ cls: 'personal', drafts, currentArchives: current }).svc.list(P, 's1')).apps).toEqual([]);
  });

  it('实例换代（创作实例重建后加载了试用草稿）后列表立即更新，不用等 15 秒缓存过期（自测 2026-11-29）', async () => {
    const SHA_DRAFT = 'c'.repeat(64);
    let current = [{ sha256: SHA_APP, name: '@demo/pipeline' }];
    const drafts = async () => [{ sha256: SHA_DRAFT, rootName: '@local/csv-nulls', rootVersion: '0.1.0', hints: ['dsh-client'] }];
    const r = rig({ cls: 'personal-nonprod', drafts, currentArchives: async () => current, now: () => 1_000 });
    expect((await r.svc.list(P, 's1')).apps.map((a) => a.id)).toEqual(['@demo/pipeline']);
    current = [...current, { sha256: SHA_DRAFT, name: '@local/csv-nulls' }];
    expect((await r.svc.list(P, 's1')).apps.map((a) => a.id).toSorted()).toEqual(['@demo/pipeline', '@local/csv-nulls']);
  });

  it('撤回或不再可见的版本、已结束的会话：没有应用，打开与转发 404（安全审查 M1、L2）', async () => {
    expect(await rig({ revoked: true }).svc.list(P, 's1')).toEqual({ apps: [] });
    await expect(rig({ revoked: true }).svc.fetch(P, 's1', '@demo/pipeline', { method: 'GET', path: '/', headers: {}, bodyBase64: '' })).rejects.toMatchObject({ publicCode: 'plugin-app-not-found' });
    expect(await rig({ status: 'closed' }).svc.list(P, 's1')).toEqual({ apps: [] });
    await expect(rig({ status: 'closed' }).svc.module(P, 's1', '@demo/pipeline')).rejects.toMatchObject({ publicCode: 'plugin-app-not-found' });
  });

  it('每成员同时进行的请求有上限（安全审查 M3）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const r = rig({ inFlight: 1, appHttp: async () => (await gate, { status: 200, headers: [], bodyBase64: '' }) });
    const first = r.svc.fetch(P, 's1', '@demo/pipeline', { method: 'GET', path: '/', headers: {}, bodyBase64: '' });
    await new Promise((x) => setTimeout(x, 10));
    await expect(r.svc.fetch(P, 's1', '@demo/pipeline', { method: 'GET', path: '/', headers: {}, bodyBase64: '' })).rejects.toMatchObject({ code: 'rate-limited' });
    release();
    await first;
    await r.svc.fetch(P, 's1', '@demo/pipeline', { method: 'GET', path: '/', headers: {}, bodyBase64: '' });
  });

  it('实例未运行时 503；按成员限速', async () => {
    await expect(rig({ hostOf: async () => undefined }).svc.fetch(P, 's1', '@demo/pipeline', { method: 'GET', path: '/', headers: {}, bodyBase64: '' })).rejects.toMatchObject({ publicCode: 'plugin-app-instance-stopped' });
    const r = rig({ rpm: 2 });
    for (let i = 0; i < 2; i++) await r.svc.fetch(P, 's1', '@demo/pipeline', { method: 'GET', path: '/', headers: {}, bodyBase64: '' });
    await expect(r.svc.fetch(P, 's1', '@demo/pipeline', { method: 'GET', path: '/', headers: {}, bodyBase64: '' })).rejects.toMatchObject({ code: 'rate-limited' });
  });

  it('exports["./client"]：字符串、条件对象；没有 dsh.client 或路径越界即无模块', () => {
    expect(clientPathOf(MANIFEST)).toBe('client.js');
    expect(clientPathOf({ dsh: { client: {} }, exports: { './client': { types: './x.d.ts', default: './lib/client.js' } } })).toBe('lib/client.js');
    expect(clientPathOf({ exports: { './client': './client.js' } })).toBeUndefined();
    for (const bad of ['../x.js', '/abs.js', './a/../../b.js', './.hidden/x.js']) expect(clientPathOf({ dsh: { client: {} }, exports: { './client': bad } })).toBeUndefined();
  });
});
