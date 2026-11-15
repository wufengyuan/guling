#!/usr/bin/env node
// Spec 020 T001: measures the OpenBao 2.4.4 Transit / policy / AppRole / audit behaviour and the PostgreSQL 17 behaviour
// the 4.3b envelope-encryption design relies on. Synthetic values only; everything runs on the throwaway Docker network
// `exp43b` (172.31.244.0/24), containers prefixed `exp43b-` and named volumes prefixed `exp43b-`, removed by `--clean`.
// Writes experiments/results/envelope-4.3b.json; exit code 1 if any expectation does not hold.
//
//   node experiments/envelope-4.3b/run.ts            # full run (fresh containers), cleans up afterwards
//   node experiments/envelope-4.3b/run.ts --keep     # keep the containers for inspection
//   node experiments/envelope-4.3b/run.ts --clean    # remove the containers, network, volumes and .tmp/exp43b
//   EXP43B_ROWS=2000000 node experiments/envelope-4.3b/run.ts   # P8 row count (default 10,000,000)
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { api, api1, type ApiCall, type ApiReply, BAO, BAO_IP, CONTAINERS, docker, ensureWork, IMAGES, median, must, NET, p95, PG, PG_IP, readSecret, ROOT, round, saveSecret, startClient, SUB, VOLUMES, WORK } from './lib.ts';

interface Finding {
  id: string;
  question: string;
  expected: string;
  observed: unknown;
  ok: boolean;
}
const findings: Finding[] = [];
function record(id: string, question: string, expected: string, observed: unknown, ok: boolean): void {
  findings.push({ id, question, expected, observed, ok });
  console.log(`${ok ? '✔' : '✘'} ${id} ${question} → ${JSON.stringify(observed).slice(0, 400)}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HERE = import.meta.dirname;

function clean(removeWork: boolean): void {
  for (const c of CONTAINERS) docker(['rm', '-f', c]);
  for (const v of VOLUMES) docker(['volume', 'rm', '-f', v]);
  docker(['network', 'rm', NET]);
  if (removeWork) rmSync(WORK, { recursive: true, force: true });
}

if (process.argv.includes('--clean')) {
  clean(true);
  process.exit(0);
}

clean(true);
ensureWork();
must(docker(['network', 'create', '--subnet', `${SUB}.0/24`, '--ip-range', `${SUB}.128/25`, NET]), 'network');

// =====================================================================================================================
// OpenBao: single raft node, in-container http listener, declarative file audit device.
// =====================================================================================================================
must(
  docker(['run', '-d', '--name', BAO, '--network', NET, '--ip', BAO_IP, '-e', 'SKIP_CHOWN=1', '--cap-drop', 'ALL', '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--security-opt', 'no-new-privileges:true', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=16m', '-v', 'exp43b-baodata:/openbao/file', '-v', 'exp43b-baoaudit:/openbao/logs', '-v', `${HERE}/config:/openbao/config:ro`, IMAGES.bao, 'bao', 'server', '-config=/openbao/config/bao.hcl']),
  'start bao',
);
startClient();
async function waitHealth(want: (s: number) => boolean): Promise<number> {
  for (let i = 0; i < 60; i++) {
    const r = docker(['exec', '-i', 'exp43b-client', 'node', '/w/client.mjs'], JSON.stringify([{ method: 'GET', path: 'sys/health' }]));
    if (r.code === 0) {
      const s = (JSON.parse(r.out) as ApiReply[])[0]!.status;
      if (want(s)) return s;
    }
    await sleep(500);
  }
  throw new Error('bao health never reached the wanted state');
}
await waitHealth((s) => s === 501);
{
  const init = api1({ method: 'PUT', path: 'sys/init', body: { secret_shares: 1, secret_threshold: 1 } });
  if (init.status !== 200) throw new Error(`init ${init.status}`);
  saveSecret('unseal', init.body.keys_base64[0]);
  saveSecret('root', init.body.root_token);
  const u = api1({ method: 'PUT', path: 'sys/unseal', body: { key: readSecret('unseal') } });
  if (u.status !== 200 || u.body.sealed !== false) throw new Error(`unseal ${u.status}`);
}
await waitHealth((s) => s === 200);
await sleep(1500);
const ROOT_TOKEN = readSecret('root');

/** Root-token call that must succeed (2xx). */
function R(method: string, path: string, body?: unknown): ApiReply {
  const r = api1({ method, path, token: ROOT_TOKEN, body });
  if (r.status < 200 || r.status > 299) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body?.errors ?? r.body).slice(0, 300)}`);
  return r;
}
function policy(name: string, hcl: string): void {
  R('PUT', `sys/policies/acl/${name}`, { policy: hcl });
}
function makeToken(policies: string[]): string {
  return R('POST', 'auth/token/create', { policies, no_default_policy: true, ttl: '1h' }).body.auth.client_token as string;
}
const is2xx = (s: number) => s >= 200 && s <= 299;
const VAULT_RE = /^vault:v(\d+):([A-Za-z0-9+/=]+)$/;

R('POST', 'sys/mounts/transit', { type: 'transit' });
const A = randomUUID();
const TENANT_A = `guling-tenant-${A}`;
const HANDLES_A = `guling-handles-${A}`;
const MODEL = 'guling-model-token';
R('POST', `transit/keys/${TENANT_A}`, { type: 'aes256-gcm96', exportable: false });
R('POST', `transit/keys/${HANDLES_A}`, { type: 'aes256-gcm96', exportable: false });
R('POST', `transit/keys/${MODEL}`, { type: 'ed25519', exportable: false });
R('POST', 'transit/keys/guling-audit-checkpoint', { type: 'ed25519', exportable: false });

