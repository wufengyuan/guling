// Runner self-check probe (spec 038 design 3, startup step 5). Runs in a sandbox built from the same OCI spec as a
// plugin call, only with this script instead of the plugin bootstrap (and without the permission model, because it
// lists `/`). Reports what it sees; the runner judges. Waits for stdin EOF first so the runner can read the
// per-sandbox cgroup while the sandbox is alive.
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';

for await (const _ of process.stdin) {
  // drain
}

const writeError = (dir: string): string => {
  try {
    writeFileSync(`${dir}/.probe-write`, 'x');
    return 'writable';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? 'error';
  }
};

const FORBIDDEN = ['/run/secrets', '/run/plugin', '/run/plugin/calls', '/run/plugin/runsc', '/app', '/opt/plugin-sandbox', '/usr/local/bin/runsc', '/opt/app/node_modules/@guling/mcp-kit/src'];

process.stdout.write(`${JSON.stringify({
  uid: process.getuid?.(),
  gid: process.getgid?.(),
  interfaces: Object.keys(networkInterfaces()).toSorted(),
  root: readdirSync('/').toSorted(),
  writes: Object.fromEntries(['/', '/tmp', '/dev/shm', '/dev', '/plugin', '/opt/app', '/opt/app/compile-cache'].map((d) => [d, writeError(d)])),
  present: FORBIDDEN.filter((p) => existsSync(p)),
})}\n`);
