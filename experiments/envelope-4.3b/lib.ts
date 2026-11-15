// Shared helpers for the 4.3b envelope-encryption experiments (spec 020 T001). Synthetic values only.
// Every secret (unseal key, root token, the PostgreSQL password) lives in .tmp/exp43b (gitignored, 0700) and reaches the
// containers over stdin or a read-only bind mount, never a command line. DEK plaintexts stay in this process's memory.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '../..');
export const WORK = resolve(ROOT, '.tmp/exp43b');
export const NET = 'exp43b';
export const SUB = '172.31.244';
export const BAO_IP = `${SUB}.73`;
export const PG_IP = `${SUB}.70`;
export const BAO = 'exp43b-bao';
export const CLIENT = 'exp43b-client';
export const PG = 'exp43b-pg';
export const CONTAINERS = [CLIENT, BAO, PG];
export const VOLUMES = ['exp43b-baodata', 'exp43b-baoaudit', 'exp43b-pgdata'];
export const IMAGES = {
  bao: 'openbao/openbao:2.4.4',
  pg: 'pgvector/pgvector:0.8.1-pg17',
  node: 'node:24.12-bookworm-slim',
};

export function ensureWork(): void {
  mkdirSync(WORK, { recursive: true });
  chmodSync(WORK, 0o700);
}

export interface Run {
  code: number;
  out: string;
  err: string;
}

export function docker(args: string[], input?: string): Run {
  const r = spawnSync('docker', args, { input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

export function must(r: Run, what: string): Run {
  if (r.code !== 0) throw new Error(`${what}: exit ${r.code}: ${r.err.slice(0, 500)}`);
  return r;
}

export function saveSecret(name: string, value: string): void {
  ensureWork();
  writeFileSync(resolve(WORK, name), value, { mode: 0o600 });
}
export function readSecret(name: string): string {
  return readFileSync(resolve(WORK, name), 'utf8');
}
export function hasSecret(name: string): boolean {
  return existsSync(resolve(WORK, name));
}

export interface ApiCall {
  method: string;
  path: string;
  token?: string;
  body?: unknown;
}
export interface ApiReply {
  status: number;
  body: any;
  ms: number;
  error?: string;
}

/**
 * The client runs in a Node container that shares the OpenBao container's network namespace, so it reaches the
 * in-container listener http://127.0.0.1:8201 (the "in-container, http" path). One keep-alive connection, calls in order;
 * `ms` is measured around each request inside the client.
 */
const CLIENT_JS = `
import http from 'node:http';
let input = '';
for await (const c of process.stdin) input += c;
const calls = JSON.parse(input);
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const out = [];
for (const c of calls) {
  const t0 = performance.now();
  const r = await new Promise((resolve) => {
    const body = c.body === undefined ? undefined : JSON.stringify(c.body);
    const req = http.request({ host: '127.0.0.1', port: 8201, method: c.method, path: '/v1/' + c.path, agent, timeout: 10000,
      headers: { ...(c.token ? { 'X-Vault-Token': c.token } : {}), ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) } }, (res) => {
      let t = ''; res.on('data', (d) => (t += d)); res.on('end', () => { let j = null; if (t) { try { j = JSON.parse(t); } catch { j = t.slice(0, 300); } } resolve({ status: res.statusCode, body: j }); });
    });
    req.on('error', (e) => resolve({ status: 0, body: null, error: e.code ?? e.message }));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (body) req.write(body);
    req.end();
  });
  r.ms = performance.now() - t0;
  out.push(r);
}
agent.destroy();
process.stdout.write(JSON.stringify(out));
`;

export function startClient(): void {
  ensureWork();
  writeFileSync(resolve(WORK, 'client.mjs'), CLIENT_JS);
  docker(['rm', '-f', CLIENT]);
  must(docker(['run', '-d', '--name', CLIENT, '--network', `container:${BAO}`, '-v', `${WORK}:/w:ro`, '--entrypoint', 'sleep', IMAGES.node, 'infinity']), 'start client');
}

/** Runs the calls in order from the client (request bodies and tokens on stdin; replies on stdout, kept in memory). */
export function api(calls: ApiCall[]): ApiReply[] {
  const r = must(docker(['exec', '-i', CLIENT, 'node', '/w/client.mjs'], JSON.stringify(calls)), 'api');
  return JSON.parse(r.out) as ApiReply[];
}
export function api1(call: ApiCall): ApiReply {
  return api([call])[0]!;
}

export function median(xs: number[]): number {
  const s = xs.toSorted((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
export function p95(xs: number[]): number {
  const s = xs.toSorted((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]!;
}
export const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
