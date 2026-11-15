// Shared helpers for the 4.3a OpenBao / PostgreSQL / SeaweedFS experiments (spec 019 T001). Synthetic values only.
// Every secret (unseal key, root token, generated passwords) lives in .tmp/exp43a (gitignored, 0700) and is passed to
// containers over stdin, never on a command line.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const ROOT = resolve(import.meta.dirname, '../..');
export const WORK = resolve(ROOT, '.tmp/exp43a');
export const NET = 'exp43a';
export const SUB = '172.31.243';
export const BAO_IP = `${SUB}.73`;
export const PG_IP = `${SUB}.70`;
export const BAO = 'exp-bao';
export const PG = 'exp-pg';
export const IMAGES = {
  bao: 'openbao/openbao:2.4.4',
  pg: 'pgvector/pgvector:0.8.1-pg17',
  node: 'node:24.12-bookworm-slim',
  seaweed: 'chrislusf/seaweedfs:4.53@sha256:ccad23e18639c8b98cee17e7100b95830a06077b56d8e5b006d6dcf8ec5e94a0',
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
  const r = spawnSync('docker', args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

export function must(r: Run, what: string): Run {
  if (r.code !== 0) throw new Error(`${what}: exit ${r.code}: ${r.err.slice(0, 500)}`);
  return r;
}

/** Runs `bao <args>` in the OpenBao container against the in-container listener; stdin line 1 is the token. */
const BAO_SH = 'umask 077; d=$(mktemp -d); IFS= read -r t; printf %s "$t" > "$d/.vault-token"; HOME=$d BAO_ADDR=http://127.0.0.1:8201 bao "$@"; rc=$?; rm -rf "$d"; exit $rc';
export function bao(token: string, args: string[], payload = '', container = BAO): Run {
  return docker(['exec', '-i', container, 'sh', '-c', BAO_SH, 'sh', ...args], `${token}\n${payload}`);
}
export function baoJson<T = Record<string, unknown>>(token: string, args: string[], payload = '', container = BAO): T {
  let i = 0;
  while (i < args.length && /^[a-z]+$/.test(args[i]!)) i++;
  const r = must(bao(token, [...args.slice(0, i), '-format=json', ...args.slice(i)], payload, container), `bao ${args.slice(0, 2).join(' ')}`);
  return JSON.parse(r.out) as T;
}

export function secretsFile(name: string): string {
  return resolve(WORK, name);
}
export function saveSecret(name: string, value: string): void {
  ensureWork();
  writeFileSync(secretsFile(name), value, { mode: 0o600 });
}
export function readSecret(name: string): string {
  return readFileSync(secretsFile(name), 'utf8');
}
export function hasSecret(name: string): boolean {
  return existsSync(secretsFile(name));
}

export interface ApiCall {
  method: string;
  path: string;
  token?: string;
  body?: unknown;
  /** Override the TLS max version (to prove 1.2 is refused). */
  tlsMax?: 'TLSv1.2' | 'TLSv1.3';
  /** Use no CA (prove an unknown CA is refused). */
  noCa?: boolean;
}
export interface ApiReply {
  status: number;
  body: unknown;
  error?: string;
}

/** A Node client container at a fixed address on the experiment network, talking HTTPS to OpenBao with the PKI CA. */
const CLIENT_JS = `
import https from 'node:https';
import { readFileSync } from 'node:fs';
let input = '';
for await (const c of process.stdin) input += c;
const calls = JSON.parse(input);
const ca = readFileSync('/ca/ca.pem');
const out = [];
for (const c of calls) {
  out.push(await new Promise((resolve) => {
    const body = c.body === undefined ? undefined : JSON.stringify(c.body);
    const req = https.request({ host: process.env.BAO_IP, port: 8200, method: c.method, path: '/v1/' + c.path, ca: c.noCa ? undefined : ca,
      minVersion: 'TLSv1.2', maxVersion: c.tlsMax ?? 'TLSv1.3', timeout: 5000,
      headers: { ...(c.token ? { 'X-Vault-Token': c.token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) } }, (res) => {
      let t = ''; res.on('data', (d) => (t += d)); res.on('end', () => { let j; try { j = JSON.parse(t); } catch { j = t.slice(0, 300); } resolve({ status: res.statusCode, body: j }); });
    });
    req.on('error', (e) => resolve({ status: 0, body: null, error: e.code ?? e.message }));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (body) req.write(body);
    req.end();
  }));
}
process.stdout.write(JSON.stringify(out));
`;

export function clientName(octet: number): string {
  return `exp-client-${octet}`;
}
export function startClient(octet: number): void {
  if (docker(['inspect', clientName(octet)]).code === 0) return;
  must(docker(['run', '-d', '--name', clientName(octet), '--network', NET, '--ip', `${SUB}.${octet}`, '-e', `BAO_IP=${BAO_IP}`, '-v', `${WORK}:/ca:ro`, '-v', `${ROOT}/node_modules/.pnpm:/pnpm:ro`, '--entrypoint', 'sleep', IMAGES.node, 'infinity']), 'start client');
}
/** Runs the calls in order from the client at 172.31.243.<octet>. */
export function api(octet: number, calls: ApiCall[]): ApiReply[] {
  writeFileSync(resolve(WORK, 'client.mjs'), CLIENT_JS);
  const r = must(docker(['exec', '-i', clientName(octet), 'node', '/ca/client.mjs'], JSON.stringify(calls)), 'api');
  return JSON.parse(r.out) as ApiReply[];
}
export function api1(octet: number, call: ApiCall): ApiReply {
  return api(octet, [call])[0]!;
}
