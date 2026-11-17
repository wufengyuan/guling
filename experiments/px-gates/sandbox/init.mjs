// PX gates (NOT product): process 1 inside an instance sandbox. Holds no secret. Forwards loopback ports to the relay
// sockets mounted at /run/up (ADR-0044 "沙箱内一个转发器把回环端口接到套接字"), then execs DSH over stdio.
// Env: PX_FWD="model=18080,dp=18081,pkg=18082" (only sockets that exist are forwarded), PX_DSH_ARGS (JSON array,
// optional; default ACP profile + every /run/guling/patch-*.yml as --patch), PX_CWD (optional).
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { connect, createServer } from 'node:net';

const DSH = '/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js';
const ports = Object.fromEntries((process.env.PX_FWD ?? 'model=18080,dp=18081,pkg=18082').split(',').map((kv) => kv.split('=')));
let pending = 0;
const ready = new Promise((resolve) => {
  for (const [name, port] of Object.entries(ports)) {
    const sock = `/run/up/${name}.sock`;
    if (!existsSync(sock)) continue;
    pending++;
    createServer((c) => {
      const u = connect(sock);
      c.pipe(u); u.pipe(c);
      c.on('error', () => u.destroy()); u.on('error', () => c.destroy());
    }).listen(Number(port), '127.0.0.1', () => { if (--pending === 0) resolve(); });
  }
  if (pending === 0) resolve();
});
await ready;
const patchDir = process.env.PX_PATCH_DIR ?? '/run/guling';
const patches = existsSync(patchDir) ? readdirSync(patchDir).filter((f) => /^patch-\d+\.yml$/.test(f)).toSorted((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0])) : [];
const args = process.env.PX_DSH_ARGS ? JSON.parse(process.env.PX_DSH_ARGS) : ['--profile', 'acp', ...patches.flatMap((f) => ['--patch', `${patchDir}/${f}`])];
// PX_EXEC (JSON array): run this command instead of DSH (forwarders still up), e.g. probes and benchmarks.
const cmd = process.env.PX_EXEC ? JSON.parse(process.env.PX_EXEC) : [process.execPath, DSH, ...args];
const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', cwd: process.env.PX_CWD ?? '/launch' });
child.on('exit', (code, sig) => process.exit(code ?? (sig ? 128 : 1)));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => child.kill(s));
