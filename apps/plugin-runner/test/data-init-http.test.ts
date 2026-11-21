// Spec 046 AC3 (runner unit, on the host): data-init's HTTP mode run with stand-in paths (a copy of the script whose fixed
// /run/mcp/t.sock and /pkg/node_modules literals point into a temporary directory): the server's stdout and stderr are
// discarded, the tunnel is dialled only once the port accepts connections, each tunnel is spliced to a fresh connection and
// replaced after use, a server that never listens is exit 72, unknown modes and bad ports are exit 64, and the server's
// environment carries no GULING_* variable but GULING_CLAIMS_KEYS. Synthetic only.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Tunnel } from '../src/data/tunnel.ts';

const SCRIPT = readFileSync(join(import.meta.dirname, '../sandbox/data-init.ts'), 'utf8');
const children: ChildProcess[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) c.kill('SIGKILL');
  for (const c of closers.splice(0)) await c();
});

const freePort = () => new Promise<number>((r) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => r(p));
  });
});

/** A stand-in sandbox: a temporary root with the package and the tunnel directory, and data-init rewritten to use them. */
function sandbox(server: string) {
  const root = mkdtempSync(join(tmpdir(), 'gd-init-'));
  const pkg = join(root, 'pkg/node_modules/@guling-test/srv');
  mkdirSync(join(pkg, 'server'), { recursive: true });
  writeFileSync(join(pkg, 'server/main.mjs'), server);
  mkdirSync(join(root, 'mcp'), { recursive: true });
  const script = join(root, 'data-init.ts');
  writeFileSync(script, SCRIPT.replaceAll("'/run/mcp/t.sock'", `'${join(root, 'mcp/t.sock')}'`).replaceAll("'/pkg/node_modules'", `'${join(root, 'pkg/node_modules')}'`));
  return { root, script, sock: join(root, 'mcp/t.sock') };
}

