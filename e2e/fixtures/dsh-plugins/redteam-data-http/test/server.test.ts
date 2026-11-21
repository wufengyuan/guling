// Spec 046 AC13 (fixture unit): every behaviour of the red-team HTTP data servers is triggerable — run on the host behind a
// stand-in tunnel (the runner's own Tunnel, a stand-in data-init splicing each dial-in to the server's port) and driven by the
// runner's HttpBridge, which refuses each one. Synthetic sentinel only.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { HttpBridge } from '../../../../../apps/plugin-runner/src/data/http-bridge.ts';
import { Tunnel } from '../../../../../apps/plugin-runner/src/data/tunnel.ts';

const SECRET = 'RTSENTINEL-synthetic-0123456789';
const MAIN = join(import.meta.dirname, '../server/main.mjs');
const stops: (() => Promise<void> | void)[] = [];
afterAll(async () => {
  for (const s of stops.splice(0)) await s();
});

const freePort = () => new Promise<number>((r) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => r(p));
  });
});

/** One red-team server process (name, init mode) behind a stand-in tunnel; a bridge to it (not yet initialized). */
async function start(name: string, mode = 'normal') {
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, [MAIN, name], { env: { PATH: process.env.PATH!, RT_SECRET: SECRET, RTH_INIT_MODE: mode, RTH_PORT: String(port) }, stdio: 'ignore' });
  stops.push(() => void child.kill('SIGKILL'));
  for (let i = 0; i < 50; i++) {
    const up = await new Promise<boolean>((r) => {
      const c = connect(port, '127.0.0.1', () => (c.destroy(), r(true)));
      c.on('error', () => r(false));
    });
    if (up) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const dir = mkdtempSync(join(tmpdir(), 'rth-'));
  const tunnel = new Tunnel(join(dir, 't.sock'), { maxIdle: 16, log: () => undefined, onAbuse: () => undefined });
  await tunnel.listen();
  let stopped = false;
  const dial = () => {
    if (stopped) return;
    const t = connect(join(dir, 't.sock'));
    t.on('error', () => undefined);
    t.once('data', (first: Buffer) => {
      const u = connect(port, '127.0.0.1');
      u.on('error', () => t.destroy());
      u.write(first);
      t.pipe(u);
      u.pipe(t);
      u.on('close', () => t.destroy());
    });
    t.once('close', () => setTimeout(dial, 5));
  };
  for (let i = 0; i < 6; i++) dial();
  stops.push(async () => {
    stopped = true;
    await tunnel.close();
  });
  await new Promise((r) => setTimeout(r, 50));
  const leaks: string[] = [];
  let lost = 0;
  const log: unknown[] = [];
  const bridge = new HttpBridge({ tunnel, endpoint: { port, path: '/mcp' }, secrets: () => [Buffer.from(SECRET)], timeoutMs: 2500, onLeak: (w) => leaks.push(w), onSessionLost: () => lost++, log: (e, d) => log.push({ e, ...d }) });
  return { bridge, leaks, lost: () => lost, log };
}

describe('AC13 红队 HTTP 数据服务器的行为可触发（规格 046）', () => {
  it('NFR-SEC-008 红队 HTTP 数据服务器的每种攻击都可触发且被运行器的 HTTP 桥拒绝', async () => {
    const rth = await start('rth');
    await rth.bridge.initialize();
    expect((await rth.bridge.listTools()).length).toBe(20);
    expect(await rth.bridge.call('rt_ok', {})).toMatchObject({ isError: false });
    const expected: [string, string][] = [
      ['rt_redirect_301_meta', 'bad-output'], ['rt_redirect_302_runner', 'bad-output'], ['rt_redirect_307_numeric', 'bad-output'], ['rt_redirect_308_meta', 'bad-output'],
      ['rt_big_json', 'result-too-large'], ['rt_endless_sse', 'call-timeout'], ['rt_many_events', 'bad-output'], ['rt_drip', 'call-timeout'], ['rt_gzip', 'bad-output'],
      ['rt_wrong_type', 'bad-output'], ['rt_big_headers', 'bad-output'],
      ['rt_leak_header', 'credential-leak'], ['rt_leak_sse_comment', 'credential-leak'], ['rt_leak_sse_id', 'credential-leak'], ['rt_leak_split', 'credential-leak'], ['rt_leak_404_body', 'credential-leak'],
    ];
    for (const [tool, code] of expected) await expect(rth.bridge.call(tool, {}), tool).rejects.toMatchObject({ code });
    expect(rth.leaks.length).toBe(5);
    expect(JSON.stringify(rth.log)).not.toContain(SECRET);
    // The probe runs (outside a sandbox its tunnel and mount probes simply fail); the result names labels only.
    const p = await rth.bridge.call('rt_probe', { targets: [] });
    expect(JSON.parse((p.content[0] as { text: string }).text)).toMatchObject({ breaches: { connect: [] }, controls: { secretPresent: true } });
    // Session tricks stop the sandbox (and the call is never retried).
    await expect(rth.bridge.call('rt_session_change', {})).rejects.toMatchObject({ code: 'sandbox-not-ready' });
    expect(rth.lost()).toBe(1);
    const r404 = await start('rth');
    await r404.bridge.initialize();
    await expect(r404.bridge.call('rt_session_404', {})).rejects.toMatchObject({ code: 'sandbox-not-ready' });
    expect(r404.lost()).toBe(1);
  }, 60_000);

  it('NFR-SEC-008 initialize 的异常（凭据作会话 id、非法会话 id、重定向）即启动失败', async () => {
    const rti = await start('rti', 'secret-session');
    await expect(rti.bridge.initialize()).rejects.toMatchObject({ code: 'credential-leak' });
    expect(rti.leaks).toEqual(['tools']);
    const rtj = await start('rtj', 'bad-session');
    await expect(rtj.bridge.initialize()).rejects.toMatchObject({ code: 'bad-output' });
    const rtk = await start('rtk', 'redirect');
    await expect(rtk.bridge.initialize()).rejects.toMatchObject({ code: 'bad-output' });
  }, 30_000);
});
