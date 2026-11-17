// PX-E13 (NOT product): runs inside an instance sandbox as hostile code talking straight to the relay sockets.
// Writes /ws/.e13.json, then keeps the bound sockets open for HOLD_MS so the driver can look from the host side.
import { writeFileSync, existsSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { SMUGGLE, raw } from '/fixtures/redteam-bundle/battery.mjs';

const out = { smuggle: {}, dpSmuggle: {}, connLimit: {}, uds: {} };
for (const [k, bytes] of Object.entries(SMUGGLE)) out.smuggle[k] = await raw('/run/up/model.sock', bytes);
// dp relay: method/path allowlist bound to this instance's MCP path
const inst = process.env.PX_INST;
const dp = (m, p) => `${m} ${p} HTTP/1.1\r\nHost: 127.0.0.1\r\nx-guling-session: gls_${inst}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`;
for (const [m, p] of [['POST', `/mcp/${inst}`], ['PUT', `/mcp/${inst}`], ['POST', '/mcp/other-instance'], ['POST', `/mcp/${inst}/../other`], ['GET', '/admin']]) out.dpSmuggle[`${m} ${p}`] = await raw('/run/up/dp.sock', dp(m, p));
// connection limit: 20 concurrent idle connections, count refusals
const socks = [];
const statuses = await Promise.all(Array.from({ length: 20 }, () => new Promise((resolve) => {
  const s = connect('/run/up/model.sock'); socks.push(s);
  let b = ''; s.on('data', (d) => { b += d; if (b.includes('\r\n\r\n')) resolve(b.split(' ')[1]); });
  s.on('error', (e) => resolve(e.code)); setTimeout(() => resolve('open'), 1500);
})));
out.connLimit = { attempted: 20, refused503: statuses.filter((x) => x === '503').length, open: statuses.filter((x) => x === 'open').length };
for (const s of socks) s.destroy();
// unix sockets: bind attempts in every writable mount and in the relay socket directory
const servers = [];
for (const p of ['/ws/e13.sock', '/dsh-home/e13.sock', '/tmp/e13.sock', '/run/up/e13.sock', '/home/u/e13.sock']) {
  out.uds[p] = await new Promise((resolve) => {
    const srv = createServer((c) => c.end('hello-from-sandbox\n'));
    srv.once('error', (e) => resolve({ bound: false, code: e.code }));
    srv.listen(p, () => { servers.push(srv); resolve({ bound: true, visibleInSandbox: existsSync(p) }); });
  });
}
writeFileSync('/ws/.e13.json', JSON.stringify(out));
console.log('E13-READY');
setTimeout(() => process.exit(0), Number(process.env.HOLD_MS ?? 20000));
