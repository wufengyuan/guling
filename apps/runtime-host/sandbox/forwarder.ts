// Process 1 inside a personal instance sandbox (spec 039 design 4; from the PX prototype `sandbox/init.mjs`, without
// its PX_* switches). Holds no secret. Forwards 127.0.0.1:18080 → /run/up/model.sock and 127.0.0.1:18081 →
// /run/up/dp.sock, then starts DSH from `GULING_EXEC` (built by the launcher from the checked typed parameters) with
// stdio inherited (the sandbox stdio is the ACP channel) and forwards signals.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { connect, createServer } from 'node:net';

const FORWARDS: [number, string][] = [
  [18080, '/run/up/model.sock'],
  [18081, '/run/up/dp.sock'],
];
// Spec 043 AC2 / AC5: an authoring instance's relay directory also holds pkg.sock (its author view): 127.0.0.1:18082.
// The host process opens the relays before the sandbox starts; a personal instance has no pkg.sock and no such port.
if (existsSync('/run/up/pkg.sock')) FORWARDS.push([18082, '/run/up/pkg.sock']);

const exec = JSON.parse(process.env.GULING_EXEC ?? 'null') as { entry: string; args: string[] } | null;
if (exec === null || typeof exec.entry !== 'string' || !Array.isArray(exec.args)) {
  process.stderr.write('GULING_EXEC missing\n');
  process.exit(64);
}
await Promise.all(
  FORWARDS.map(
    ([port, sock]) =>
      new Promise<void>((resolve, reject) => {
        const server = createServer((c) => {
          const u = connect(sock);
          c.pipe(u);
          u.pipe(c);
          c.on('error', () => u.destroy());
          u.on('error', () => c.destroy());
        });
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve());
      }),
  ),
);
// Spec 051: the app tunnel. The host process listens on /run/up/app.sock; this side dials out and keeps up to
// APP_IDLE idle connections. The host writes one HTTP/1.1 request (Connection: close) on an idle connection; on its
// first byte the connection is piped to the kernel's web server on the sandbox loopback (plugin Host routes) and a
// replacement is dialled. Nothing here parses or logs the bytes.
const APP_SOCK = '/run/up/app.sock';
const APP_PORT = 18090;
const APP_IDLE = 4;
if (existsSync(APP_SOCK)) {
  let idle = 0;
  let backoff = 0;
  const dial = (): void => {
    if (idle >= APP_IDLE) return;
    idle++;
    const up = connect(APP_SOCK);
    let used = false;
    const release = () => {
      if (used) return;
      used = true;
      idle--;
    };
    up.once('connect', () => (backoff = 0));
    up.once('data', (first: Buffer) => {
      release();
      dial();
      const local = connect(APP_PORT, '127.0.0.1');
      local.write(first);
      up.pipe(local);
      local.pipe(up);
      local.on('error', () => up.destroy());
    });
    up.on('error', () => undefined);
    up.once('close', () => {
      const wasIdle = !used;
      release();
      // An idle connection closed by the host (or a failed dial): dial again after a growing pause.
      if (wasIdle) setTimeout(dial, (backoff = Math.min(backoff * 2 + 100, 5_000))).unref();
    });
  };
  for (let i = 0; i < APP_IDLE; i++) dial();
}

const env = { ...process.env };
delete env.GULING_EXEC;
// The working directory is the launch directory the launcher set in the OCI spec (kernel review 2).
const child = spawn(exec.entry, exec.args, { stdio: 'inherit', cwd: process.cwd(), env });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 : 1)));
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => child.kill(s));
