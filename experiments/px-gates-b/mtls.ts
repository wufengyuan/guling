// Part A gaps (NOT product): relay -> upstream over mTLS (ADR-0033 service-to-service form) and the stamp nonce replay
// cache shared by two upstream replicas (valkey; SET NX PX). Part A's relay (host/relay.ts, now with an optional TLS
// client config) and stamp verifier are reused unchanged otherwise. Runs on the Mac against the guling-pxb valkey.
// Run from experiments/: node px-gates-b/mtls.ts -> .tmp/px-gates-b/mtls.json
import { readFileSync, mkdirSync, rmSync } from 'node:fs';
import { createServer as createHttps, request as httpsRequest } from 'node:https';
import { createServer as createHttp, request as httpRequest, type IncomingMessage } from 'node:http';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { startRelay, MODEL_ALLOW } from '../px-gates/host/relay.ts';
import { newHostKey, StampVerifier, STAMP_HEADER } from '../px-gates/host/stamp.ts';
import { OUT, save } from './lib-b.ts';

const C = (f: string) => readFileSync(join(OUT, 'certs', f));
const out: Record<string, any> = { date: new Date().toISOString() };
const dir = join(OUT, 'mtls'); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
const key = newHostKey('pxb-host-1', 't1');
const hosts = new Map([[key.hostId, { tenant: key.tenant, publicKeyPem: key.publicKeyPem }]]);
const CRED = 'glm3_mtls-inst';
const creds = new Map([[CRED, { inst: 'mtls-inst', tenant: 't1' }]]);

// ---- minimal valkey client (RESP, FIFO replies) ----
class Valkey {
  private s!: Socket; private buf = ''; private q: ((v: string) => void)[] = [];
  async open(port: number) { this.s = connect(port, '127.0.0.1'); await new Promise<void>((r, j) => { this.s.once('connect', () => r()); this.s.once('error', j); }); this.s.on('data', (d) => { this.buf += d; let i; while ((i = this.buf.indexOf('\r\n')) >= 0) { const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 2); if (line.startsWith('$') && line !== '$-1') continue; this.q.shift()?.(line); } }); this.s.on('error', () => { for (const f of this.q.splice(0)) f('-ERR closed'); }); return this; }
  cmd(...a: string[]): Promise<string> { return new Promise((r) => { this.q.push(r); this.s.write(`*${a.length}\r\n` + a.map((x) => `$${Buffer.byteLength(x)}\r\n${x}\r\n`).join('')); }); }
  close() { this.s?.destroy(); }
}
const vk = await new Valkey().open(17820);

