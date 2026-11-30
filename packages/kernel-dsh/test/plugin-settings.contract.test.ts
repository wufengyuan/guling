// Spec 051 revision (2026-11-29) contract test against the real DSH (production version unless KERNEL_CHECK_VERSION): a
// plugin saves its settings page through `ctx.get('configEditor').edit(entry, …)` (the dsh-medical-anonymizer shape) and
// Guling's provider applies them to the running row, refuses a typed API key, records them for Guling (without endpoint or
// key); restarted with the saved values in Guling's last layer, the plugin reads them back; its model endpoint is the
// gateway and the credential reaches the gateway as the instance's own variable. A synthetic plugin, a scratch DSH_HOME, a
// local stand-in for the gateway; DSH runs locally (no gVisor). The shims are loaded from the repository instead of the
// image path, and the web server listens on a free port. The synthetic package is written into the scratch DSH_HOME's
// profile and its row inserted by a patch (instead of `dsh plugin add` from a loopback registry) so that this test needs no
// package manager: it pins the settings path, not installation (covered by the preparation contract tests).
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, withInstanceSecrets, type PluginRowConfig } from '@guling/kernel-port';
import { buildEnv } from '@guling/runtime-launcher';
import { DshAdapter, dialectFor } from '../src/index.ts';
import { PLUGIN_WEBSERVER_PORT } from '../src/dialects/v0_2_2.ts';
import { launchPolicyFor, localDshBin, productionVersion } from '../src/testing.ts';
import { removeTempRoots, tempRoot } from './temp-root.ts';

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const BIN = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = dialectFor(VERSION)!;
const supported = dialect.capabilities.personalComposition;
const KEY = 'synthetic-instance-credential';
const HOST_PLUGINS = resolve(import.meta.dirname, '../host-plugins');

/** A synthetic plugin with the anonymizer's shape: a webServer route, settings saved through `configEditor`, an OpenAI-compatible call. */
const PLUGIN = `
export const name = 'guling-e2e-settings'
export function apply(ctx, config = {}) {
  ctx.inject(['webServer'], (c) => {
    c.effect(() => c.webServer.register({ kind: 'prefix', path: '/e2e-settings', handler: async (req, res) => {
      const ep = new URL(req.url, 'http://x').pathname.slice('/e2e-settings/'.length)
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      const send = (v) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)) }
      try {
        if (ep === 'config') return send({ baseURL: config.baseURL, model: config.model, rounds: config.rounds, hasApiKey: Boolean(config.apiKey) })
        if (ep === 'save') {
          const editor = ctx.get('configEditor')
          const entries = editor.entries()
          const entry = entries.find((e) => e.fiber === ctx.fiber) ?? entries.find((e) => e.options?.id === 'e2e-settings')
          await editor.edit(entry, (current) => ({ ...current, ...body }))
          return send({ saved: true })
        }
        if (ep === 'call') {
          const r = await fetch(config.baseURL + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.apiKey }, body: JSON.stringify({ model: config.model, messages: [{ role: 'user', content: '合成示例：患者甲，编号 SYN-0001' }] }) })
          return send({ status: r.status, body: await r.json() })
        }
        send({ error: 'unknown' })
      } catch (error) {
        send({ error: String(error?.message ?? error) })
      }
    } }))
  })
}
`;

