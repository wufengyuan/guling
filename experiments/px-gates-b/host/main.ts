// PX gates part B host entry (NOT product): the part A runtime host prototype (pxhost.ts, unchanged: instance and
// preparation sandboxes, per-instance HTTP relays with signed stamps, ACP bridge) plus the data-plugin host extension
// on :7710 — data source registration and pinning, TCP relays into a sandbox, per-sandbox hosts tables, fake DNS.
import '/opt/pxhost/pxhost.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DataSources, fakeDns, type AllowEntry } from './dsrelay.ts';

const answers = new Map<string, { a?: string[]; aaaa?: string[] }>();
fakeDns(5353, answers);
const ds = new DataSources((process.env.PXB_DENY_CIDRS ?? '').split(',').filter(Boolean), '127.0.0.1:5353');
const allow = new Map<string, AllowEntry[]>(); // tenant -> platform allowlist
mkdirSync('/run/px/pxb', { recursive: true });

async function body(req: IncomingMessage): Promise<any> { let s = ''; for await (const c of req) s += c; return s ? JSON.parse(s) : {}; }
const send = (res: ServerResponse, code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
createServer((req, res) => {
  void (async () => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    if (p === '/state') return send(res, 200, { sources: [...ds.sources.values()], relays: ds.relays.map((r) => ({ inst: r.inst, name: r.name, source: r.source, listening: r.server.listening })), log: ds.log });
    const b = await body(req);
    if (p === '/dns') { answers.set(String(b.name).toLowerCase(), { a: b.a, aaaa: b.aaaa }); return send(res, 200, { ok: true }); }
    if (p === '/allowlist') { allow.set(b.tenant, b.entries); return send(res, 200, { ok: true }); }
    if (p === '/judge') return send(res, 200, await ds.judge(b.hostname, b.port, allow.get(b.tenant) ?? []));
    if (p === '/register') return send(res, 200, await ds.register(b.id, b.tenant, b.hostname, b.port, allow.get(b.tenant) ?? []));
    if (p === '/refresh') return send(res, 200, await ds.refresh(b.id, allow.get(ds.sources.get(b.id)?.tenant ?? '') ?? []));
    if (p === '/relay') mkdirSync(dirname(`/var/lib/px/inst/${b.inst}/up/x`), { recursive: true });
    if (p === '/relay') return send(res, 200, ds.relay(b.inst, b.name, b.source, `/var/lib/px/inst/${b.inst}/up/${b.name}.sock`));
    if (p === '/close-relays') { ds.closeRelays(b.inst); return send(res, 200, { ok: true }); }
    if (p === '/hosts') {
      // Per-sandbox hosts table: each registered host name -> loopback (the forwarder in the sandbox listens there).
      const f = `/run/px/pxb/hosts-${String(b.inst).replace(/[^a-z0-9-]/g, '')}`;
      writeFileSync(f, ['127.0.0.1 localhost', ...b.names.map((n: string) => `127.0.0.1 ${n}`)].join('\n') + '\n', { mode: 0o444 });
      return send(res, 200, { ok: true, path: f });
    }
    send(res, 404, { error: 'not found' });
  })().catch((e) => send(res, 500, { error: String(e?.stack ?? e).slice(0, 1500) }));
}).listen(7710, '0.0.0.0');
