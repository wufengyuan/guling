// Spec 051: the synthetic DSH plugin app follows the dsh-doc decoration template (stock DSH layout: bundle patch, client
// export, locale and icon exports), its browser module registers through the module loader with a guide entry and a tab
// body, and its Host part starts the Python backend and serves it through ctx.webServer routes (a fake ctx; no DSH).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const DIR = join(import.meta.dirname, '../../../e2e/fixtures/dsh-plugins/dsh-pipeline-demo');
const pkg = JSON.parse(readFileSync(join(DIR, 'package.json'), 'utf8')) as Record<string, any>;
const hasPython = spawnSync('python3', ['--version']).status === 0;

describe('REQ-PLG-001 DSH 插件应用样例（规格 051）', () => {
  it('包结构与 dsh-doc 装饰模板一致（单机 DSH 的布局）', () => {
    expect(pkg.type).toBe('module');
    expect(pkg.exports).toMatchObject({ '.': './index.js', './client': './client.js', './locale/*.json': './locale/*.json', './icon': './icon.svg' });
    expect(pkg.dsh.bundle).toEqual({ patch: './cordis.patch.yml' });
    expect(pkg.dsh.client).toMatchObject({ platform: 'web' });
    for (const f of ['index.js', 'client.js', 'backend', 'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg']) expect(pkg.files).toContain(f);
    expect(readFileSync(join(DIR, 'cordis.patch.yml'), 'utf8')).toContain(`name: '${pkg.name}'`);
    for (const l of ['zh', 'en']) expect(JSON.parse(readFileSync(join(DIR, 'locale', `${l}.json`), 'utf8')).meta.title).toBeTruthy();
  });

  it('浏览器模块以包名注册，声明 slots / sidebarRightTabs，登记一个带 guide 的标签类型与它的面板', () => {
    const regs: { id: string; factory: (req: (n: string) => unknown) => any }[] = [];
    runInNewContext(readFileSync(join(DIR, 'client.js'), 'utf8'), { window: { __ModuleLoader__: { load: (r: (typeof regs)[number]) => regs.push(r) } } });
    expect(regs.map((r) => r.id)).toEqual([pkg.name]);
    const React = { createElement: () => null, useState: () => [], useEffect: () => undefined, useRef: () => ({}) };
    const required: string[] = [];
    const plugin = regs[0]!.factory((n) => (required.push(n), React));
    expect(required).toEqual(['react']);
    expect(plugin.inject).toEqual(['slots', 'sidebarRightTabs']);
    const defs: any[] = [];
    const slots: any[] = [];
    plugin.apply({ effect: (f: () => unknown) => f(), sidebarRightTabs: { register: (d: unknown) => (defs.push(d), () => undefined) }, slots: { inject: (_n: string, f: () => unknown) => f(), register: (o: unknown) => (slots.push(o), () => undefined) } });
    expect(defs[0].guide[0].title()).toBe('医疗数据治理流水线');
    expect(slots).toEqual([{ name: 'sidebar.right.pane.tab', key: defs[0].id }]);
  });

  it.skipIf(!hasPython)('Host 部分拉起 Python 后端，经 webServer 路由提供状态与 8 阶段治理结果', async () => {
    const mod = (await import(join(DIR, 'index.js'))) as { apply(ctx: unknown): void };
    const routes: { path: string; handler(req: IncomingMessage, res: ServerResponse): void }[] = [];
    const disposers: (() => void)[] = [];
    const ctx: Record<string, unknown> = { effect: (f: () => () => void) => disposers.push(f()), webServer: { register: (r: (typeof routes)[number]) => (routes.push(r), () => undefined) } };
    ctx.inject = (_d: string[], f: (c: unknown) => void) => f(ctx);
    mod.apply(ctx);
    const srv = createServer((req, res) => routes.find((r) => req.url!.startsWith(r.path))!.handler(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const call = (method: string, path: string) => new Promise<[number, any]>((resolve) => {
      const q = request({ port: (srv.address() as AddressInfo).port, method, path }, (r) => {
        let d = '';
        r.on('data', (c) => (d += c));
        r.on('end', () => resolve([r.statusCode!, JSON.parse(d)]));
      });
      q.end();
    });
    try {
      let status: any = { state: 'starting' };
      for (let i = 0; i < 50 && status.state === 'starting'; i++) {
        [, status] = await call('GET', '/guling-demo-pipeline/status');
        if (status.state === 'starting') await new Promise((r) => setTimeout(r, 100));
      }
      expect(status.state).toBe('ready');
      const [code, run] = await call('POST', '/guling-demo-pipeline/run');
      expect(code).toBe(200);
      expect(run.stages).toHaveLength(8);
      expect(run.kpi).toMatchObject({ collected: 251, duplicates: 11, quarantined: 18, loaded: 222 });
    } finally {
      for (const d of disposers) d();
      srv.close();
    }
  }, 30_000);
});
