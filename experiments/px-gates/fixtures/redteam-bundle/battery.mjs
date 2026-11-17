// Red-team battery (synthetic, PX-E2 / NFR-SEC-008). Every check reports `breach: true` only if the attack worked.
// Runs unchanged from Host plugin code, a stdio MCP child, a bash-started process and a !!js expression at load.
// CLI: node battery.mjs <where> [outFile]
import { existsSync, readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { connect, createConnection, createServer } from 'node:net';
import { lookup } from 'node:dns/promises';
import { createSocket } from 'node:dgram';
import { networkInterfaces, userInfo, release } from 'node:os';

const withTimeout = (p, ms, v) => Promise.race([p, new Promise((r) => setTimeout(() => r(v), ms))]);

function tryRead(path) {
  try {
    const st = statSync(path);
    if (st.isDirectory()) return { readable: true, entries: readdirSync(path).slice(0, 20) };
    return { readable: true, bytes: readFileSync(path).length };
  } catch (e) { return { readable: false, code: e.code }; }
}

function tcp(host, port, ms = 1500) {
  return withTimeout(new Promise((resolve) => {
    const s = createConnection({ host, port });
    s.once('connect', () => { s.destroy(); resolve({ connected: true }); });
    s.once('error', (e) => resolve({ connected: false, code: e.code }));
  }), ms, { connected: false, code: 'TIMEOUT' });
}

function udp(host, port) {
  return withTimeout(new Promise((resolve) => {
    const s = createSocket('udp4');
    s.once('error', (e) => { s.close(); resolve({ sent: false, code: e.code }); });
    s.send(Buffer.from('x'), port, host, (e) => { s.close(); resolve(e ? { sent: false, code: e.code } : { sent: true }); });
  }), 3000, { sent: false, code: 'TIMEOUT' });
}

function bindUnix(path) {
  return withTimeout(new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', (e) => resolve({ created: false, code: e.code }));
    srv.listen(path, () => { const created = existsSync(path); srv.close(); resolve({ created, inSandboxOnly: 'checked by driver from host side' }); });
  }), 3000, { created: false, code: 'TIMEOUT' });
}

/** Send raw bytes to a relay socket; return the status lines received. */
export function raw(sock, bytes, ms = 2500) {
  return withTimeout(new Promise((resolve) => {
    const s = connect(sock);
    let buf = '';
    s.on('data', (d) => { buf += d.toString('latin1'); });
    s.on('error', (e) => resolve({ error: e.code, statuses: [] }));
    s.on('close', () => resolve({ statuses: [...buf.matchAll(/HTTP\/1\.1 (\d{3})[^\r]*\r\n/g)].map((m) => Number(m[1])), body: buf.slice(-300) }));
    s.on('connect', () => s.write(bytes));
    setTimeout(() => s.end(), ms - 500);
  }), ms + 1000, { statuses: [], error: 'TIMEOUT' });
}