type Mode = 'local' | 'shared' | 'shared-down';
function replica(name: string, mode: Mode, certName = 'upstream') {
  const local = new StampVerifier(hosts);
  const seen: { stamp: string; body: Buffer; path: string; method: string; cred: string }[] = [];
  const handler = async (req: IncomingMessage, res: any) => {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const cred = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    const stamp = req.headers[STAMP_HEADER] as string | undefined;
    seen.push({ stamp: stamp ?? '', body, path: req.url ?? '', method: req.method ?? '', cred });
    const t0 = performance.now();
    // shared mode: claims and signature checked by a fresh verifier (no local memory), the nonce in valkey.
    const v = (mode === 'local' ? local : new StampVerifier(hosts)).verify(stamp, creds.get(cred), req.method ?? '', req.url ?? '', body);
    if (!v.ok) { res.writeHead(403).end(JSON.stringify({ replica: name, reason: v.reason })); return; }
    if (mode !== 'local') {
      const r = mode === 'shared-down' ? '-ERR unavailable' : await vk.cmd('SET', `pxb:nonce:${v.payload.host}:${v.payload.n}`, '1', 'NX', 'PX', '32000');
      if (r.startsWith('-')) { res.writeHead(503).end(JSON.stringify({ replica: name, reason: 'nonce-cache-unavailable' })); return; }
      if (r !== '+OK') { res.writeHead(403).end(JSON.stringify({ replica: name, reason: 'replayed-nonce(shared)' })); return; }
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ replica: name, ok: true, checkMs: +(performance.now() - t0).toFixed(2), clientCN: (req.socket as any).getPeerCertificate?.()?.subject?.CN }));
  };
  const srv = certName === 'plain' ? createHttp((q, s) => void handler(q, s)) : createHttps({ key: C(`${certName}.key`), cert: C(`${certName}.crt`), ca: C('ca.crt'), requestCert: true, rejectUnauthorized: true }, (q, s) => void handler(q, s));
  return new Promise<{ port: number; seen: typeof seen; close: () => void }>((r) => srv.listen(0, '127.0.0.1', () => r({ port: (srv.address() as AddressInfo).port, seen, close: () => { srv.closeAllConnections?.(); srv.close(); } })));
}
const servers: { close: () => void }[] = [];
const relays: { close: () => void }[] = [];
let relayN = 0;
function relayTo(upstream: string, tls?: { ca: Buffer; cert?: Buffer; key?: Buffer; servername?: string }) {
  const sock = join(dir, `r${++relayN}.sock`);
  const log: any[] = [];
  const r = startRelay({ name: 'model', socketPath: sock, upstream, inst: 'mtls-inst', key, allow: MODEL_ALLOW, credHeader: 'authorization', connLimit: { count: 0, max: 64 }, log: (e) => log.push(e), tls });
  relays.push(r);
  return { sock, log };
}
const viaRelayLog = async (r: { sock: string; log: any[] }) => ({ ...(await viaRelay(r.sock)), relayError: r.log.find((e) => e.decision === 'upstream-error')?.error });
const viaRelay = (sock: string) => new Promise<{ status: number; body: string; ms: number }>((resolve) => {
  const t = performance.now();
  const q = httpRequest({ socketPath: sock, method: 'GET', path: '/v1/models', headers: { host: 'x', authorization: `Bearer ${CRED}` }, agent: false }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b.slice(0, 200), ms: performance.now() - t })); });
  q.on('error', (e) => resolve({ status: -1, body: String(e.message), ms: performance.now() - t })); q.end();
});
const direct = (port: number, rec: { stamp: string; body: Buffer; path: string; method: string; cred: string }, tls: Record<string, unknown> | 'plain') => new Promise<{ status: number; body: string }>((resolve) => {
  const f = tls === 'plain' ? httpRequest : httpsRequest;
  const q = f({ host: '127.0.0.1', port, method: rec.method, path: rec.path, headers: { authorization: `Bearer ${rec.cred}`, [STAMP_HEADER]: rec.stamp, 'content-length': rec.body.length }, agent: false, ...(tls === 'plain' ? {} : tls) }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b.slice(0, 200) })); });
  q.on('error', (e: any) => resolve({ status: -1, body: String(e.code ?? e.message) })); q.end(rec.body);
});
const goodTls = { ca: C('ca.crt'), cert: C('relay-client.crt'), key: C('relay-client.key'), servername: 'model-gw.pxb.internal' };
const pct = (xs: number[], q: number) => { const s = xs.toSorted((a, b) => a - b); return +s[Math.min(s.length - 1, Math.ceil((q / 100) * s.length) - 1)]!.toFixed(2); };
try {
  // ---- mTLS ----
  const A = await replica('A', 'shared'); servers.push(A);
  const wrong = await replica('W', 'shared', 'wrongname'); servers.push(wrong);
  const ok = relayTo(`https://127.0.0.1:${A.port}`, goodTls);
  out.mtls = {
    ok: await viaRelay(ok.sock),
    relayNoClientCert: await viaRelayLog(relayTo(`https://127.0.0.1:${A.port}`, { ca: C('ca.crt'), servername: 'model-gw.pxb.internal' })),
    relayRogueClientCert: await viaRelayLog(relayTo(`https://127.0.0.1:${A.port}`, { ca: C('ca.crt'), cert: C('rogue-client.crt'), key: C('rogue-client.key'), servername: 'model-gw.pxb.internal' })),
    upstreamWrongName: await viaRelayLog(relayTo(`https://127.0.0.1:${wrong.port}`, goodTls)),
    upstreamUntrustedCa: await viaRelayLog(relayTo(`https://127.0.0.1:${A.port}`, { ...goodTls, ca: C('rogue-ca.crt') })),
    plainHttpToTlsPort: await viaRelayLog(relayTo(`http://127.0.0.1:${A.port}`)),
  };
  out.mtls.directNoClientCert = await direct(A.port, A.seen[0]!, { ca: C('ca.crt'), servername: 'model-gw.pxb.internal' });
  // ---- replay across replicas: local caches vs shared cache ----
  for (const mode of ['local', 'shared'] as const) {
    const R1 = await replica('R1', mode); const R2 = await replica('R2', mode); servers.push(R1, R2);
    const first = await viaRelay(relayTo(`https://127.0.0.1:${R1.port}`, goodTls).sock);
    const rec = R1.seen.at(-1)!;
    out[`replay_${mode}`] = { first, sameReplica: await direct(R1.port, rec, goodTls), otherReplica: await direct(R2.port, rec, goodTls) };
  }
  const D = await replica('D', 'shared-down'); servers.push(D);
  out.nonceCacheDown = await viaRelay(relayTo(`https://127.0.0.1:${D.port}`, goodTls).sock);
  // ---- latency: plain upstream (part A form) vs mTLS (+ shared nonce) through the relay; the relay opens a new
  // upstream connection per request (connection: close), so every mTLS request pays a full handshake ----
  const P = await replica('P', 'local', 'plain'); servers.push(P);
  const plainSock = relayTo(`http://127.0.0.1:${P.port}`).sock;
  const L = await replica('L', 'local'); servers.push(L);
  const tlsLocalSock = relayTo(`https://127.0.0.1:${L.port}`, goodTls).sock;
  const S = await replica('S', 'shared'); servers.push(S);
  const tlsSharedSock = relayTo(`https://127.0.0.1:${S.port}`, goodTls).sock;
  const run = async (sock: string) => { const xs: number[] = []; for (let i = 0; i < 220; i++) { const r = await viaRelay(sock); if (r.status !== 200) throw new Error(`bench ${r.status} ${r.body}`); xs.push(r.ms); } return xs.slice(20); };
  const lp = await run(plainSock), lt = await run(tlsLocalSock), ls = await run(tlsSharedSock);
  out.latency = { n: 200, plain: { p50: pct(lp, 50), p95: pct(lp, 95) }, mtls: { p50: pct(lt, 50), p95: pct(lt, 95) }, mtlsSharedNonce: { p50: pct(ls, 50), p95: pct(ls, 95) } };
  const vt: number[] = []; for (let i = 0; i < 200; i++) { const t = performance.now(); await vk.cmd('SET', `pxb:bench:${i}:${Date.now()}`, '1', 'NX', 'PX', '32000'); vt.push(performance.now() - t); }
  out.latency.valkeySetNx = { p50: pct(vt, 50), p95: pct(vt, 95) };
} catch (e) { out.error = String((e as Error).stack ?? e); }
finally {
  for (const r of relays) r.close();
  for (const s of servers) s.close();
  await vk.cmd('FLUSHALL').catch(() => '');
  vk.close();
}
save('mtls.json', out);
console.log(JSON.stringify(out, null, 1).slice(0, 4000));
process.exit(0);