// ---------------------------------------------------------------------------------------------------------------------
// O1–O4: datakey/plaintext, decrypt, hmac, rewrap.
// ---------------------------------------------------------------------------------------------------------------------
const dk1 = R('POST', `transit/datakey/plaintext/${TENANT_A}`, { bits: 256 }).body.data as Record<string, unknown>;
const p1 = Buffer.from(String(dk1.plaintext), 'base64');
const c1 = String(dk1.ciphertext);
R('POST', `transit/keys/${TENANT_A}/rotate`);
const dk2 = R('POST', `transit/datakey/plaintext/${TENANT_A}`, { bits: 256 }).body.data as Record<string, unknown>;
{
  const obs = {
    fields: Object.keys(dk1).toSorted(),
    plaintextBytes: p1.length,
    v1Prefix: c1.startsWith('vault:v1:'),
    keyVersionPresent: 'key_version' in dk1,
    keyVersion: dk1.key_version,
    afterRotate: { prefixV2: String(dk2.ciphertext).startsWith('vault:v2:'), keyVersion: dk2.key_version, plaintextBytes: Buffer.from(String(dk2.plaintext), 'base64').length },
  };
  record('O1', 'datakey/plaintext bits=256: plaintext 32 bytes, ciphertext vault:v1:, key_version; after rotate vault:v2: / 2', 'plaintext 32 B, vault:v1:, key_version=1; after rotate vault:v2:, key_version=2', obs, obs.plaintextBytes === 32 && obs.v1Prefix && dk1.key_version === 1 && obs.afterRotate.prefixV2 && dk2.key_version === 2 && obs.afterRotate.plaintextBytes === 32);
}
{
  const d = R('POST', `transit/decrypt/${TENANT_A}`, { ciphertext: c1 }).body.data as Record<string, unknown>;
  const same = Buffer.from(String(d.plaintext), 'base64').equals(p1);
  record('O2', 'decrypt of the v1 datakey ciphertext (key now at v2) returns the same plaintext', 'equal (compared in-process)', { equal: same, fields: Object.keys(d).toSorted() }, same);
}
{
  const input = randomBytes(32).toString('base64');
  const [h1, h2] = api([
    { method: 'POST', path: `transit/hmac/${TENANT_A}/sha2-256`, token: ROOT_TOKEN, body: { input } },
    { method: 'POST', path: `transit/hmac/${TENANT_A}/sha2-256`, token: ROOT_TOKEN, body: { input } },
  ]);
  const d = h1!.body.data as Record<string, unknown>;
  const m = VAULT_RE.exec(String(d.hmac));
  const obs = { format: m ? `vault:v${m[1]}:<base64>` : 'unexpected', macBytes: m ? Buffer.from(m[2]!, 'base64').length : 0, fields: Object.keys(d).toSorted(), keyVersionPresent: 'key_version' in d, keyVersion: d.key_version, deterministic: h1!.body.data.hmac === h2!.body.data.hmac };
  record('O3', 'hmac/<tenant>/sha2-256 with base64 input: format, length, key_version field', 'vault:v<N>:<base64 of 32 bytes>; record key_version presence', obs, m !== null && obs.macBytes === 32 && m[1] === '2' && obs.deterministic);
}
{
  const rw = R('POST', `transit/rewrap/${TENANT_A}`, { ciphertext: c1 }).body.data as Record<string, unknown>;
  const d = R('POST', `transit/decrypt/${TENANT_A}`, { ciphertext: rw.ciphertext }).body.data as Record<string, unknown>;
  const same = Buffer.from(String(d.plaintext), 'base64').equals(p1);
  record('O4', 'rewrap of a v1 datakey ciphertext after rotation', 'vault:v2:, decrypts to the same plaintext', { prefixV2: String(rw.ciphertext).startsWith('vault:v2:'), fields: Object.keys(rw).toSorted(), keyVersion: rw.key_version, equal: same }, String(rw.ciphertext).startsWith('vault:v2:') && same);
}