let gateway: Server;
let gatewayUrl = '';
const seen: { authorization: string | undefined; body: { model?: string } }[] = [];
beforeAll(async () => {
  gateway = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    seen.push({ authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { model?: string } });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '[]' } }] }));
  });
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
  gatewayUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`;
});
const running: ChildProcess[] = [];
afterAll(async () => {
  for (const p of running) p.kill('SIGKILL');
  gateway.closeAllConnections();
  await new Promise((r) => gateway.close(() => r(null)));
  removeTempRoots();
});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(() => r(null)));
  return port;
}

/** Starts DSH with Guling's personal composition (plus the synthetic plugin's row, inserted the way its bundle would). */
async function start(root: string, pluginConfigs: PluginRowConfig[] = []): Promise<{ base: string; proc: ChildProcess }> {
  const adapter = new DshAdapter({ version: VERSION, binPath: BIN, nodeCommand: process.execPath });
  const profile = KernelProfile.parse({ modelGateway: { baseUrl: gatewayUrl, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
  const plan = withInstanceSecrets(adapter.plan({ instanceId: 'settings', profile, composition: { policy: 'personal', memberDisabledRows: [], pluginConfigs } }), { GULING_MODEL_KEY: KEY });
  const port = await freePort();
  for (const dir of [...(plan.dirs ?? []), plan.launchDir, 'patches']) mkdirSync(join(root, dir), { recursive: true });
  for (const f of plan.files) writeFileSync(join(root, f.path), f.content.replaceAll('file:///opt/guling/dsh/', `file://${HOST_PLUGINS}/`).replace(`"port": ${PLUGIN_WEBSERVER_PORT}`, `"port": ${port}`));
  // The plugin's own bundle row (in production: its bundle patch from the profile, always before Guling's layers).
  writeFileSync(join(root, 'patches/bundle.json'), JSON.stringify([{ insert: [{ id: 'e2e-settings', name: 'guling-e2e-settings', config: { baseURL: 'http://127.0.0.1:11434/v1', model: '', rounds: 1 } }] }]));
  const pkg = join(root, 'dsh-home/profiles/acp/node_modules/guling-e2e-settings');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'guling-e2e-settings', version: '1.0.0', type: 'module', main: 'index.js' }));
  writeFileSync(join(pkg, 'index.js'), PLUGIN);
  const policy = { ...launchPolicyFor(dialect.versionRange[0]!, BIN), allowedInstanceSecrets: ['GULING_MODEL_KEY'] };
  const env = buildEnv(plan as never, root, {}, policy.allowedEnv, policy.allowedInstanceSecrets);
  const args = plan.args.map((a) => a.replaceAll('${INSTANCE_ROOT}', root));
  const at = args.indexOf('--patch');
  args.splice(at, 0, '--patch', join(root, 'patches/bundle.json'));
  const proc = spawn(plan.command, args, { cwd: join(root, plan.launchDir), env, stdio: ['pipe', 'pipe', 'pipe'] });
  running.push(proc);
  let stderr = '';
  proc.stderr!.on('data', (d: Buffer) => (stderr += d.toString()));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  let last = '';
  for (;;) {
    try {
      const r = await fetch(`${base}/e2e-settings/config`, { method: 'POST' });
      last = `${r.status}`;
      if (r.ok) {
        const c = (await r.json()) as { baseURL?: string };
        last = JSON.stringify(c);
        // The provider's sweep points a freshly started row at the gateway shortly after it becomes active.
        if (c.baseURL === gatewayUrl) break;
      }
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`DSH did not serve the plugin: ${stderr.slice(-2000)} ${last}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  return { base, proc };
}

/** Digest of every file under the given directories (kernel review M4: saving writes nothing). */
function snapshot(dirs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else out[p] = `${st.mtimeMs}:${createHash('sha256').update(readFileSync(p)).digest('hex')}`;
    }
  };
  for (const d of dirs) if (existsSync(d)) walk(d);
  return out;
}

const post = async (base: string, ep: string, body: unknown = {}) => (await (await fetch(`${base}/e2e-settings/${ep}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as Record<string, unknown>;

describe.skipIf(!supported)(`DSH ${VERSION} 插件设置经古灵 configEditor 保存（规格 051 修订 2026-11-29）`, () => {
  it('REQ-PLG-001 保存生效并记录；重启后从古灵层读回；模型请求到网关、带实例凭据', async () => {
    const root = tempRoot('settings');
    const first = await start(root);
    // Bundle defaults, endpoint already at the gateway (sweep), credential present as the instance variable.
    expect(await post(first.base, 'config')).toEqual({ baseURL: gatewayUrl, model: '', rounds: 1, hasApiKey: true });
    expect(await post(first.base, 'save', { apiKey: 'sk-synthetic-typed' })).toEqual({ error: '古灵内由模型网关提供模型，无需填写密钥' });
    const watched = [join(root, 'dsh-home/profiles'), join(root, 'patches'), join(root, 'launch')];
    const before = snapshot(watched);
    expect(await post(first.base, 'save', { model: 'sim-orchestrator', rounds: 3, baseURL: 'http://elsewhere.example/v1' })).toEqual({ saved: true });
    // The save re-applies the plugin; it answers with the new values.
    let config: Record<string, unknown> = {};
    for (let i = 0; i < 40 && config.model !== 'sim-orchestrator'; i++) {
      await new Promise((r) => setTimeout(r, 100));
      config = await post(first.base, 'config').catch(() => ({}));
    }
    expect(config).toEqual({ baseURL: gatewayUrl, model: 'sim-orchestrator', rounds: 3, hasApiKey: true });
    // The save and the re-apply wrote nothing to the profile, Guling's patches or the launch directory.
    expect(snapshot(watched)).toEqual(before);
    const record = (await (await fetch(`${first.base}/__guling/plugin-config`)).json()) as { rows: { id: string; name: string; config: Record<string, unknown> }[] };
    expect(record.rows).toEqual([{ id: 'e2e-settings', name: 'guling-e2e-settings', config: { baseURL: '', model: 'sim-orchestrator', rounds: 3 } }]);
    const called = await post(first.base, 'call');
    expect(called.status).toBe(200);
    expect(seen.at(-1)).toEqual({ authorization: `Bearer ${KEY}`, body: expect.objectContaining({ model: 'sim-orchestrator' }) });
    first.proc.kill('SIGKILL');

    // Next start: Guling's last layer carries the stored values (what the server read from the record).
    const second = await start(tempRoot('settings2'), record.rows.map((r) => ({ rowId: r.id, config: r.config })));
    expect(await post(second.base, 'config')).toEqual({ baseURL: gatewayUrl, model: 'sim-orchestrator', rounds: 3, hasApiKey: true });
    second.proc.kill('SIGKILL');
  });
});