function run(script: string, env: Record<string, string>, credentials = '{}') {
  const child = spawn(process.execPath, [script], { env: { PATH: process.env.PATH!, ...env }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  children.push(child);
  (child.stdio[3] as NodeJS.WritableStream).end(credentials);
  const out = { stdout: '', stderr: '' };
  child.stdout!.on('data', (d: Buffer) => (out.stdout += d.toString()));
  child.stderr!.on('data', (d: Buffer) => (out.stderr += d.toString()));
  const exit = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  return { child, out, exit };
}

const launch = (o: Record<string, unknown>) => JSON.stringify({ entry: 'server/main.mjs', args: [], cwd: '.', rootPackage: '@guling-test/srv', ...o });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A server that floods stdout / stderr, records its environment, and listens only after `delayMs`. */
const httpServer = (port: number, envFile: string, delayMs: number) => `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));
process.stdout.write('stdout-noise '.repeat(1000));
process.stderr.write('stderr-noise '.repeat(1000));
setTimeout(() => createServer((req, res) => { req.resume(); req.on('end', () => res.writeHead(200, { 'content-type': 'application/json', connection: 'close' }).end('{"ok":true}')); }).listen(${port}, '127.0.0.1'), ${delayMs});
`;

describe('AC3 data-init 的 HTTP 模式（规格 046）', () => {
  it('REQ-DP-009 data-init 在 HTTP 模式下丢弃服务器的标准输出与标准错误，等端口可连后才拨入隧道', async () => {
    const port = await freePort();
    const box = sandbox('');
    const envFile = join(box.root, 'env.json');
    writeFileSync(join(box.root, 'pkg/node_modules/@guling-test/srv/server/main.mjs'), httpServer(port, envFile, 600));
    const log: string[] = [];
    const tunnel = new Tunnel(box.sock, { maxIdle: 8, log: (e) => log.push(e), onAbuse: () => undefined });
    await tunnel.listen();
    closers.push(() => tunnel.close());
    const p = run(box.script, { GULING_LAUNCH: launch({ mode: 'http', port }), GULING_DS_FORWARDS: '[]', GULING_TUNNEL_IDLE: '3', GULING_CLAIMS_KEYS: '{}' });
    await sleep(350);
    // The server is not listening yet: no dial-in.
    expect(tunnel.idle).toBe(0);
    for (let i = 0; i < 40 && tunnel.idle < 3; i++) await sleep(50);
    expect(tunnel.idle).toBe(3);
    // One tunnel, one exchange, spliced to the server's loopback port.
    const s: Socket = await tunnel.take(1000);
    const answer = await new Promise<string>((resolve) => {
      let buf = '';
      s.on('data', (d: Buffer) => (buf += d.toString()));
      s.on('close', () => resolve(buf));
      s.write('POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}');
    });
    expect(answer.startsWith('HTTP/1.1 200 OK')).toBe(true);
    expect(answer).toContain('{"ok":true}');
    // Replaced after use.
    for (let i = 0; i < 40 && tunnel.idle < 3; i++) await sleep(25);
    expect(tunnel.idle).toBe(3);
    // Neither data-init nor the server wrote anything through it.
    expect(p.out).toEqual({ stdout: '', stderr: '' });
    expect(existsSync(envFile)).toBe(true);
  });

  it('REQ-DP-009 data-init 只把 GULING_CLAIMS_KEYS 交给服务器，未知模式与非法端口即退出', async () => {
    const port = await freePort();
    const box = sandbox('');
    const envFile = join(box.root, 'env.json');
    writeFileSync(join(box.root, 'pkg/node_modules/@guling-test/srv/server/main.mjs'), httpServer(port, envFile, 0));
    const tunnel = new Tunnel(box.sock, { maxIdle: 8, log: () => undefined, onAbuse: () => undefined });
    await tunnel.listen();
    closers.push(() => tunnel.close());
    run(box.script, { GULING_LAUNCH: launch({ mode: 'http', port }), GULING_DS_FORWARDS: '[]', GULING_TUNNEL_IDLE: '2', GULING_CLAIMS_KEYS: '{"k1":"x"}', GULING_OTHER: 'x', PGHOST: 'synth-pg.example.internal' }, '{"PGPASSWORD":"synthetic-pw-1"}');
    for (let i = 0; i < 40 && !existsSync(envFile); i++) await sleep(50);
    const env = JSON.parse(readFileSync(envFile, 'utf8')) as Record<string, string>;
    expect(Object.keys(env).filter((k) => k.startsWith('GULING_'))).toEqual(['GULING_CLAIMS_KEYS']);
    expect([env.PGHOST, env.PGPASSWORD]).toEqual(['synth-pg.example.internal', 'synthetic-pw-1']);
    // Unknown mode, a mode that is not a string, and ports out of range: exit 64 before anything starts.
    for (const bad of [{ mode: 'tcp', port }, { mode: null, port }, { mode: 'http', port: 80 }, { mode: 'http', port: 65536 }, { mode: 'http', port: String(port) }, { mode: 'http' }]) {
      const marker = join(box.root, 'started');
      const b2 = sandbox(`import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'x');`);
      const r = run(b2.script, { GULING_LAUNCH: launch(bad), GULING_DS_FORWARDS: '[]' });
      expect(await r.exit, JSON.stringify(bad)).toBe(64);
      expect(existsSync(marker)).toBe(false);
    }
    // stdio: no `mode` key, the server's stdout is the MCP channel (unchanged).
    const b3 = sandbox(`process.stdin.on('data', (d) => process.stdout.write(d)); process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith('GULING_'))) + '\\n');`);
    const s = run(b3.script, { GULING_LAUNCH: launch({}), GULING_DS_FORWARDS: '[]', GULING_CLAIMS_KEYS: '{}' });
    for (let i = 0; i < 40 && s.out.stdout === ''; i++) await sleep(50);
    expect(s.out.stdout.trim()).toBe('["GULING_CLAIMS_KEYS"]');
  });

  it('REQ-DP-009 服务器 15 秒内未监听即 data-init 以 72 退出', async () => {
    const port = await freePort();
    const box = sandbox('setInterval(() => undefined, 1000);');
    const tunnel = new Tunnel(box.sock, { maxIdle: 8, log: () => undefined, onAbuse: () => undefined });
    await tunnel.listen();
    closers.push(() => tunnel.close());
    const t0 = Date.now();
    const r = run(box.script, { GULING_LAUNCH: launch({ mode: 'http', port }), GULING_DS_FORWARDS: '[]' });
    expect(await r.exit).toBe(72);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(14_500);
    expect(tunnel.idle).toBe(0);
  }, 25_000);
});