// ---------------------------------------------------------------------------------------------------------------------
// O5: GET transit/keys/<aes key> with a read-only token — metadata only.
// ---------------------------------------------------------------------------------------------------------------------
policy('exp-o5-ro', 'path "transit/keys/guling-tenant-*" { capabilities = ["read"] }');
{
  const t = makeToken(['exp-o5-ro']);
  const [g, dkTry] = api([
    { method: 'GET', path: `transit/keys/${TENANT_A}`, token: t },
    { method: 'POST', path: `transit/datakey/plaintext/${TENANT_A}`, token: t, body: {} },
  ]);
  const d = g!.body?.data as Record<string, unknown>;
  const keys = (d?.keys ?? {}) as Record<string, unknown>;
  const keysShape = Object.fromEntries(Object.entries(keys).map(([v, x]) => [v, typeof x]));
  const longStrings = Object.entries(d ?? {}).filter(([k, v]) => k !== 'name' && typeof v === 'string' && v.length >= 24).map(([k]) => k);
  const noMaterial = Object.values(keys).every((x) => typeof x === 'number') && longStrings.length === 0;
  record(
    'O5',
    'GET keys/<tenant aes key> with a read-only token',
    '200, metadata only (keys: version → creation timestamp), min_decryption_version, latest_version; datakey with the same token 403',
    { status: g!.status, fields: Object.keys(d ?? {}).toSorted(), keysShape, min_decryption_version: d?.min_decryption_version, latest_version: d?.latest_version, type: d?.type, exportable: d?.exportable, noKeyMaterial: noMaterial, datakeyWithReadToken: dkTry!.status },
    g!.status === 200 && noMaterial && d.min_decryption_version === 1 && d.latest_version === 2 && dkTry!.status === 403,
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// O7: policy path precedence.
// ---------------------------------------------------------------------------------------------------------------------
{
  const B = randomUUID();
  policy('exp-o7a', 'path "transit/keys/guling-tenant-*" { capabilities = ["read"] }\npath "transit/keys/+" { capabilities = ["update"] }');
  const t = makeToken(['exp-o7a']);
  const [mk, rd] = api([
    { method: 'POST', path: `transit/keys/guling-tenant-${B}`, token: t, body: { type: 'aes256-gcm96' } },
    { method: 'GET', path: `transit/keys/${TENANT_A}`, token: t },
  ]);
  const exists = api1({ method: 'GET', path: `transit/keys/guling-tenant-${B}`, token: ROOT_TOKEN }).status;
  record('O7a', 'keys/guling-tenant-* [read] + keys/+ [update]: POST keys/guling-tenant-<B> (create)', 'denied (glob is more specific, capabilities do not merge); read 200', { create: mk!.status, read: rd!.status, keyExistsAfter: exists === 200 }, mk!.status === 403 && rd!.status === 200 && exists === 404);
}
{
  policy('exp-o7b', 'path "transit/keys/guling-tenant-*" { capabilities = ["update"] }\npath "transit/keys/+/rotate" { capabilities = ["deny"] }');
  const t = makeToken(['exp-o7b']);
  const before = R('GET', `transit/keys/${TENANT_A}`).body.data.latest_version as number;
  const rot = api1({ method: 'POST', path: `transit/keys/${TENANT_A}/rotate`, token: t });
  const after = R('GET', `transit/keys/${TENANT_A}`).body.data.latest_version as number;
  // Expectation per the precedence rules (first wildcard later in the path = higher priority): the glob wins → allowed.
  const rotateAllowed = is2xx(rot.status) && after === before + 1;
  record('O7b', 'keys/guling-tenant-* [update] + keys/+/rotate [deny]: POST keys/guling-tenant-<A>/rotate', 'observe — suspected danger: the glob wins and rotate is ALLOWED (a "+" deny does not protect a glob grant)', { status: rot.status, latestBefore: before, latestAfter: after, rotateAllowed }, true);
}
{
  policy('exp-o7c1', 'path "transit/keys/guling-tenant-*" { capabilities = ["read"] }');
  policy('exp-o7c2', 'path "transit/datakey/plaintext/guling-tenant-*" { capabilities = ["update"] }');
  const t1 = makeToken(['exp-o7c1']);
  const t2 = makeToken(['exp-o7c2']);
  const [model, ctl] = api([
    { method: 'GET', path: `transit/keys/${MODEL}`, token: t1 },
    { method: 'GET', path: `transit/keys/${TENANT_A}`, token: t1 },
  ]);
  const [handles, ctl2] = api([
    { method: 'POST', path: `transit/datakey/plaintext/${HANDLES_A}`, token: t2, body: {} },
    { method: 'POST', path: `transit/datakey/plaintext/${TENANT_A}`, token: t2, body: {} },
  ]);
  const obs = { modelTokenRead: model!.status, tenantReadControl: ctl!.status, handlesDatakey: handles!.status, tenantDatakeyControl: ctl2!.status };
  record('O7c', 'guling-tenant-* matches guling-model-token? datakey/plaintext/guling-tenant-* matches …/guling-handles-<A>?', 'no / no (403), controls 200', obs, model!.status === 403 && ctl!.status === 200 && handles!.status === 403 && ctl2!.status === 200);
}

// ---------------------------------------------------------------------------------------------------------------------
// O8: candidate production policies, full matrix.
// ---------------------------------------------------------------------------------------------------------------------
const serverHcl = readFileSync(resolve(ROOT, 'deploy/compose/openbao/policies/guling-server.hcl'), 'utf8').split('\n');
const denyFrom = serverHcl.findIndex((l) => l.startsWith('path "auth/token/renew-self"'));
const denyTo = serverHcl.findIndex((l) => l.startsWith('path "database/creds/*"'));
if (denyFrom < 0 || denyTo < denyFrom) throw new Error('common deny block not found in guling-server.hcl');
const COMMON = serverHcl.slice(denyFrom, denyTo + 1).join('\n');
const OPS = readFileSync(resolve(ROOT, 'deploy/compose/openbao/policies/guling-ops.hcl'), 'utf8');
policy(
  'cand-server',
  `${COMMON}
path "transit/datakey/plaintext/guling-tenant-*" { capabilities = ["update"] }
path "transit/decrypt/guling-tenant-*" { capabilities = ["update"] }
path "transit/hmac/guling-tenant-*" { capabilities = ["update"] }
path "transit/keys/+" {
  capabilities       = ["update", "read"]
  allowed_parameters = { "type" = ["aes256-gcm96"] }
  denied_parameters  = { "exportable" = [], "allow_plaintext_backup" = [], "deletion_allowed" = [] }
}
path "transit/keys/guling-model-token" { capabilities = ["read"] }
path "transit/keys/guling-audit-checkpoint" { capabilities = ["read"] }
`,
);
policy(
  'cand-data-plane',
  `${COMMON}
path "transit/decrypt/guling-tenant-*" { capabilities = ["update"] }
path "transit/datakey/plaintext/guling-handles-*" { capabilities = ["update"] }
path "transit/decrypt/guling-handles-*" { capabilities = ["update"] }
path "transit/keys/guling-tenant-*" { capabilities = ["read"] }
path "transit/keys/guling-handles-*" { capabilities = ["read"] }
`,
);
policy(
  'cand-ops',
  `${OPS}
path "transit/rewrap/guling-tenant-*" { capabilities = ["update"] }
path "transit/rewrap/guling-handles-*" { capabilities = ["update"] }
`,
);
policy(
  'cand-backfill',
  `${COMMON}
path "transit/decrypt/guling-tenant-*" { capabilities = ["update"] }
path "transit/keys/guling-tenant-*" { capabilities = ["read"] }
`,
);
const TOK = { server: makeToken(['cand-server']), dataPlane: makeToken(['cand-data-plane']), ops: makeToken(['cand-ops']), backfill: makeToken(['cand-backfill']) };
{
  const ctT = String(R('POST', `transit/datakey/plaintext/${TENANT_A}`, { bits: 256 }).body.data.ciphertext);
  const ctH = String(R('POST', `transit/datakey/plaintext/${HANDLES_A}`, { bits: 256 }).body.data.ciphertext);
  const hin = randomBytes(16).toString('base64');
  const C = randomUUID();
  const D = randomUUID();
  const EXP = randomUUID();
  const ED = randomUUID();
  type Cell = { who: keyof typeof TOK; what: string; call: Omit<ApiCall, 'token'>; expect: 'allow' | 'deny'; mustNotExist?: string };
  const cells: Cell[] = [
    // server
    { who: 'server', what: 'datakey/plaintext tenant', call: post(`transit/datakey/plaintext/${TENANT_A}`, { bits: 256 }), expect: 'allow' },
    { who: 'server', what: 'decrypt tenant', call: post(`transit/decrypt/${TENANT_A}`, { ciphertext: ctT }), expect: 'allow' },
    { who: 'server', what: 'hmac tenant', call: post(`transit/hmac/${TENANT_A}/sha2-256`, { input: hin }), expect: 'allow' },
    { who: 'server', what: 'keys/tenant', call: get(`transit/keys/${TENANT_A}`), expect: 'allow' },
    { who: 'server', what: 'create keys/guling-tenant-<C> aes256-gcm96', call: post(`transit/keys/guling-tenant-${C}`, { type: 'aes256-gcm96' }), expect: 'allow' },
    { who: 'server', what: 'create keys/guling-handles-<C> aes256-gcm96', call: post(`transit/keys/guling-handles-${C}`, { type: 'aes256-gcm96' }), expect: 'allow' },
    { who: 'server', what: 'keys/guling-model-token', call: get(`transit/keys/${MODEL}`), expect: 'allow' },
    { who: 'server', what: 'datakey/plaintext handles', call: post(`transit/datakey/plaintext/${HANDLES_A}`, { bits: 256 }), expect: 'deny' },
    { who: 'server', what: 'decrypt handles', call: post(`transit/decrypt/${HANDLES_A}`, { ciphertext: ctH }), expect: 'deny' },
    { who: 'server', what: 'hmac handles', call: post(`transit/hmac/${HANDLES_A}/sha2-256`, { input: hin }), expect: 'deny' },
    { who: 'server', what: 'encrypt tenant', call: post(`transit/encrypt/${TENANT_A}`, { plaintext: hin }), expect: 'deny' },
    { who: 'server', what: 'rewrap tenant', call: post(`transit/rewrap/${TENANT_A}`, { ciphertext: ctT }), expect: 'deny' },
    { who: 'server', what: 'datakey/wrapped tenant', call: post(`transit/datakey/wrapped/${TENANT_A}`), expect: 'deny' },
    { who: 'server', what: 'keys/tenant/rotate', call: post(`transit/keys/${TENANT_A}/rotate`), expect: 'deny' },
    { who: 'server', what: 'keys/tenant/config min_decryption_version=1', call: post(`transit/keys/${TENANT_A}/config`, { min_decryption_version: 1 }), expect: 'deny' },
    { who: 'server', what: 'keys/tenant/trim', call: post(`transit/keys/${TENANT_A}/trim`, { min_available_version: 1 }), expect: 'deny' },
    { who: 'server', what: 'create with exportable=true', call: post(`transit/keys/guling-tenant-${EXP}`, { type: 'aes256-gcm96', exportable: true }), expect: 'deny', mustNotExist: `guling-tenant-${EXP}` },
    { who: 'server', what: 'create with type=ed25519', call: post(`transit/keys/guling-tenant-${ED}`, { type: 'ed25519' }), expect: 'deny', mustNotExist: `guling-tenant-${ED}` },
    { who: 'server', what: 'datakey/plaintext guling-model-token', call: post(`transit/datakey/plaintext/${MODEL}`, { bits: 256 }), expect: 'deny' },
    { who: 'server', what: 'keys/guling-model-token (exact read path beats +)', call: post(`transit/keys/${MODEL}`, { type: 'aes256-gcm96' }), expect: 'deny' },
    // data-plane
    { who: 'dataPlane', what: 'decrypt tenant', call: post(`transit/decrypt/${TENANT_A}`, { ciphertext: ctT }), expect: 'allow' },
    { who: 'dataPlane', what: 'datakey/plaintext handles', call: post(`transit/datakey/plaintext/${HANDLES_A}`, { bits: 256 }), expect: 'allow' },
    { who: 'dataPlane', what: 'decrypt handles', call: post(`transit/decrypt/${HANDLES_A}`, { ciphertext: ctH }), expect: 'allow' },
    { who: 'dataPlane', what: 'keys/tenant', call: get(`transit/keys/${TENANT_A}`), expect: 'allow' },
    { who: 'dataPlane', what: 'keys/handles', call: get(`transit/keys/${HANDLES_A}`), expect: 'allow' },
    { who: 'dataPlane', what: 'datakey/plaintext tenant', call: post(`transit/datakey/plaintext/${TENANT_A}`, { bits: 256 }), expect: 'deny' },
    { who: 'dataPlane', what: 'hmac tenant', call: post(`transit/hmac/${TENANT_A}/sha2-256`, { input: hin }), expect: 'deny' },
    { who: 'dataPlane', what: 'encrypt tenant', call: post(`transit/encrypt/${TENANT_A}`, { plaintext: hin }), expect: 'deny' },
    { who: 'dataPlane', what: 'rewrap tenant', call: post(`transit/rewrap/${TENANT_A}`, { ciphertext: ctT }), expect: 'deny' },
    { who: 'dataPlane', what: 'rewrap handles', call: post(`transit/rewrap/${HANDLES_A}`, { ciphertext: ctH }), expect: 'deny' },
    { who: 'dataPlane', what: 'create keys/guling-handles-<D>', call: post(`transit/keys/guling-handles-${D}`, { type: 'aes256-gcm96' }), expect: 'deny', mustNotExist: `guling-handles-${D}` },
    { who: 'dataPlane', what: 'keys/handles/rotate', call: post(`transit/keys/${HANDLES_A}/rotate`), expect: 'deny' },
    { who: 'dataPlane', what: 'keys/tenant/rotate', call: post(`transit/keys/${TENANT_A}/rotate`), expect: 'deny' },
    { who: 'dataPlane', what: 'keys/tenant/config', call: post(`transit/keys/${TENANT_A}/config`, { min_decryption_version: 1 }), expect: 'deny' },
    { who: 'dataPlane', what: 'datakey/wrapped tenant', call: post(`transit/datakey/wrapped/${TENANT_A}`), expect: 'deny' },
    { who: 'dataPlane', what: 'datakey/wrapped handles', call: post(`transit/datakey/wrapped/${HANDLES_A}`), expect: 'deny' },
    // backfill
    { who: 'backfill', what: 'decrypt tenant', call: post(`transit/decrypt/${TENANT_A}`, { ciphertext: ctT }), expect: 'allow' },
    { who: 'backfill', what: 'keys/tenant', call: get(`transit/keys/${TENANT_A}`), expect: 'allow' },
    { who: 'backfill', what: 'decrypt handles', call: post(`transit/decrypt/${HANDLES_A}`, { ciphertext: ctH }), expect: 'deny' },
    { who: 'backfill', what: 'datakey/plaintext tenant', call: post(`transit/datakey/plaintext/${TENANT_A}`, { bits: 256 }), expect: 'deny' },
    { who: 'backfill', what: 'hmac tenant', call: post(`transit/hmac/${TENANT_A}/sha2-256`, { input: hin }), expect: 'deny' },
    { who: 'backfill', what: 'rewrap tenant', call: post(`transit/rewrap/${TENANT_A}`, { ciphertext: ctT }), expect: 'deny' },
    { who: 'backfill', what: 'keys/tenant/rotate', call: post(`transit/keys/${TENANT_A}/rotate`), expect: 'deny' },
    { who: 'backfill', what: 'datakey/wrapped tenant', call: post(`transit/datakey/wrapped/${TENANT_A}`), expect: 'deny' },
    // ops (last: rotate changes the tenant key's latest version)
    { who: 'ops', what: 'datakey/wrapped tenant', call: post(`transit/datakey/wrapped/${TENANT_A}`), expect: 'deny' },
    { who: 'ops', what: 'datakey/plaintext tenant', call: post(`transit/datakey/plaintext/${TENANT_A}`, { bits: 256 }), expect: 'deny' },
    { who: 'ops', what: 'decrypt tenant', call: post(`transit/decrypt/${TENANT_A}`, { ciphertext: ctT }), expect: 'deny' },
    { who: 'ops', what: 'rewrap tenant', call: post(`transit/rewrap/${TENANT_A}`, { ciphertext: ctT }), expect: 'allow' },
    { who: 'ops', what: 'rewrap handles', call: post(`transit/rewrap/${HANDLES_A}`, { ciphertext: ctH }), expect: 'allow' },
    { who: 'ops', what: 'keys/tenant/rotate', call: post(`transit/keys/${TENANT_A}/rotate`), expect: 'allow' },
    { who: 'ops', what: 'keys/tenant/config min_decryption_version=1', call: post(`transit/keys/${TENANT_A}/config`, { min_decryption_version: 1 }), expect: 'allow' },
    { who: 'ops', what: 'keys/tenant/config exportable=true', call: post(`transit/keys/${TENANT_A}/config`, { exportable: true }), expect: 'deny' },
  ];
  const results = cells.map((c) => {
    const r = api1({ ...c.call, token: TOK[c.who] });
    let ok = c.expect === 'allow' ? is2xx(r.status) : r.status === 403;
    let note: string | undefined;
    if (c.mustNotExist) {
      const ex = api1({ method: 'GET', path: `transit/keys/${c.mustNotExist}`, token: ROOT_TOKEN }).status;
      note = ex === 404 ? 'not created' : `created (${ex})`;
      ok &&= ex === 404;
    }
    return { policy: c.who, request: `${c.call.method} ${c.what}`, expect: c.expect, status: r.status, ok, ...(note ? { note } : {}) };
  });
  const bad = results.filter((x) => !x.ok);
  record('O8', `candidate policies matrix (${results.length} cells: server / data-plane / backfill / ops)`, 'every allowed cell 2xx, every denied cell 403, denied creates leave no key', { mismatches: bad, cells: results }, bad.length === 0);
}

// ---------------------------------------------------------------------------------------------------------------------
// O6: latency (50 sequential calls each, server-policy token, keep-alive, in-container http listener).
// ---------------------------------------------------------------------------------------------------------------------
{
  const N = 50;
  const dks = api(Array.from({ length: N }, () => ({ method: 'POST', path: `transit/datakey/plaintext/${TENANT_A}`, token: TOK.server, body: { bits: 256 } })));
  const dec = api(dks.map((r) => ({ method: 'POST', path: `transit/decrypt/${TENANT_A}`, token: TOK.server, body: { ciphertext: r.body.data.ciphertext } })));
  const hm = api(Array.from({ length: N }, () => ({ method: 'POST', path: `transit/hmac/${TENANT_A}/sha2-256`, token: TOK.server, body: { input: randomBytes(24).toString('base64') } })));
  const obs = { n: N, datakeyPlaintext: stat(dks), decrypt: stat(dec), hmac: stat(hm), note: 'measured inside a client sharing the OpenBao network namespace; file audit device on; one keep-alive connection' };
  record('O6', 'latency of datakey/plaintext, decrypt, hmac (50 sequential calls each)', 'record median / p95 (all 200)', obs, obs.datakeyPlaintext.ok === N && obs.decrypt.ok === N && obs.hmac.ok === N);
}

// ---------------------------------------------------------------------------------------------------------------------
// O11: the file audit device does not record datakey / decrypt / hmac values in clear.
// ---------------------------------------------------------------------------------------------------------------------
{
  const input = randomBytes(32).toString('base64');
  const [dk, , hm] = (() => {
    const d = api1({ method: 'POST', path: `transit/datakey/plaintext/${TENANT_A}`, token: TOK.server, body: { bits: 256 } });
    const [dec, h] = api([
      { method: 'POST', path: `transit/decrypt/${TENANT_A}`, token: TOK.server, body: { ciphertext: d.body.data.ciphertext } },
      { method: 'POST', path: `transit/hmac/${TENANT_A}/sha2-256`, token: TOK.server, body: { input } },
    ]);
    return [d, dec!, h!] as const;
  })();
  const decPlain = String(api1({ method: 'POST', path: `transit/decrypt/${TENANT_A}`, token: TOK.server, body: { ciphertext: dk.body.data.ciphertext } }).body.data.plaintext);
  const dkPlain = String(dk.body.data.plaintext);
  const dkCt = String(dk.body.data.ciphertext);
  const mac = String(hm.body.data.hmac);
  const needles: [string, string][] = [
    ['datakeyPlaintext', dkPlain],
    ['datakeyCiphertext', dkCt],
    ['datakeyCiphertextBase64Part', dkCt.replace(/^vault:v\d+:/, '')],
    ['decryptPlaintext', decPlain],
    ['hmacInput', input],
    ['hmacOutput', mac],
    ['hmacOutputBase64Part', mac.replace(/^vault:v\d+:/, '')],
    ['control:datakeyPath', `transit/datakey/plaintext/${TENANT_A}`],
    ['control:hmacPath', `transit/hmac/${TENANT_A}/sha2-256`],
    ['control:hmac-sha256-prefix', 'hmac-sha256:'],
  ];
  const r = must(docker(['exec', '-i', '-u', 'openbao', BAO, 'sh', '-c', 'while IFS= read -r p; do grep -cF -- "$p" /openbao/logs/audit.log || true; done'], needles.map(([, v]) => v).join('\n') + '\n'), 'audit grep');
  const counts = r.out.trim().split('\n').map(Number);
  const obs = Object.fromEntries(needles.map(([k], i) => [k, counts[i]]));
  const secretsZero = needles.filter(([k]) => !k.startsWith('control:')).every(([k]) => obs[k] === 0);
  const controls = needles.filter(([k]) => k.startsWith('control:')).every(([k]) => (obs[k] ?? 0) >= 1);
  const fields = must(docker(['exec', '-u', 'openbao', BAO, 'sh', '-c', `grep -F 'transit/datakey/plaintext/${TENANT_A}' /openbao/logs/audit.log | grep '"type":"response"' | tail -1`]), 'audit line').out;
  let respShape: unknown = 'n/a';
  try {
    const j = JSON.parse(fields) as { response?: { data?: Record<string, unknown> } };
    respShape = Object.fromEntries(Object.entries(j.response?.data ?? {}).map(([k, v]) => [k, typeof v === 'string' ? (v.startsWith('hmac-sha256:') ? 'hmac-sha256:…' : 'raw string') : typeof v]));
  } catch {
    respShape = 'unparsed';
  }
  record('O11', 'file audit device: occurrences of the datakey plaintext / ciphertext, decrypt plaintext, hmac input / output; positive controls', 'secrets 0 each (hmac-sha256:…), controls ≥ 1', { counts: obs, datakeyResponseInAudit: respShape }, secretsZero && controls);
}

// ---------------------------------------------------------------------------------------------------------------------
// O9: min_decryption_version on a separate tenant key.
// ---------------------------------------------------------------------------------------------------------------------
{
  const E = `guling-tenant-${randomUUID()}`;
  R('POST', `transit/keys/${E}`, { type: 'aes256-gcm96' });
  const v1 = R('POST', `transit/datakey/plaintext/${E}`, { bits: 256 }).body.data;
  const hin = randomBytes(16).toString('base64');
  const h1 = String(R('POST', `transit/hmac/${E}/sha2-256`, { input: hin }).body.data.hmac);
  R('POST', `transit/keys/${E}/rotate`);
  R('POST', `transit/keys/${E}/config`, { min_decryption_version: 2 });
  const [dk, dec, hm, hmOld, rw, ver, meta] = api([
    { method: 'POST', path: `transit/datakey/plaintext/${E}`, token: TOK.server, body: { bits: 256 } },
    { method: 'POST', path: `transit/decrypt/${E}`, token: TOK.server, body: { ciphertext: v1.ciphertext } },
    { method: 'POST', path: `transit/hmac/${E}/sha2-256`, token: TOK.server, body: { input: hin } },
    { method: 'POST', path: `transit/hmac/${E}/sha2-256`, token: ROOT_TOKEN, body: { input: hin, key_version: 1 } },
    { method: 'POST', path: `transit/rewrap/${E}`, token: TOK.ops, body: { ciphertext: v1.ciphertext } },
    { method: 'POST', path: `transit/verify/${E}/sha2-256`, token: ROOT_TOKEN, body: { input: hin, hmac: h1 } },
    { method: 'GET', path: `transit/keys/${E}`, token: TOK.server },
  ]);
  const err = (r: ApiReply) => (is2xx(r.status) ? undefined : String(r.body?.errors?.[0] ?? '').slice(0, 120));
  const obs = {
    datakey: { status: dk!.status, prefix: String(dk!.body?.data?.ciphertext ?? '').slice(0, 9), keyVersion: dk!.body?.data?.key_version },
    decryptV1: { status: dec!.status, error: err(dec!) },
    hmac: { status: hm!.status, version: VAULT_RE.exec(String(hm!.body?.data?.hmac ?? ''))?.[1] },
    hmacKeyVersion1: { status: hmOld!.status, version: VAULT_RE.exec(String(hmOld!.body?.data?.hmac ?? ''))?.[1], error: err(hmOld!) },
    verifyV1Hmac: { status: ver!.status, valid: ver!.body?.data?.valid, error: err(ver!) },
    rewrapV1: { status: rw!.status, error: err(rw!) },
    keysListed: Object.keys(meta!.body?.data?.keys ?? {}),
    min_decryption_version: meta!.body?.data?.min_decryption_version,
  };
  record('O9', 'min_decryption_version=2 after rotating to v2: datakey / decrypt v1 / hmac / rewrap v1', 'datakey v2 ok; decrypt v1 fails; hmac works (v2); rewrap v1 fails', obs, dk!.status === 200 && obs.datakey.keyVersion === 2 && dec!.status >= 400 && hm!.status === 200 && obs.hmac.version === '2' && rw!.status >= 400);
}

// ---------------------------------------------------------------------------------------------------------------------
// O10: AppRole lifetimes.
// ---------------------------------------------------------------------------------------------------------------------
R('POST', 'sys/auth/approle', { type: 'approle' });
policy('exp-self', 'path "auth/token/renew-self" { capabilities = ["update"] }\npath "auth/token/lookup-self" { capabilities = ["read"] }');
function role(name: string, cfg: Record<string, unknown>): { roleId: string; secretId: () => string } {
  R('POST', `auth/approle/role/${name}`, { token_policies: ['exp-self'], token_no_default_policy: true, ...cfg });
  const roleId = String(R('GET', `auth/approle/role/${name}/role-id`).body.data.role_id);
  return { roleId, secretId: () => String(R('POST', `auth/approle/role/${name}/secret-id`, {}).body.data.secret_id) };
}
const login = (roleId: string, secretId: string) => api1({ method: 'POST', path: 'auth/approle/login', body: { role_id: roleId, secret_id: secretId } });
{
  const r = role('exp-sid-ttl', { secret_id_ttl: '5s' });
  const sid = r.secretId();
  const t0 = Date.now();
  const first = login(r.roleId, sid).status;
  await sleep(6000);
  const late = login(r.roleId, sid);
  const expiresAt = Date.parse(String(R('POST', 'auth/approle/role/exp-sid-ttl/secret-id/lookup', { secret_id: sid }).body?.data?.expiration_time ?? ''));
  record('O10a', 'secret_id_ttl=5s: login at once / after 6 s', '200 / refused', { first, after6s: late.status, secretIdExpirationAfterCreationS: Number.isFinite(expiresAt) ? round((expiresAt - t0) / 1000, 1) : undefined }, first === 200 && late.status >= 400);
  // How long an expired secret_id keeps working: poll every 5 s for up to 3 min.
  const polls: [number, number][] = [];
  let refusedAtS: number | undefined;
  while (Date.now() - t0 < 180_000) {
    const s = login(r.roleId, sid).status;
    const at = round((Date.now() - t0) / 1000, 1);
    polls.push([at, s]);
    if (s >= 400) {
      refusedAtS = at;
      break;
    }
    await sleep(5000);
  }
  record('O10a2', 'secret_id_ttl=5s: when is the expired secret_id first refused', 'observe (OpenBao enforces the TTL by its periodic tidy, not at login)', { refusedAtS, lastAcceptedAtS: polls.filter(([, s]) => s === 200).at(-1)?.[0], polls: polls.length }, true);
}
{
  const r = role('exp-sid-uses', { secret_id_num_uses: 3 });
  const sid = r.secretId();
  const statuses = [1, 2, 3, 4].map(() => login(r.roleId, sid).status);
  record('O10b', 'secret_id_num_uses=3: four logins', '200 ×3, 4th refused', statuses, statuses.slice(0, 3).every((s) => s === 200) && statuses[3]! >= 400);
}
{
  const r = role('exp-tok', { token_ttl: '3s', token_max_ttl: '8s' });
  const t0 = Date.now();
  const l = login(r.roleId, r.secretId());
  const tok = String(l.body.auth.client_token);
  const policies = l.body.auth.policies as string[];
  const tokenPolicies = l.body.auth.token_policies as string[];
  const renewals: { atS: number; status: number; lease?: number; expireInS?: number }[] = [];
  let issue = 0;
  for (const at of [1500, 3500, 5500, 7200]) {
    await sleep(Math.max(0, t0 + at - Date.now()));
    const [rn, lk] = api([
      { method: 'POST', path: 'auth/token/renew-self', token: tok, body: { increment: '60s' } },
      { method: 'GET', path: 'auth/token/lookup-self', token: tok },
    ]);
    issue = Date.parse(String(lk!.body?.data?.issue_time ?? '')) || issue;
    const exp = Date.parse(String(lk!.body?.data?.expire_time ?? ''));
    renewals.push({ atS: round((Date.now() - t0) / 1000, 1), status: rn!.status, lease: rn!.body?.auth?.lease_duration, expireInS: Number.isFinite(exp) && issue ? round((exp - issue) / 1000, 1) : undefined });
  }
  await sleep(Math.max(0, t0 + 9500 - Date.now()));
  const dead = api1({ method: 'GET', path: 'auth/token/lookup-self', token: tok });
  const maxExpire = Math.max(...renewals.map((x) => x.expireInS ?? 0));
  const obs = { initialLease: l.body.auth.lease_duration, policies, tokenPolicies, renewals, maxExpireAfterIssueS: maxExpire, lookupAt9_5s: dead.status };
  record('O10c', 'token_ttl=3s, token_max_ttl=8s, token_no_default_policy=true: renew-self cannot pass max; rejected after ~8 s; no default policy', 'expiry ≤ issue+8 s (+1 s for issue_time vs lease start); 403 at 9.5 s; policies lack "default"', obs, l.status === 200 && !policies.includes('default') && maxExpire <= 9 && dead.status === 403);
}

// =====================================================================================================================
// PostgreSQL 17.
// =====================================================================================================================
saveSecret('pg_pw', randomBytes(18).toString('base64url'));
const PG_SETTINGS = ['shared_buffers=256MB', 'maintenance_work_mem=256MB', 'max_wal_size=2GB'];
must(
  docker(['run', '-d', '--name', PG, '--network', NET, '--ip', PG_IP, '--shm-size=512m', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_DB=exp', '-e', 'POSTGRES_PASSWORD_FILE=/run/s/pg_pw', '-v', `${WORK}/pg_pw:/run/s/pg_pw:ro`, '-v', 'exp43b-pgdata:/var/lib/postgresql/data', IMAGES.pg, 'postgres', ...PG_SETTINGS.flatMap((s) => ['-c', s])]),
  'start pg',
);
for (let i = 0; ; i++) {
  if (docker(['exec', PG, 'psql', '-U', 'postgres', '-d', 'exp', '-Atc', 'select 1']).out.trim() === '1' && (docker(['logs', PG]).out + docker(['logs', PG]).err).includes('PostgreSQL init process complete')) break;
  if (i > 90) throw new Error('postgres did not start');
  await sleep(1000);
}
await sleep(1500);
const pgPort = Number(/:(\d+)\s*$/.exec(must(docker(['port', PG, '5432/tcp']), 'pg port').out.trim().split('\n')[0]!)?.[1]);
const require = createRequire(resolve(ROOT, 'packages/db/package.json'));
const pg = require('pg') as typeof import('pg');
const pgVersion = (require('pg/package.json') as { version: string }).version;
async function connect(): Promise<import('pg').Client> {
  const c = new pg.Client({ host: '127.0.0.1', port: pgPort, user: 'postgres', password: readSecret('pg_pw'), database: 'exp' });
  await c.connect();
  return c;
}
const db = await connect();
const q = async (sql: string, params?: unknown[]) => (await db.query(sql, params as unknown[])).rows as Record<string, any>[];

// P1
{
  await q(`create table p1_side (n int); create table p1 (id int primary key, v text);
    create function p1_trg() returns trigger language plpgsql as $$ begin insert into p1_side values (new.id); return new; end $$;
    create trigger p1_bi before insert on p1 for each row execute function p1_trg();`);
  await q(`insert into p1 values (1, 'a')`);
  const res = await db.query(`insert into p1 values (1, 'b') on conflict do nothing`);
  const side = (await q('select count(*)::int n from p1_side'))[0]!.n as number;
  const v = (await q('select v from p1 where id = 1'))[0]!.v as string;
  record('P1', 'BEFORE INSERT row trigger vs ON CONFLICT DO NOTHING', 'trigger fires for the conflicting row (side table 2), insert affects 0 rows, row unchanged', { conflictingInsertRowCount: res.rowCount, triggerFirings: side, value: v }, res.rowCount === 0 && side === 2 && v === 'a');
}
// P2
{
  await q(`create role exp_r1 nologin; create role exp_r2 nologin;
    create table p2 (id int, purpose text); insert into p2 values (1, 'columns'), (2, 'handles');
    alter table p2 enable row level security; alter table p2 force row level security;
    create policy p_all on p2 using (true);
    create policy p on p2 as restrictive for select to exp_r1 using (purpose = 'columns');
    grant select on p2 to exp_r1, exp_r2;`);
  await q('set role exp_r1');
  const r1 = (await q(`select string_agg(purpose, ',' order by id) s from p2`))[0]!.s as string;
  await q('reset role; set role exp_r2');
  const r2 = (await q(`select string_agg(purpose, ',' order by id) s from p2`))[0]!.s as string;
  await q('reset role');
  record('P2', 'restrictive RLS policy for one role (force RLS, permissive using(true))', 'r1 sees columns only; r2 sees both', { r1, r2 }, r1 === 'columns' && r2 === 'columns,handles');
}
// P3
{
  await q(`create table p3 (a int, c text); insert into p3 select g, md5(g::text) from generate_series(1, 2000) g; analyze p3;`);
  const attnum = (await q(`select attnum from pg_attribute where attrelid = 'p3'::regclass and attname = 'c'`))[0]!.attnum as number;
  const before = (await q(`select count(*)::int n from pg_statistic where starelid = 'p3'::regclass and staattnum = $1`, [attnum]))[0]!.n as number;
  await q('alter table p3 drop column c');
  const after = (await q(`select count(*)::int n from pg_statistic where starelid = 'p3'::regclass and staattnum = $1`, [attnum]))[0]!.n as number;
  record('P3', 'ALTER TABLE DROP COLUMN removes that column’s pg_statistic rows', 'before ≥ 1, after 0', { attnum, before, after }, before >= 1 && after === 0);
}
// P4
{
  await q(`create role exp_r4 nologin; create table p4 (a int, c text); insert into p4 values (1, 'x');
    grant select on p4 to exp_r4; revoke select (c) on p4 from exp_r4;`);
  await q('set role exp_r4');
  let readC: string;
  try {
    readC = `allowed (${(await q('select c from p4'))[0]!.c})`;
  } catch (e) {
    readC = `refused: ${(e as Error).message}`;
  }
  await q('reset role');
  record('P4', 'table-level SELECT grant + REVOKE SELECT (c): can the role still read c', 'yes — a column revoke does not cut a table-level grant', readC, readC.startsWith('allowed'));
}
// P5
{
  const notices: string[] = [];
  const onNotice = (m: { message?: string }) => notices.push(String(m.message));
  db.on('notice', onNotice);
  await q(`create table p5 (c int); insert into p5 select g from generate_series(1, 1000) g;
    alter table p5 add constraint p5_c_nn check (c is not null);
    create table p5b (c int); insert into p5b select g from generate_series(1, 1000) g;`);
  await q('set client_min_messages = debug1');
  notices.length = 0;
  await q('alter table p5 alter column c set not null');
  const withCheck = notices.filter((m) => m.includes('sufficient to prove'));
  notices.length = 0;
  await q('alter table p5b alter column c set not null');
  const without = notices.filter((m) => m.includes('sufficient to prove'));
  await q('reset client_min_messages');
  db.off('notice', onNotice);
  record('P5', 'validated CHECK (c is not null) lets SET NOT NULL skip the scan (debug1 message)', 'message present with the check, absent without', { withCheck, withoutCheck: without.length }, withCheck.length === 1 && withCheck[0]!.includes('existing constraints on column') && without.length === 0);
}
// P6
{
  const sentinels = [0, 1, 2].map(() => randomBytes(4608).toString('base64')); // 6144 base64 chars, incompressible
  const probes = sentinels.flatMap((s) => [s.slice(0, 64), s.slice(2100, 2164), s.slice(4200, 4264)]);
  await q(`create table p6 (id int primary key, s text); alter table p6 alter column s set storage external;`);
  for (const [i, s] of sentinels.entries()) await q('insert into p6 values ($1, $2)', [i, s]);
  await q('checkpoint');
  const count = (dir: string) => Number(must(docker(['exec', '-i', '-u', 'postgres', PG, 'sh', '-c', `grep -rlF -f - "$PGDATA/${dir}" | wc -l`], probes.join('\n') + '\n'), 'grep').out.trim());
  const toast = (await q(`select reltoastrelid::regclass::text t, pg_relation_size(reltoastrelid)::int sz from pg_class where relname = 'p6'`))[0]!;
  const baseBefore = count('base');
  await q('update p6 set s = null');
  await q('vacuum full p6');
  await q('checkpoint');
  const baseAfter = count('base');
  const walAfter = count('pg_wal');
  record('P6', 'storage external text, 3 × 6 KiB random sentinels: files containing them under base (before / after UPDATE NULL + VACUUM FULL + CHECKPOINT) and pg_wal', 'base before ≥ 1, after 0; pg_wal > 0 (residue lives on in WAL until recycled)', { toastRelation: toast.t, toastBytesBefore: toast.sz, baseFilesBefore: baseBefore, baseFilesAfter: baseAfter, walFilesAfter: walAfter }, baseBefore >= 1 && baseAfter === 0 && walAfter > 0);
}
// P7
{
  const lit = (await q(`select '\\x00ff10'::bytea b`))[0]!.b as unknown;
  const buf = randomBytes(40);
  const back = (await q('select $1::bytea b', [buf]))[0]!.b as unknown;
  record('P7', `pg ${pgVersion}: bytea comes back as a Node Buffer (literal and parameter round trip)`, 'Buffer, round trip equal', { version: pgVersion, literalIsBuffer: Buffer.isBuffer(lit), literalHex: Buffer.isBuffer(lit) ? lit.toString('hex') : String(lit), paramIsBuffer: Buffer.isBuffer(back), roundTripEqual: Buffer.isBuffer(back) && back.equals(buf) }, pgVersion === '8.16.3' && Buffer.isBuffer(lit) && Buffer.isBuffer(back) && back.equals(buf));
}
// P8
{
  const wanted = Number(process.env.EXP43B_ROWS ?? 10_000_000);
  await q(`create extension if not exists pgcrypto;
    create table session_events (tenant_id uuid not null, session_id uuid not null, seq bigint not null, type text not null, payload jsonb null, payload_enc bytea, created_at timestamptz not null default now());`);
  const BATCH = 1_000_000;
  let rows = 0;
  let target = wanted;
  const loadStart = performance.now();
  const batchMs: number[] = [];
  let extrapolation: string | undefined;
  while (rows < target) {
    const n = Math.min(BATCH, target - rows);
    const t = performance.now();
    await q(`insert into session_events (tenant_id, session_id, seq, type, payload, payload_enc)
      select md5('t' || (g % 10))::uuid, md5('s' || (g / 100))::uuid, g % 100, 'message', null, gen_random_bytes(120)
      from generate_series($1::bigint, $2::bigint) g`, [rows, rows + n - 1]);
    batchMs.push(performance.now() - t);
    rows += n;
    if (rows === BATCH && target > 2_000_000) {
      const projectedMin = (batchMs[0]! * (target / BATCH) * 1.3) / 60000; // +30 % for the PK build
      if (projectedMin > 10) {
        extrapolation = `first 1M rows took ${round(batchMs[0]! / 1000, 1)} s → ${target} rows projected ${round(projectedMin, 1)} min (> 10): reduced to 2,000,000; step times scale ~linearly with rows for the scans`;
        target = 2_000_000;
      }
    }
  }
  const tPk = performance.now();
  await q('alter table session_events add primary key (session_id, seq)');
  const pkMs = performance.now() - tPk;
  await q(`alter table session_events add constraint session_events_payload_enc_len check (octet_length(payload_enc) between 34 and 16777266) not valid`);
  await q('vacuum (analyze) session_events');
  await q('checkpoint');
  const loadMin = (performance.now() - loadStart) / 60000;
  const size = (await q(`select pg_total_relation_size('session_events')::bigint sz, pg_relation_size('session_events')::bigint heap`))[0]!;
  const notices: string[] = [];
  const onNotice = (m: { message?: string }) => notices.push(String(m.message));
  db.on('notice', onNotice);
  const steps: [string, string][] = [
    ['1 count payload not null', 'select count(*)::bigint n from session_events where payload is not null'],
    ['2 drop column payload', 'alter table session_events drop column payload'],
    ['3 add check payload_enc not null NOT VALID', 'alter table session_events add constraint session_events_payload_enc_nn check (payload_enc is not null) not valid'],
    ['4 validate not-null check', 'alter table session_events validate constraint session_events_payload_enc_nn'],
    ['5 set not null', 'alter table session_events alter column payload_enc set not null'],
    ['6 drop not-null check', 'alter table session_events drop constraint session_events_payload_enc_nn'],
    ['7 validate length check', 'alter table session_events validate constraint session_events_payload_enc_len'],
    ['8 analyze', 'analyze session_events'],
  ];
  const timings: Record<string, number> = {};
  let step5Debug: string[] = [];
  let count: unknown;
  await q('begin');
  for (const [name, sql] of steps) {
    if (name.startsWith('5')) {
      await q('set local client_min_messages = debug1');
      notices.length = 0;
    }
    const t = performance.now();
    const rs = await q(sql);
    timings[name] = round(performance.now() - t, 1);
    if (name.startsWith('1')) count = rs[0]!.n;
    if (name.startsWith('5')) {
      step5Debug = notices.filter((m) => m.includes('sufficient to prove'));
      await q('set local client_min_messages = notice');
    }
  }
  const tc = performance.now();
  await q('commit');
  timings['commit'] = round(performance.now() - tc, 1);
  db.off('notice', onNotice);
  const totalMs = round(Object.values(timings).reduce((a, b) => a + b, 0), 1);
  const obs = {
    rows,
    requestedRows: wanted,
    extrapolation,
    loadMinutes: round(loadMin, 1),
    pkBuildS: round(pkMs / 1000, 1),
    tableBytes: Number(size.sz),
    tableMiB: round(Number(size.sz) / 1048576, 0),
    heapMiB: round(Number(size.heap) / 1048576, 0),
    payloadNotNull: count,
    stepsMs: timings,
    totalMs,
    step5SkippedScan: step5Debug.length === 1,
    settings: PG_SETTINGS,
  };
  record('P8', `0020 steps in one transaction on a synthetic session_events table (${rows} rows)`, 'record ms per step; step 5 does not scan (debug1 message)', obs, step5Debug.length === 1 && String(count) === '0');
}
await db.end();

const failed = findings.filter((f) => !f.ok);
writeFileSync(resolve(ROOT, 'experiments/results/envelope-4.3b.json'), JSON.stringify({ when: new Date().toISOString(), images: IMAGES, pg: pgVersion, findings }, null, 2) + '\n');
console.log(failed.length === 0 ? `T001 (4.3b): ${findings.length} findings, all as expected` : `T001 (4.3b): ${failed.length}/${findings.length} differ: ${failed.map((f) => f.id).join(', ')}`);
if (!process.argv.includes('--keep')) clean(true);
process.exit(failed.length === 0 ? 0 : 1);

function post(path: string, body: unknown = {}) {
  return { method: 'POST', path, body };
}
function get(path: string) {
  return { method: 'GET', path };
}
function stat(rs: ApiReply[]) {
  return { ok: rs.filter((r) => r.status === 200).length, medianMs: round(median(rs.map((r) => r.ms))), p95Ms: round(p95(rs.map((r) => r.ms))) };
}
