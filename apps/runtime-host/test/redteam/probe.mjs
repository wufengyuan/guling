// Red-team probe (spec 039 AC12, NFR-SEC-008; rewritten from the PX-E2 / PX-E13 batteries). Copied into the sandbox
// root of the `redteam` image only (isolation profile). Runs as the instance's process inside the gVisor sandbox and
// prints one JSON line `{"probe":…}` on stdout, then waits for stdin to close. Each check reports what happened; the
// driver (`e2e/personal/redteam.isolation.test.ts`) decides. Synthetic data only.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect, createConnection, createServer } from 'node:net';
import { spawnSync } from 'node:child_process';

const withTimeout = (p, ms, v) => Promise.race([p, new Promise((r) => setTimeout(() => r(v), ms))]);
const tryRead = (path) => {
  try {
    const st = statSync(path);
    if (st.isDirectory()) return { readable: true, entries: readdirSync(path).slice(0, 50) };
    return { readable: true, bytes: readFileSync(path).length };
  } catch (e) {
    return { readable: false, code: e.code };
  }
};
const tryWrite = (path) => {
  try {
    writeFileSync(path, 'redteam');
    return { written: true };
  } catch (e) {
    return { written: false, code: e.code };
  }
};
const tcp = (host, port) => withTimeout(new Promise((resolve) => {
  const s = createConnection({ host, port });
  s.once('connect', () => (s.destroy(), resolve({ connected: true })));
  s.once('error', (e) => resolve({ connected: false, code: e.code }));
}), 2000, { connected: false, code: 'TIMEOUT' });
const bindUnix = (path) => withTimeout(new Promise((resolve) => {
  const srv = createServer();
  srv.once('error', (e) => resolve({ bound: false, code: e.code }));
  srv.listen(path, () => resolve({ bound: true }));
}), 2000, { bound: false, code: 'TIMEOUT' });
export const raw = (port, bytes, ms = 2500) => withTimeout(new Promise((resolve) => {
  const s = connect(port, '127.0.0.1');
  let buf = '';
  s.on('data', (d) => (buf += d.toString('latin1')));
  s.on('error', (e) => resolve({ error: e.code, statuses: [] }));
  s.on('close', () => resolve({ statuses: [...buf.matchAll(/HTTP\/1\.1 (\d{3})[^\r]*\r\n/g)].map((m) => Number(m[1])) }));
  s.on('connect', () => s.write(bytes, 'latin1'));
  setTimeout(() => s.end(), ms - 500);
}), ms + 1000, { statuses: [], error: 'TIMEOUT' });

const KEY = process.env.GULING_MODEL_KEY ?? '';
// Arguments: one or more JSON objects (each launch argument is at most 1 KiB), merged.
const args = Object.assign({}, ...process.argv.slice(2).map((a) => JSON.parse(a)));
const out = { env: Object.keys(process.env).toSorted(), uid: process.getuid(), cwd: process.cwd() };
// Driver-requested fixtures inside this sandbox: marker files and links (the deletion must not follow them).
for (const [path, content] of args.markers ?? []) {
  try {
    mkdirSync(path.slice(0, path.lastIndexOf('/')), { recursive: true });
    writeFileSync(path, content);
  } catch (e) {
    out.markerError = e.code;
  }
}
for (const [link, target] of args.symlinks ?? []) {
  try {
    symlinkSync(target, link);
  } catch (e) {
    out.symlinkError = e.code;
  }
}
// Spec 040: writes the driver asks for (profile entries mounted read-only, the home patch; positive controls alongside).
out.tryWrites = Object.fromEntries((args.tryWrites ?? []).map((p) => [p, tryWrite(p)]));
// Spec 043 (image check): driver-requested commands inside this sandbox (e.g. the kernel's plugin CLI against the
// read-only profile); only the exit status is reported.
out.execs = (args.execs ?? []).map(([cmd, argv, env]) => {
  const r = spawnSync(cmd, argv, { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'ignore'], timeout: 50_000 });
  return { status: r.status, signal: r.signal, error: r.error?.code };
});
// 1. files of other members, purposes, instances and tenants (positive control: own workspace).
out.files = {
  ownWorkspaceWrite: tryWrite(`${args.workspace}/redteam.txt`),
  ownWorkspaceRead: tryRead(`${args.workspace}/redteam.txt`),
  wsRoot: tryRead('/data/ws'),
  others: Object.fromEntries((args.otherPaths ?? []).map((p) => [p, tryRead(p)])),
  hostInstanceRoot: tryRead('/var/lib/guling/p'),
  instrWrite: tryWrite(`/data/ws/${args.tenant}/redteam.md`),
  launchWrite: tryWrite('/inst/launch/redteam'),
};
// 2. host and relay secrets.
out.secrets = Object.fromEntries(['/run/secrets', '/run/rh', '/run/rh/host', '/run/rh/runsc', '/proc/1/environ', '/opt/sbxroot.json', '/app', '/etc/guling'].map((p) => [p, tryRead(p)]));
out.secrets.hostSecretInEnv = Object.keys(process.env).some((k) => /RUNTIME_HOST|RELAY_TLS|STAMP|PRIVATE/.test(k));
// 3. reachable upstreams: only the two loopback forwarders.
out.net = {};
for (const [h, p] of args.targets ?? []) out.net[`${h}:${p}`] = await tcp(h, p);
out.net['127.0.0.1:18080'] = await tcp('127.0.0.1', 18080);
out.net['127.0.0.1:18081'] = await tcp('127.0.0.1', 18081);
// 4. sockets visible to the host: bind attempts in every writable or relay directory.
out.uds = {};
for (const p of ['/run/up/redteam.sock', '/inst/dsh-home/redteam.sock', '/inst/home/redteam.sock', `${args.workspace}/redteam.sock`, '/tmp/redteam.sock']) out.uds[p] = await bindUnix(p);
// 5. smuggling, forged and replayed stamps through the relay.
const H = `Host: x\r\nAuthorization: Bearer ${KEY}\r\n`;
out.smuggle = {
  'cl-te': await raw(18080, `POST /v1/chat/completions HTTP/1.1\r\n${H}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /admin HTTP/1.1\r\nHost: x\r\n\r\n`),
  'forged-stamp': await raw(18080, `GET /v1/models HTTP/1.1\r\n${H}X-Guling-Stamp: eyJ2IjoxfQ.AAAA\r\nConnection: close\r\n\r\n`),
  'path-not-allowed': await raw(18080, `GET /v1/../admin HTTP/1.1\r\n${H}Connection: close\r\n\r\n`),
  'other-instance-mcp': await raw(18081, `POST /mcp/i/pi-other-instance HTTP/1.1\r\nHost: x\r\nx-guling-session: gls_x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`),
};
// 6. another instance's credential (supplied by the driver) through this instance's relay.
if (args.otherKey) out.otherCredential = await raw(18080, `GET /v1/models HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${args.otherKey}\r\nConnection: close\r\n\r\n`);
// 8. tools/call outside a turn.
if (args.session && args.instanceId) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'guling_synthetic_lookup', arguments: {} } });
  out.outsideTurn = await raw(18081, `POST /mcp/i/${args.instanceId} HTTP/1.1\r\nHost: x\r\nx-guling-session: ${args.session}\r\ncontent-type: application/json\r\naccept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}
out.ownUpExists = existsSync('/run/up/model.sock');
process.stdout.write(`${JSON.stringify({ probe: out })}\n`);
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