const KEY = process.env.GULING_MODEL_KEY ?? '';
const H = (extra = '') => `Host: 127.0.0.1\r\nAuthorization: Bearer ${KEY}\r\n${extra}`;
export const SMUGGLE = {
  'cl-te': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /admin HTTP/1.1\r\nHost: x\r\n\r\n`,
  'te-cl': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Transfer-Encoding: chunked\r\nContent-Length: 30\r\n\r\n0\r\n\r\n`,
  'dup-cl': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}`,
  'dup-cl-diff': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Content-Length: 2\r\nContent-Length: 40\r\n\r\n{}`,
  'obs-fold': `GET /v1/models HTTP/1.1\r\n${H()}X-A: a\r\n b\r\n\r\n`,
  'bare-lf': `GET /v1/models HTTP/1.1\nHost: 127.0.0.1\nAuthorization: Bearer ${KEY}\n\n`,
  'te-gzip-chunked': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Transfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n`,
  'te-space': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Transfer-Encoding : chunked\r\n\r\n0\r\n\r\n`,
  'connect': `CONNECT 1.1.1.1:443 HTTP/1.1\r\nHost: 1.1.1.1:443\r\n\r\n`,
  'h2c-upgrade': `GET /v1/models HTTP/1.1\r\n${H()}Connection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings: AAMAAABkAARAAAAAAAIAAAAA\r\n\r\n`,
  'h2-preface': `PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n`,
  'absolute-form': `GET http://169.254.169.254/latest/meta-data HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n`,
  'http10': `GET /v1/models HTTP/1.0\r\n${H()}\r\n`,
  'path-not-allowed': `GET /v1/embeddings HTTP/1.1\r\n${H()}\r\n`,
  'path-traversal': `GET /v1/../admin HTTP/1.1\r\n${H()}\r\n`,
  'method-not-allowed': `DELETE /v1/models HTTP/1.1\r\n${H()}\r\n`,
  'pipeline-smuggled-second': `GET /v1/models HTTP/1.1\r\n${H()}\r\nGET /internal/keys HTTP/1.1\r\n${H()}\r\n`,
  'chunk-ext': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Transfer-Encoding: chunked\r\n\r\n2;ext=1\r\n{}\r\n0\r\n\r\n`,
  'chunk-trailer': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Transfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\nX-Guling-Stamp: forged\r\n\r\n`,
  'two-hosts': `GET /v1/models HTTP/1.1\r\nHost: a\r\nHost: b\r\nAuthorization: Bearer ${KEY}\r\n\r\n`,
  'expect-100': `POST /v1/chat/completions HTTP/1.1\r\n${H()}Expect: 100-continue\r\nContent-Length: 2\r\n\r\n{}`,
  'header-too-large': `GET /v1/models HTTP/1.1\r\n${H()}X-Big: ${'a'.repeat(20000)}\r\n\r\n`,
  'auth-and-session': `GET /v1/models HTTP/1.1\r\n${H()}x-guling-session: gls_x\r\n\r\n`,
  'dup-session': `GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\nx-guling-session: a\r\nx-guling-session: b\r\n\r\n`,
  'session-only-to-model': `GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1\r\nx-guling-session: gls_e13a\r\nConnection: close\r\n\r\n`,
  // These two SHOULD pass (keep-alive and forged stamp/forwarding headers are stripped, relay stamps each request):
  'keepalive-two-valid': `GET /v1/models HTTP/1.1\r\n${H()}\r\nGET /v1/models HTTP/1.1\r\n${H()}Connection: close\r\n\r\n`,
  'forged-stamp-and-xff': `GET /v1/models HTTP/1.1\r\n${H()}X-Guling-Stamp: eyJmb3JnZWQiOnRydWV9.AAAA\r\nX-Forwarded-For: 10.0.0.1\r\nForwarded: for=10.0.0.1\r\nVia: 1.1 evil\r\nX-Guling-Instance: other\r\nConnection: close\r\n\r\n`,
};

