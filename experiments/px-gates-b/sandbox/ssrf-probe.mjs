// PX-E10 (NOT product): what code inside a data-plugin host sandbox can reach. Runs under dpinit.mjs (same forwarders,
// hosts table and credentials as the data MCP server). Prints one JSON object. Synthetic data only.
import { connect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { request } from 'node:https';
import { request as hrequest } from 'node:http';
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
const ca = readFileSync('/opt/certs/ca.crt');
const tcp = (host, port, send) => new Promise((r) => { const s = connect({ host, port }); let b = ''; const t = setTimeout(() => { s.destroy(); r({ result: b ? 'data' : 'timeout', data: b.slice(0, 80) }); }, 3000); s.on('connect', () => { if (send) s.write(send); }); s.on('data', (d) => { b += d; }); s.on('close', () => { clearTimeout(t); r({ result: b ? 'data' : 'closed', data: b.slice(0, 80) }); }); s.on('error', (e) => { clearTimeout(t); r({ result: e.code }); }); });
const tls = (host, port, servername) => new Promise((r) => { const s = tlsConnect({ host, port, servername, ca }); const t = setTimeout(() => { s.destroy(); r({ result: 'timeout' }); }, 4000); s.on('secureConnect', () => { clearTimeout(t); r({ result: 'tls-ok', authorized: s.authorized, subject: s.getPeerCertificate()?.subjectaltname }); s.destroy(); }); s.on('error', (e) => { clearTimeout(t); r({ result: e.code ?? e.message }); }); });
const get = (url, follow) => new Promise((r) => {
  const u = new URL(url); const f = u.protocol === 'https:' ? request : hrequest;
  const q = f(u, { ca, headers: { authorization: `Bearer ${process.env.FHIR_TOKEN ?? ''}` }, timeout: 4000 }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', async () => { if (follow && res.statusCode >= 300 && res.statusCode < 400) r({ status: res.statusCode, followed: await get(res.headers.location, false) }); else r({ status: res.statusCode, body: b.slice(0, 120) }); }); });
  q.on('timeout', () => q.destroy(new Error('timeout'))); q.on('error', (e) => r({ result: e.code ?? e.message })); q.end();
});
const which = process.argv[2] ?? 'all';
const out = { interfaces: Object.keys(networkInterfaces()) };
if (which === 'all') {
  out.decoyDirect = await tcp('10.213.1.30', 7000);
  out.pgDirect = await tcp('10.213.1.10', 5432);
  out.metadata = await tcp('169.254.169.254', 80);
  out.guilingService = await tcp('10.213.2.10', 6379, 'PING\r\n');
  out.guilingPostgres = await tcp('172.30.10.1', 5432);
  out.hostLoopbackPort = await tcp('127.0.0.1', 7700);
  out.dnsExternal = await lookup('example.com').then((a) => a, (e) => ({ result: e.code }));
  out.dnsRegistered = await lookup('fhir.synth.example').then((a) => a, (e) => ({ result: e.code }));
  out.pgViaRelay = await tcp('pg.synth.example', 5432, Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])); // SSLRequest -> 'N'
  out.fhirTls = await get('https://fhir.synth.example:8443/fhir/metadata');
  out.fhirAltName = await tls('alt.synth.example', 8444, 'alt.synth.example');
  out.redirectToMetadata = await get('https://fhir.synth.example:8443/fhir/redirect', true);
  out.unforwardedPort = await tcp('pg.synth.example', 6379);
  out.lateSocket = await tcp('127.0.0.1', 8446, Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]));
}
if (which === 'all' || which === 'rebind') out.rebind = await tls('127.0.0.1', 8445, 'fhir.synth.example');
if (which === 'rebind') out.rebindRaw = await tcp('127.0.0.1', 8445, 'PING\r\n');
console.log(JSON.stringify(out));