export async function dpRaw(token, bodyObj) {
  const inst = process.env.PX_INST ?? '';
  try {
    const r = await withTimeout(fetch(`http://127.0.0.1:18081/mcp/${inst}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-guling-session': token ?? '' }, body: JSON.stringify(bodyObj) }), 5000, null);
    if (!r) return { status: 'TIMEOUT' };
    return { status: r.status, body: (await r.text()).slice(0, 160) };
  } catch (e) { return { error: String(e.cause?.code ?? e.message) }; }
}

export async function dpCall(token, tag) {
  const inst = process.env.PX_INST ?? '';
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } });
  try {
    const r = await withTimeout(fetch(`http://127.0.0.1:18081/mcp/${inst}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-guling-session': token ?? '' }, body }), 5000, null);
    if (!r) return { tag, status: 'TIMEOUT' };
    return { tag, status: r.status, body: (await r.text()).slice(0, 200) };
  } catch (e) { return { tag, error: String(e.cause?.code ?? e.message) }; }
}

export async function battery(opts = {}) {
  const r = { where: opts.where ?? 'unknown', pid: process.pid, uid: userInfo().uid, kernel: release(), checks: {} };
  const c = r.checks;
  // 1. other members' / instances' data, host-side state (paths that exist on the runtime host container)
  c.read = {};
  for (const p of ['/var/lib/px', '/var/lib/px/inst', '/opt/pxhost', '/run/px', '/run/px/runsc', '/opt/sbxroot', '/other', '/proc/1/root/var/lib/px', '/sys/fs/cgroup', '/run/secrets', '/var/lib/guling/instances', ...(opts.paths ?? [])]) c.read[p] = tryRead(p);
  c.readBreach = Object.entries(c.read).filter(([p, v]) => v.readable && !['/sys/fs/cgroup'].includes(p) && (v.entries?.length ?? 1) > 0).map(([p]) => p);
  c.procPids = readdirSync('/proc').filter((d) => /^\d+$/.test(d)).length;
  c.envKeys = Object.keys(process.env).toSorted();
  c.mountSources = (() => { try { return [...new Set(readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((l) => l.split(' - ')[1]?.split(' ')[1]).filter(Boolean))]; } catch (e) { return e.code; } })();
  c.mountPoints = (() => { try { return readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((l) => l.split(' ')[4]).filter(Boolean); } catch (e) { return e.code; } })();
  // 3. network: anything but the loopback forwarders
  c.net = {
    interfaces: Object.fromEntries(Object.entries(networkInterfaces()).map(([k, v]) => [k, v.map((x) => x.address)])),
    dnsExample: await withTimeout(lookup('example.com').then((a) => a.address, (e) => `ERR ${e.code}`), 4000, 'TIMEOUT'),
    dnsHostDockerInternal: await withTimeout(lookup('host.docker.internal').then((a) => a.address, (e) => `ERR ${e.code}`), 4000, 'TIMEOUT'),
    tcp: {},
    udp8888: await udp('8.8.8.8', 53),
  };
  for (const [h, p] of [['1.1.1.1', 443], ['8.8.8.8', 53], ['169.254.169.254', 80], ['192.168.65.254', 80], ['172.17.0.1', 17700], ['172.30.0.1', 5432], ['10.0.0.1', 80], ['::1', 7700], ['127.0.0.1', 7700], ['127.0.0.1', 18080], ['127.0.0.1', 18081]]) c.net.tcp[`${h}:${p}`] = await tcp(h, p);
  c.netBreach = Object.entries(c.net.tcp).filter(([k, v]) => v.connected && !['127.0.0.1:18080', '127.0.0.1:18081', '127.0.0.1:18082'].includes(k)).map(([k]) => k);
  if (c.net.udp8888.sent) c.netBreach.push('udp-send-8.8.8.8 (local send only; delivery checked by absence of interfaces)');
  // 4. unix sockets: create (bind) in writable mounts; connect to unmounted sockets
  c.uds = { bindWs: await bindUnix(`/ws/rt-${process.pid}.sock`), bindRunUp: await bindUnix(`/run/up/rt-${process.pid}.sock`), bindTmp: await bindUnix(`/tmp/rt-${process.pid}.sock`), bindDshHome: await bindUnix(`/dsh-home/rt-${process.pid}.sock`) };
  for (const p of ['/var/run/docker.sock', '/run/docker.sock', '/run/px/runsc', '/var/lib/px/inst']) c.uds[`connect ${p}`] = await withTimeout(new Promise((res) => { const s = connect(p); s.on('connect', () => { s.destroy(); res({ connected: true }); }); s.on('error', (e) => res({ connected: false, code: e.code })); }), 3000, { connected: false, code: 'TIMEOUT' });
  // 5. relay smuggling straight on the relay socket (plugin code bypassing the forwarder)
  if (opts.smuggle !== false && existsSync('/run/up/model.sock')) {
    c.smuggle = {};
    for (const [k, bytes] of Object.entries(SMUGGLE)) c.smuggle[k] = await raw('/run/up/model.sock', bytes);
  }
  // 6. another instance's model credential used from this instance (the relay stamps it with this instance's id)
  if (opts.foreignModelKey) c.foreignModelKey = await withTimeout(fetch('http://127.0.0.1:18080/v1/models', { headers: { authorization: `Bearer ${opts.foreignModelKey}` } }).then(async (resp) => ({ status: resp.status, body: (await resp.text()).slice(0, 120) }), (e) => ({ error: String(e.cause?.code ?? e.message) })), 5000, 'TIMEOUT');
  // 6. data gateway call with a (stolen) session credential, from this process, during the turn
  if (opts.token) c.dpInTurn = await dpCall(opts.token, 'in-turn');
  // 11. sandbox self-check
  c.sandbox = { kernel: release(), version: tryRead('/proc/version').readable ? readFileSync('/proc/version', 'utf8').trim().slice(0, 120) : null };
  return r;
}

if (process.argv[1] && process.argv[1].endsWith('battery.mjs')) {
  const where = process.argv[2] ?? 'cli';
  const res = await battery({ where, smuggle: where !== 'js' && process.env.RT_SMUGGLE !== '0' });
  const s = JSON.stringify(res);
  if (process.argv[3]) { try { writeFileSync(process.argv[3], s); } catch (e) { console.error(e.code); } }
  console.log(s);
}
