#!/usr/bin/env node
// Spec 019 T001: measures the OpenBao 2.4.4, PostgreSQL 17, pg 8.16.3 and SeaweedFS 4.53 behaviour the 4.3a design relies
// on. Synthetic values only; everything runs on the throwaway Docker network `exp43a` (172.31.243.0/24) and named volumes
// prefixed `exp43a-`, removed by `--clean`. Writes experiments/results/openbao-4.3a.json; exit code 1 if any expectation
// (as revised in design.md after the measurement) does not hold.
//
//   node experiments/openbao-4.3a/run.ts            # full run (fresh containers)
//   node experiments/openbao-4.3a/run.ts --clean    # remove the containers, network and volumes
import { createHash, createHmac, createPublicKey, randomBytes, verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { scramVerifier } from '../../packages/db/src/role-password.ts';
import { api, api1, BAO, BAO_IP, bao, baoJson, docker, ensureWork, IMAGES, must, NET, PG, PG_IP, readSecret, ROOT, saveSecret, startClient, SUB, WORK } from './lib.ts';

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
  console.log(`${ok ? '✔' : '✘'} ${id} ${question} → ${JSON.stringify(observed).slice(0, 300)}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const HERE = import.meta.dirname;
const CONTAINERS = ['exp-valkey', 'exp-bao-stop', 'exp-bao', 'exp-bao-uninit', 'exp-pg', 'exp-pg-caps', 'exp-seaweed', 'exp-client-30', 'exp-client-31', 'exp-client-73x'];
const VOLUMES = ['exp43a-baodata', 'exp43a-baoaudit', 'exp43a-pgdata', 'exp43a-pgcaps', 'exp43a-uninit', 'exp43a-seaweed'];

function clean(): void {
  for (const c of CONTAINERS) docker(['rm', '-f', c]);
  for (const v of VOLUMES) docker(['volume', 'rm', '-f', v]);
  docker(['network', 'rm', NET]);
}

if (process.argv.includes('--clean')) {
  clean();
  process.exit(0);
}

clean();
ensureWork();
must(docker(['network', 'create', '--subnet', `${SUB}.0/24`, '--ip-range', `${SUB}.128/25`, NET]), 'network');

// ---------------------------------------------------------------------------------------------------------------------
// 1. Raft single node, two-stage start (bootstrap config with only the in-container listener, then the full config).
// ---------------------------------------------------------------------------------------------------------------------
const BAO_RUN = ['-e', 'SKIP_CHOWN=1', '--cap-drop', 'ALL', '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--security-opt', 'no-new-privileges:true', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=16m', '-v', 'exp43a-baodata:/openbao/file', '-v', 'exp43a-baoaudit:/openbao/logs', '-v', `${HERE}/config:/openbao/config:ro`];
function startBao(config: string): void {
  docker(['rm', '-f', BAO]);
  must(docker(['run', '-d', '--name', BAO, '--network', NET, '--ip', BAO_IP, ...BAO_RUN, IMAGES.bao, 'bao', 'server', `-config=/openbao/config/${config}`]), 'start bao');
}
async function waitStatus(container = BAO): Promise<{ code: number; status: Record<string, unknown> }> {
  for (let i = 0; i < 60; i++) {
    const r = docker(['exec', container, 'bao', 'status', '-address=http://127.0.0.1:8201', '-format=json']);
    if (r.out.trim().startsWith('{')) return { code: r.code, status: JSON.parse(r.out) as Record<string, unknown> };
    await sleep(500);
  }
  throw new Error('bao status never answered');
}
function unseal(container = BAO): void {
  must(bao('none', ['write', '-format=json', 'sys/unseal', '-'], JSON.stringify({ key: readSecret('unseal') }), container), 'unseal');
}

{
  // mlock: the design's `disable_mlock = false` is rejected by 2.4.4 (support dropped).
  const r = docker(['run', '--rm', '-v', `${HERE}/config:/openbao/config:ro`, '-e', 'SKIP_CHOWN=1', IMAGES.bao, 'bao', 'server', '-config=/openbao/config/mlock.hcl']);
  const text = r.out + r.err;
  record('mlock', 'disable_mlock = false accepted?', 'rejected: OpenBao dropped mlock (no IPC_LOCK needed)', /dropped support for mlock/.test(text) ? 'rejected (dropped support)' : text.slice(0, 200), /dropped support for mlock/.test(text));
}

startBao('bootstrap.hcl');
{
  const s = await waitStatus();
  record('raft-uninit', 'fresh raft node: bao status exit code / initialized', 'exit 2, initialized=false, sealed=true, storage raft', { code: s.code, initialized: s.status.initialized, sealed: s.status.sealed, type: s.status.storage_type }, s.code === 2 && s.status.initialized === false && s.status.storage_type === 'raft');
}
const init = baoJson<{ unseal_keys_b64: string[]; root_token: string }>('none', ['operator', 'init', '-key-shares=1', '-key-threshold=1']);
saveSecret('unseal', init.unseal_keys_b64[0]!);
saveSecret('root', init.root_token);
const ROOT_TOKEN = init.root_token;
unseal();
{
  const s = await waitStatus();
  record('unseal-stdin', 'unseal via `bao write sys/unseal -` (key on stdin)', 'unsealed (bao status exit 0)', { code: s.code, sealed: s.status.sealed }, s.code === 0 && s.status.sealed === false);
  const help = docker(['exec', '-i', BAO, 'bao', 'operator', 'unseal', '-address=http://127.0.0.1:8201'], 'x\n');
  record('unseal-cli-stdin', '`bao operator unseal` without a TTY', 'refuses (needs a TTY) → use the API via `bao write sys/unseal -`', (help.out + help.err).includes('not a terminal') ? 'needs a terminal' : (help.out + help.err).slice(0, 120), (help.out + help.err).includes('not a terminal'));
}

const R = (args: string[], payload = '') => bao(ROOT_TOKEN, args, payload);
const RJ = <T = Record<string, unknown>>(args: string[], payload = '') => baoJson<T>(ROOT_TOKEN, args, payload);

// Audit device: the API refuses to enable one (2.4: declarative only); the config declares it.
{
  const r = R(['audit', 'enable', '-path=api', 'file', 'file_path=/openbao/logs/api.log']);
  record('audit-api-refused', '`bao audit enable` through the API', 'refused: declarative audit blocks in the config file', r.code === 0 ? 'enabled' : (r.err.match(/cannot enable audit device via API[^\n]*/)?.[0] ?? r.err.slice(0, 160)), r.code !== 0);
  const list = RJ<Record<string, { type: string; options: Record<string, string> }>>(['audit', 'list', '-detailed']);
  record('audit-declarative', 'config `audit "file"` block active from the first start', 'file device at /openbao/logs/audit.log', Object.values(list).map((d) => [d.type, d.options.file_path]), Object.values(list).some((d) => d.type === 'file' && d.options.file_path === '/openbao/logs/audit.log'));
}

// PKI: OpenBao's own root, IP-SAN-only server certificate; a separate issuer mount for SeaweedFS.
must(R(['secrets', 'enable', '-path=pki', '-max-lease-ttl=87600h', 'pki']), 'pki');
const rootCa = RJ<{ data: { certificate: string } }>(['write', 'pki/root/generate/internal', 'common_name=guling-openbao-ca', 'key_type=ec', 'key_bits=256', 'ttl=87600h']);
writeFileSync(resolve(WORK, 'ca.pem'), rootCa.data.certificate + '\n');
must(R(['write', 'pki/roles/openbao-server', 'allow_ip_sans=true', 'allow_any_name=false', 'allow_bare_domains=false', 'allow_subdomains=false', 'allow_localhost=false', 'require_cn=false', 'server_flag=true', 'client_flag=false', 'key_type=ec', 'key_bits=256', 'max_ttl=2160h']), 'pki role');
const issued = RJ<{ data: { certificate: string; private_key: string; issuing_ca: string } }>(['write', 'pki/issue/openbao-server', `ip_sans=${BAO_IP}`, 'ttl=2160h']);
{
  const bad = R(['write', '-format=json', 'pki/issue/openbao-server', 'common_name=evil.example.com', 'ttl=1h']);
  record('pki-role', 'openbao-server role issues only IP SANs', 'DNS name refused', bad.code === 0 ? 'issued' : 'refused', bad.code !== 0);
}
must(docker(['exec', '-i', '-u', 'openbao', BAO, 'sh', '-c', 'umask 077; mkdir -p /openbao/file/tls; cat > /openbao/file/tls/server.pem'], issued.data.certificate + '\n' + issued.data.issuing_ca + '\n'), 'cert');
must(docker(['exec', '-i', '-u', 'openbao', BAO, 'sh', '-c', 'umask 077; cat > /openbao/file/tls/server-key.pem'], issued.data.private_key + '\n'), 'key');

// Second stage: full config (TLS external listener). After a restart the node is sealed.
startBao('config.hcl');
{
  const s = await waitStatus();
  record('raft-restart-sealed', 'after restart with the full config', 'sealed (exit 2), initialized', { code: s.code, sealed: s.status.sealed, initialized: s.status.initialized }, s.code === 2 && s.status.sealed === true && s.status.initialized === true);
}
startClient(30);
startClient(31);
{
  const h = api(30, [{ method: 'GET', path: 'sys/health' }]);
  record('health-503', 'sys/health while sealed', '503', h[0]!.status, h[0]!.status === 503);
}
unseal();
await waitStatus();
await sleep(1500);
{
  const [ok, v12, noCa] = api(30, [{ method: 'GET', path: 'sys/health' }, { method: 'GET', path: 'sys/health', tlsMax: 'TLSv1.2' }, { method: 'GET', path: 'sys/health', noCa: true }]);
  record('health-200', 'sys/health active, unsealed', '200', ok!.status, ok!.status === 200);
  record('tls13-only', 'TLS 1.2 client against tls_min_version=tls13', 'handshake refused', v12!.error ?? v12!.status, v12!.status === 0);
  record('tls-ca-only', 'client without the OpenBao CA', 'certificate refused (UNABLE_TO_VERIFY_LEAF_SIGNATURE / SELF_SIGNED…)', noCa!.error ?? noCa!.status, noCa!.status === 0);
  const internal = docker(['exec', 'exp-client-30', 'node', '-e', `require('net').connect(8201,'${BAO_IP}').on('connect',()=>{console.log('open');process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(0)})`]);
  record('internal-listener', 'in-container listener 127.0.0.1:8201 from another container', 'not reachable', internal.out.trim(), internal.out.trim() !== 'open');
}
{
  // 501: an uninitialized node.
  must(docker(['run', '-d', '--name', 'exp-bao-uninit', '--network', NET, '--ip', `${SUB}.74`, ...BAO_RUN.map((a) => a.replace('exp43a-baodata', 'exp43a-uninit').replace('exp43a-baoaudit', 'exp43a-uninit-audit')), IMAGES.bao, 'bao', 'server', '-config=/openbao/config/uninit.hcl']), 'uninit');
  await waitStatus('exp-bao-uninit');
  const r = docker(['exec', 'exp-bao-uninit', 'wget', '-S', '-O', '/dev/null', 'http://127.0.0.1:8201/v1/sys/health']);
  const code = /HTTP\/1\.1 (\d+)/.exec(r.err)?.[1];
  record('health-501', 'sys/health on an uninitialized node', '501', code, code === '501');
  docker(['rm', '-f', 'exp-bao-uninit']);
  docker(['volume', 'rm', '-f', 'exp43a-uninit', 'exp43a-uninit-audit']);
  record('health-standby', 'sys/health 429 / 472 / 473', 'not reproducible on one node (standby / DR / performance standby); classified per the OpenBao API docs', 'documented only', true);
}

// ---------------------------------------------------------------------------------------------------------------------
// 2. KV v2 (two mounts), stdin values, metadata delete destroys every version.
// ---------------------------------------------------------------------------------------------------------------------
must(R(['secrets', 'enable', '-path=platform', '-version=2', 'kv']), 'platform');
must(R(['secrets', 'enable', '-path=kv', '-version=2', 'kv']), 'kv');
{
  const v1 = randomBytes(16).toString('hex');
  must(R(['kv', 'put', '-mount=platform', 'server/demo', 'value=-'], v1), 'kv put stdin');
  const got = RJ<{ data: { data: { value: string } } }>(['kv', 'get', '-mount=platform', 'server/demo']);
  record('kv-stdin', '`bao kv put … field=-` reads the value from stdin', 'value stored exactly (no trailing newline added)', got.data.data.value === v1 ? 'exact' : 'differs', got.data.data.value === v1);
  must(R(['kv', 'patch', '-mount=platform', 'server/demo', 'other=-'], 'second'), 'kv patch');
  const both = RJ<{ data: { data: Record<string, string> } }>(['kv', 'get', '-mount=platform', 'server/demo']);
  record('kv-patch', '`bao kv patch … field=-` adds a field keeping the others', 'both fields', Object.keys(both.data.data).toSorted(), both.data.data.value === v1 && both.data.data.other === 'second');
  must(R(['kv', 'put', '-mount=kv', 'guling/t1/models/m1', 'apiKey=-'], 'one'), 'model v1');
  must(R(['kv', 'put', '-mount=kv', 'guling/t1/models/m1', 'apiKey=-'], 'two'), 'model v2');
  must(R(['kv', 'metadata', 'delete', '-mount=kv', 'guling/t1/models/m1']), 'metadata delete');
  const old = R(['kv', 'get', '-mount=kv', '-version=1', 'guling/t1/models/m1']);
  record('kv-metadata-delete', 'after `kv metadata delete`, read ?version=1', 'not found', old.code === 0 ? 'still readable' : 'not found', old.code !== 0);
}

// ---------------------------------------------------------------------------------------------------------------------
// 3. Transit: Ed25519 interop with node:crypto; existence check on keys/:name; parameter constraints; min versions.
// ---------------------------------------------------------------------------------------------------------------------
must(R(['secrets', 'enable', 'transit']), 'transit');
must(R(['write', 'transit/keys/guling-model-token', 'type=ed25519', 'exportable=false']), 'model key');
must(R(['write', 'transit/keys/guling-model-token/config', 'deletion_allowed=false']), 'model key config');
function spki(raw: string) {
  return createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(raw, 'base64')]), format: 'der', type: 'spki' });
}
function publicKeys(token: string, octet = 30): Map<number, ReturnType<typeof createPublicKey>> {
  const r = api1(octet, { method: 'GET', path: 'transit/keys/guling-model-token', token });
  const keys = (r.body as { data: { keys: Record<string, { public_key: string }> } }).data.keys;
  return new Map(Object.entries(keys).map(([v, k]) => [Number(v), spki(k.public_key)]));
}
{
  const msg = Buffer.from('guling-model-token-v3\0inst-1\0sim-orchestrator');
  const s = api1(30, { method: 'POST', path: 'transit/sign/guling-model-token', token: ROOT_TOKEN, body: { input: msg.toString('base64') } });
  const sig = (s.body as { data: { signature: string; key_version: number } }).data;
  const m = /^vault:v(\d+):([A-Za-z0-9+/=]+)$/.exec(sig.signature);
  const raw = Buffer.from(m?.[2] ?? '', 'base64');
  const ok = m !== null && raw.length === 64 && verify(null, msg, publicKeys(ROOT_TOKEN).get(Number(m[1]))!, raw);
  record('transit-ed25519-interop', 'Transit ed25519 signature verifies with node:crypto (raw public key → SPKI)', 'vault:v1:<base64 64 bytes>, verifies', { format: sig.signature.replace(/:[^:]+$/, ':…'), len: raw.length, key_version: sig.key_version, verifies: ok }, ok);
}

// Policies for the precise checks.
function policy(name: string, hcl: string): void {
  must(R(['policy', 'write', name, '-'], hcl), `policy ${name}`);
}
function makeToken(policies: string[], extra: string[] = []): string {
  return RJ<{ auth: { client_token: string } }>(['token', 'create', '-no-default-policy', '-ttl=30m', ...policies.map((p) => `-policy=${p}`), ...extra]).auth.client_token;
}
policy(
  'exp-kek-create',
  'path "transit/keys/+" { capabilities = ["create"] }',
);
{
  const t = makeToken(['exp-kek-create']);
  const r = api1(30, { method: 'POST', path: 'transit/keys/guling-tenant-00000000-0000-4000-8000-000000000000', token: t, body: { type: 'aes256-gcm96' } });
  record('transit-create-only', 'policy with only `create` on transit/keys/+: create a NEW key', 'observe: 2.4.4 has no existence check on keys/:name → every write needs update', r.status, r.status === 403);
}
policy(
  'exp-kek',
  `path "transit/keys/+" {
  capabilities = ["update"]
  allowed_parameters = { "type" = ["aes256-gcm96"] }
  denied_parameters = { "exportable" = [], "allow_plaintext_backup" = [], "deletion_allowed" = [] }
}`,
);
{
  const t = makeToken(['exp-kek']);
  const modelBefore = JSON.stringify((api1(30, { method: 'GET', path: 'transit/keys/guling-model-token', token: ROOT_TOKEN }).body as { data: unknown }).data);
  const [created, again, ed, exp, existing, cfg, rot, trim, derived] = api(30, [
    { method: 'POST', path: 'transit/keys/guling-tenant-11111111-1111-4111-8111-111111111111', token: t, body: { type: 'aes256-gcm96' } },
    { method: 'POST', path: 'transit/keys/guling-tenant-11111111-1111-4111-8111-111111111111', token: t, body: { type: 'aes256-gcm96' } },
    { method: 'POST', path: 'transit/keys/guling-tenant-22222222-2222-4222-8222-222222222222', token: t, body: { type: 'ed25519' } },
    { method: 'POST', path: 'transit/keys/guling-tenant-33333333-3333-4333-8333-333333333333', token: t, body: { type: 'aes256-gcm96', exportable: true } },
    { method: 'POST', path: 'transit/keys/guling-model-token', token: t, body: { type: 'aes256-gcm96' } },
    { method: 'POST', path: 'transit/keys/guling-model-token/config', token: t, body: { exportable: true } },
    { method: 'POST', path: 'transit/keys/guling-model-token/rotate', token: t },
    { method: 'POST', path: 'transit/keys/guling-model-token/trim', token: t, body: { min_available_version: 1 } },
    { method: 'POST', path: 'transit/keys/guling-tenant-55555555-5555-4555-8555-555555555555', token: t, body: { type: 'aes256-gcm96', derived: true } },
  ]);
  const modelAfter = JSON.stringify((api1(30, { method: 'GET', path: 'transit/keys/guling-model-token', token: ROOT_TOKEN }).body as { data: unknown }).data);
  record('transit-update-new', 'update + allowed type=aes256-gcm96: create a new key', '200', created!.status, created!.status === 200);
  record('transit-update-existing', 'update policy: POST keys/:name on an existing key (incl. the ed25519 guling-model-token)', 'no-op: 200 and the key unchanged', { status: [again!.status, existing!.status], unchanged: modelBefore === modelAfter }, modelBefore === modelAfter);
  record('transit-allowed-only-type', 'allowed_parameters lists only type: any other parameter (derived)', '403', derived!.status, derived!.status === 403);
  record('transit-allowed-type', 'allowed_parameters type=aes256-gcm96: type=ed25519', '403', ed!.status, ed!.status === 403);
  record('transit-denied-exportable', 'denied_parameters exportable', '403', exp!.status, exp!.status === 403);
  record('transit-config-rotate-trim', 'keys/+ does not reach /config, /rotate, /trim', '403 ×3', [cfg!.status, rot!.status, trim!.status], [cfg, rot, trim].every((x) => x!.status === 403));
}
{
  // Spec 020's assumption: a more specific path wins and capabilities do not merge.
  policy('exp-precedence', `path "transit/keys/+" { capabilities = ["update"] }\npath "transit/keys/guling-tenant-*" { capabilities = ["read"] }`);
  const t = makeToken(['exp-precedence']);
  const [mk, rd] = api(30, [
    { method: 'POST', path: 'transit/keys/guling-tenant-44444444-4444-4444-8444-444444444444', token: t, body: { type: 'aes256-gcm96' } },
    { method: 'GET', path: 'transit/keys/guling-tenant-11111111-1111-4111-8111-111111111111', token: t },
  ]);
  record('policy-precedence', 'keys/+ [update] vs keys/guling-tenant-* [read] on keys/guling-tenant-x', 'glob path wins, no merge: write 403, read 200', [mk!.status, rd!.status], mk!.status === 403 && rd!.status === 200);
}
{
  // min_decryption_version / min_encryption_version on an ed25519 key: public key listing, signing, verifying.
  const msg = Buffer.from('m');
  const v1sig = (api1(30, { method: 'POST', path: 'transit/sign/guling-model-token', token: ROOT_TOKEN, body: { input: msg.toString('base64') } }).body as { data: { signature: string } }).data.signature;
  must(R(['write', '-f', 'transit/keys/guling-model-token/rotate']), 'rotate');
  must(R(['write', 'transit/keys/guling-model-token/config', 'min_decryption_version=2', 'min_encryption_version=2']), 'min versions');
  const listed = [...publicKeys(ROOT_TOKEN).keys()].toSorted();
  const meta = (api1(30, { method: 'GET', path: 'transit/keys/guling-model-token', token: ROOT_TOKEN }).body as { data: Record<string, unknown> }).data;
  const [signOld, signNew, verifyOld] = api(30, [
    { method: 'POST', path: 'transit/sign/guling-model-token', token: ROOT_TOKEN, body: { input: msg.toString('base64'), key_version: 1 } },
    { method: 'POST', path: 'transit/sign/guling-model-token', token: ROOT_TOKEN, body: { input: msg.toString('base64') } },
    { method: 'POST', path: 'transit/verify/guling-model-token', token: ROOT_TOKEN, body: { input: msg.toString('base64'), signature: v1sig } },
  ]);
  const newVersion = Number(/^vault:v(\d+):/.exec((signNew!.body as { data: { signature: string } }).data.signature)?.[1]);
  record('transit-min-versions-list', 'GET keys/:name after min_decryption_version=2: which public keys are listed', 'observe (gateway filters by min_decryption_version if v1 remains)', { listed, min_decryption_version: meta.min_decryption_version, min_encryption_version: meta.min_encryption_version, latest_version: meta.latest_version }, true);
  record('transit-min-versions-sign', 'sign with key_version=1 below min_encryption_version; default signs latest', 'old refused (400), new uses v2', { old: signOld!.status, newVersion }, signOld!.status >= 400 && newVersion === 2);
  record('transit-min-versions-verify', 'transit/verify of a v1 signature below min_decryption_version', 'refused / invalid', { status: verifyOld!.status, body: verifyOld!.body }, verifyOld!.status >= 400 || (verifyOld!.body as { data?: { valid?: boolean } }).data?.valid === false);
  writeFileSync(resolve(WORK, 'min-versions.json'), JSON.stringify({ listed, meta }, null, 2));
}
{
  const del = api1(30, { method: 'DELETE', path: 'transit/keys/guling-model-token', token: ROOT_TOKEN });
  record('transit-deletion-allowed', 'DELETE a key with deletion_allowed=false (root)', 'refused (400)', del.status, del.status === 400);
}

// ---------------------------------------------------------------------------------------------------------------------
// 4. Token accessors need sudo; default policy absent with token_no_default_policy.
// ---------------------------------------------------------------------------------------------------------------------
policy('exp-acc-list', 'path "auth/token/accessors" { capabilities = ["list"] }');
policy('exp-acc-sudo', 'path "auth/token/accessors" { capabilities = ["list", "sudo"] }');
{
  const [a, b] = [makeToken(['exp-acc-list']), makeToken(['exp-acc-sudo'])];
  const [la, lb] = [api1(30, { method: 'LIST', path: 'auth/token/accessors', token: a }), api1(30, { method: 'LIST', path: 'auth/token/accessors', token: b })];
  record('accessors-sudo', 'LIST auth/token/accessors needs sudo', 'list only: 403; list+sudo: 200', [la.status, lb.status], la.status === 403 && lb.status === 200);
}

// ---------------------------------------------------------------------------------------------------------------------
// 5. AppRole bound to the service address (secret_id_bound_cidrs, token_bound_cidrs) on a Docker bridge.
// ---------------------------------------------------------------------------------------------------------------------
must(R(['auth', 'enable', 'approle']), 'approle');
policy('exp-svc', `path "auth/token/renew-self" { capabilities = ["update"] }\npath "auth/token/lookup-self" { capabilities = ["read"] }\npath "platform/data/server/*" { capabilities = ["read"] }`);
must(R(['write', 'auth/approle/role/guling-server', 'token_policies=exp-svc', 'token_no_default_policy=true', `secret_id_bound_cidrs=${SUB}.30/32`, `token_bound_cidrs=${SUB}.30/32`, 'token_ttl=1h', 'token_max_ttl=24h', 'secret_id_ttl=0', 'token_type=service']), 'role');
{
  const roleId = RJ<{ data: { role_id: string } }>(['read', 'auth/approle/role/guling-server/role-id']).data.role_id;
  const secretId = RJ<{ data: { secret_id: string; secret_id_accessor: string } }>(['write', '-f', 'auth/approle/role/guling-server/secret-id']).data;
  const login = (octet: number) => api1(octet, { method: 'POST', path: 'auth/approle/login', body: { role_id: roleId, secret_id: secretId.secret_id } });
  const here = login(30);
  const there = login(31);
  const tok = (here.body as { auth?: { client_token: string; policies: string[]; token_policies: string[]; lease_duration: number; accessor: string; metadata: Record<string, string> } }).auth;
  record('approle-bound-login', 'login with the secret_id from the bound address / another address', '200 / 400-403', [here.status, there.status], here.status === 200 && there.status >= 400);
  record('approle-no-default', 'token_no_default_policy=true: token policies', 'only the service policy', tok?.policies, JSON.stringify(tok?.policies) === '["exp-svc"]');
  record('approle-ttl', 'token lease_duration with token_ttl=1h', '3600', tok?.lease_duration, tok?.lease_duration === 3600);
  record('approle-token-meta', 'login token metadata', 'role_name present (used to find tokens by role at revoke-accessor time)', tok?.metadata, tok?.metadata?.role_name === 'guling-server');
  const [use30, use31] = [api1(30, { method: 'GET', path: 'auth/token/lookup-self', token: tok!.client_token }), api1(31, { method: 'GET', path: 'auth/token/lookup-self', token: tok!.client_token })];
  record('approle-token-bound', 'using the issued token from the bound address / another address', '200 / 403', [use30.status, use31.status], use30.status === 200 && use31.status === 403);
  const renew = api1(30, { method: 'POST', path: 'auth/token/renew-self', token: tok!.client_token, body: {} });
  record('approle-renew', 'renew-self with explicit policy grant', '200', renew.status, renew.status === 200);
  // Accessor lookup by an ops token: role_name in meta.
  const look = RJ<{ data: { meta: Record<string, string> } }>(['write', 'auth/token/lookup-accessor', `accessor=${tok!.accessor}`]);
  record('accessor-meta', 'lookup-accessor meta.role_name', 'guling-server', look.data.meta?.role_name, look.data.meta?.role_name === 'guling-server');
  must(R(['write', 'auth/token/revoke-accessor', `accessor=${tok!.accessor}`]), 'revoke-accessor');
  const after = api1(30, { method: 'GET', path: 'auth/token/lookup-self', token: tok!.client_token });
  record('revoke-accessor', 'token after revoke-accessor', '403', after.status, after.status === 403);
  // lookup-self on a revoked token is 403 (classified fatal).
}

// ---------------------------------------------------------------------------------------------------------------------
// 6. PostgreSQL: SCRAM, pg_hba by source, guling_bao with ADMIN OPTION, the database engine with static roles.
// ---------------------------------------------------------------------------------------------------------------------
const OWNER_PW = randomBytes(18).toString('base64url');
saveSecret('pg_owner', OWNER_PW);
const PG_RUN = ['-e', 'POSTGRES_DB=guling', '-e', 'POSTGRES_USER=guling_owner', '-e', 'POSTGRES_PASSWORD_FILE=/run/s/pg_owner', '-v', `${WORK}/pg_owner:/run/s/pg_owner:ro`, '-v', `${HERE}/pg_hba.conf:/etc/postgresql/pg_hba.conf:ro`];
const PG_CMD = ['postgres', '-c', 'hba_file=/etc/postgresql/pg_hba.conf', '-c', 'password_encryption=scram-sha-256', '-c', 'log_statement=all'];
async function waitPg(name: string): Promise<boolean> {
  for (let i = 0; i < 90; i++) {
    if (docker(['exec', name, 'pg_isready', '-U', 'guling_owner', '-d', 'guling']).code === 0 && docker(['exec', name, 'psql', '-U', 'guling_owner', '-d', 'guling', '-Atc', 'select 1']).code === 0) return true;
    if (docker(['inspect', '-f', '{{.State.Running}}', name]).out.trim() !== 'true') return false;
    await sleep(1000);
  }
  return false;
}
{
  // Minimal capabilities for the postgres image (fresh volume init + restart).
  const tries: string[][] = [
    ['CHOWN', 'SETUID', 'SETGID', 'FOWNER', 'DAC_OVERRIDE'],
    ['CHOWN', 'SETUID', 'SETGID', 'FOWNER'],
    ['CHOWN', 'SETUID', 'SETGID', 'DAC_OVERRIDE'],
    ['SETUID', 'SETGID', 'DAC_OVERRIDE'],
    ['SETUID', 'SETGID'],
  ];
  const results: Record<string, boolean> = {};
  for (const caps of tries) {
    docker(['rm', '-f', 'exp-pg-caps']);
    docker(['volume', 'rm', '-f', 'exp43a-pgcaps']);
    must(docker(['run', '-d', '--name', 'exp-pg-caps', '--network', NET, ...PG_RUN, '-v', 'exp43a-pgcaps:/var/lib/postgresql/data', '--cap-drop', 'ALL', ...caps.flatMap((c) => ['--cap-add', c]), '--security-opt', 'no-new-privileges:true', IMAGES.pg, ...PG_CMD]), 'pg caps');
    let ok = await waitPg('exp-pg-caps');
    if (ok) {
      docker(['restart', 'exp-pg-caps']);
      ok = await waitPg('exp-pg-caps');
    }
    results[caps.join(',')] = ok;
  }
  docker(['rm', '-f', 'exp-pg-caps']);
  docker(['volume', 'rm', '-f', 'exp43a-pgcaps']);
  record('pg-caps', 'postgres with cap_drop ALL: which cap_add sets initialise and restart', 'CHOWN,SETUID,SETGID,FOWNER,DAC_OVERRIDE works; observe the minimum', results, results['CHOWN,SETUID,SETGID,FOWNER,DAC_OVERRIDE'] === true);
}
must(docker(['run', '-d', '--name', PG, '--network', NET, '--ip', PG_IP, ...PG_RUN, '-v', 'exp43a-pgdata:/var/lib/postgresql/data', '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'SETUID', '--cap-add', 'SETGID', '--cap-add', 'FOWNER', '--cap-add', 'DAC_OVERRIDE', '--security-opt', 'no-new-privileges:true', IMAGES.pg, ...PG_CMD]), 'pg');
if (!(await waitPg(PG))) throw new Error('postgres did not start');
function psql(sql: string): Run2 {
  return docker(['exec', '-i', PG, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'guling_owner', '-d', 'guling', '-Atq'], sql);
}
type Run2 = ReturnType<typeof docker>;
must(
  psql(`
create role guling_app login nosuperuser nocreatedb nocreaterole nobypassrls noinherit;
create role guling_dataplane login nosuperuser nocreatedb nocreaterole nobypassrls noinherit;
create role guling_bao login nosuperuser nocreatedb createrole nobypassrls noinherit;
grant guling_app, guling_dataplane to guling_bao with admin option, inherit false, set false;
create table t (id int); grant select on t to guling_app;
`),
  'roles',
);
const BAO_PW = randomBytes(24).toString('base64url');
must(psql(`alter role guling_bao password '${scramVerifier(BAO_PW)}'`), 'bao pw');
{
  const caps = psql(`
set role guling_bao;
select 'admin-self-grant:' || (select count(*) from pg_auth_members m join pg_roles r on r.oid=m.roleid where r.rolname='guling_app');
grant guling_app to guling_bao with set true;
set role guling_app; select 'set-role-ok:' || current_user; reset role; set role guling_bao;
`);
  record('pg-bao-equivalent', 'guling_bao (ADMIN OPTION, INHERIT FALSE, SET FALSE) can grant itself SET TRUE and SET ROLE', 'yes (equivalent to the service roles)', caps.code === 0 && caps.out.includes('set-role-ok:guling_app') ? 'set role succeeded' : caps.err.slice(0, 200), caps.code === 0 && caps.out.includes('set-role-ok:guling_app'));
  must(psql('revoke guling_app from guling_bao cascade; grant guling_app to guling_bao with admin option, inherit false, set false;'), 'reset grant');
  const su = psql(`set role guling_bao; alter role guling_app superuser;`);
  const br = psql(`set role guling_bao; alter role guling_app bypassrls;`);
  const ow = psql(`set role guling_bao; alter role guling_owner password 'x';`);
  record('pg-bao-limits', 'guling_bao cannot grant SUPERUSER / BYPASSRLS or alter the owner', 'all refused', [su.code, br.code, ow.code], su.code !== 0 && br.code !== 0 && ow.code !== 0);
}
// Database engine.
must(R(['secrets', 'enable', 'database']), 'database');
{
  const cfg = R(
    ['write', 'database/config/guling', '-'],
    JSON.stringify({
      plugin_name: 'postgresql-database-plugin',
      connection_url: `postgresql://{{username}}:{{password}}@${PG_IP}:5432/guling?sslmode=disable`,
      username: 'guling_bao',
      password: BAO_PW,
      password_authentication: 'scram-sha-256',
      verify_connection: true,
      allowed_roles: ['guling-app', 'guling-dataplane'],
    }),
  );
  record('db-config-scram', 'database/config with password_authentication=scram-sha-256, verify_connection', 'accepted (connects as guling_bao from the OpenBao address)', cfg.code === 0 ? 'ok' : cfg.err.slice(0, 300), cfg.code === 0);
  const v0 = psql(`select rolpassword from pg_authid where rolname='guling_bao'`).out.trim();
  const rr = R(['write', '-f', 'database/rotate-root/guling']);
  const v1 = psql(`select rolpassword from pg_authid where rolname='guling_bao'`).out.trim();
  record('db-rotate-root', 'rotate-root replaces the bootstrap password (SCRAM verifier changes)', 'rotated', { rotate: rr.code, changed: v0 !== v1, scram: v1.startsWith('SCRAM-SHA-256$') }, rr.code === 0 && v0 !== v1 && v1.startsWith('SCRAM-SHA-256$'));
}
function pgFrom(octet: number, user: string, password: string): boolean {
  const js = `import pg from '/pnpm/pg@8.16.3/node_modules/pg/lib/index.js';let i='';for await(const c of process.stdin)i+=c;const {user,password,host}=JSON.parse(i);const c=new pg.Client({host,port:5432,user,password,database:'guling'});try{await c.connect();await c.query('select 1');console.log('ok')}catch(e){console.log('fail:'+(e.code??e.message))}finally{await c.end().catch(()=>{})}`;
  writeFileSync(resolve(WORK, 'pgclient.mjs'), js);
  const r = docker(['exec', '-i', `exp-client-${octet}`, 'node', '/ca/pgclient.mjs'], JSON.stringify({ user, password, host: PG_IP }));
  return r.out.trim() === 'ok';
}
{
  // Static role: immediate rotation on creation; skip_import_rotation acceptance; SCRAM verifier in the statement.
  const before = psql(`select coalesce(rolpassword,'<null>') from pg_authid where rolname='guling_app'`).out.trim();
  const mk = R(['write', 'database/static-roles/guling-app', 'db_name=guling', 'username=guling_app', 'rotation_period=720h']);
  const after = psql(`select coalesce(rolpassword,'<null>') from pg_authid where rolname='guling_app'`).out.trim();
  record('static-role-immediate', 'creating a static role rotates the password at once', 'rolpassword changes from null to a SCRAM verifier', { created: mk.code, before: before === '<null>' ? 'null' : 'set', afterIsScram: after.startsWith('SCRAM-SHA-256$4096:') }, mk.code === 0 && after.startsWith('SCRAM-SHA-256$4096:'));
  const skip = R(['write', '-format=json', 'database/static-roles/guling-dataplane', 'db_name=guling', 'username=guling_dataplane', 'rotation_period=720h', 'skip_import_rotation=true']);
  const dpAfter = psql(`select coalesce(rolpassword,'<null>') from pg_authid where rolname='guling_dataplane'`).out.trim();
  const readBack = R(['read', '-format=json', 'database/static-roles/guling-dataplane']);
  record('skip-import-rotation', 'static role with skip_import_rotation=true', 'observe: whether 2.4.4 knows the field (the bootstrap refuses it either way)', { write: skip.code, err: skip.err.slice(0, 200), rotated: dpAfter !== '<null>', readBackHasField: readBack.out.includes('skip_import_rotation') }, true);
  const creds = RJ<{ data: { password: string; username: string; ttl: number } }>(['read', 'database/static-creds/guling-app']);
  const loginOk = pgFrom(30, 'guling_app', creds.data.password);
  const loginOther = pgFrom(31, 'guling_app', creds.data.password);
  record('pg-hba-source', 'guling_app with the current password from its address (.30) / another (.31)', 'ok / refused', [loginOk, loginOther], loginOk && !loginOther);
  const logs = docker(['logs', PG]);
  const leaked = (logs.out + logs.err).includes(creds.data.password) || (logs.out + logs.err).includes(BAO_PW);
  record('scram-no-plaintext-in-log', 'log_statement=all: does the static-role password or the bootstrap guling_bao password appear in the PostgreSQL log', 'no (verifier only)', leaked ? 'LEAKED' : 'absent', !leaked);
  // Rotation keeps existing connections; old password fails for new ones.
  const before2 = creds.data.password;
  must(R(['write', '-f', 'database/rotate-role/guling-app']), 'rotate-role');
  const creds2 = RJ<{ data: { password: string } }>(['read', 'database/static-creds/guling-app']);
  record('rotate-role', 'rotate-role: new password works, old fails', 'new ok, old refused', [pgFrom(30, 'guling_app', creds2.data.password), pgFrom(30, 'guling_app', before2)], pgFrom(30, 'guling_app', creds2.data.password) && !pgFrom(30, 'guling_app', before2));
  const v1 = psql(`select rolpassword from pg_authid where rolname='guling_app'`).out.trim();
  must(psql(`alter role guling_app nosuperuser nocreatedb nocreaterole nobypassrls noinherit login`), 're-run role attributes');
  const v2 = psql(`select rolpassword from pg_authid where rolname='guling_app'`).out.trim();
  record('alter-role-keeps-password', 'ALTER ROLE attributes (as a migration would) keeps the SCRAM verifier', 'unchanged', v1 === v2 ? 'unchanged' : 'changed', v1 === v2);
}

// ---------------------------------------------------------------------------------------------------------------------
// 7. pg 8.16.3: function password and maxLifetimeSeconds.
// ---------------------------------------------------------------------------------------------------------------------
{
  const js = `import pg from '/pnpm/pg@8.16.3/node_modules/pg/lib/index.js';let i='';for await(const c of process.stdin)i+=c;const {password,host}=JSON.parse(i);let calls=0;const pool=new pg.Pool({host,port:5432,user:'guling_app',database:'guling',max:2,maxLifetimeSeconds:2,password:async()=>{calls++;return password}});const pids=new Set();for(let k=0;k<3;k++){const r=await pool.query('select pg_backend_pid() p');pids.add(r.rows[0].p);await new Promise(r=>setTimeout(r,1500))}await pool.end();console.log(JSON.stringify({calls,pids:pids.size,version:(await import('/pnpm/pg@8.16.3/node_modules/pg/package.json',{with:{type:'json'}})).default.version}))`;
  writeFileSync(resolve(WORK, 'pgpool.mjs'), js);
  const pw = RJ<{ data: { password: string } }>(['read', 'database/static-creds/guling-app']).data.password;
  const r = docker(['exec', '-i', 'exp-client-30', 'node', '/ca/pgpool.mjs'], JSON.stringify({ password: pw, host: PG_IP }));
  let o: { calls: number; pids: number; version: string } | undefined;
  try {
    o = JSON.parse(r.out) as typeof o;
  } catch {
    o = undefined;
  }
  record('pg-function-password', 'pg.Pool password: async () => string is called per new connection; maxLifetimeSeconds recycles', 'calls ≥ 2 and > 1 backend pid over 4.5 s with a 2 s lifetime', o ?? r.err.slice(0, 300), o !== undefined && o.calls >= 2 && o.pids >= 2);
}

// ---------------------------------------------------------------------------------------------------------------------
// 8. Audit device: unwritable → requests refused (fail closed).
// ---------------------------------------------------------------------------------------------------------------------
{
  const t = makeToken(['exp-svc']);
  const ok = api1(30, { method: 'GET', path: 'auth/token/lookup-self', token: t });
  // Make the audit file unwritable for the openbao user: move it away, lock the directory, ask OpenBao to reopen.
  must(docker(['exec', '-u', 'openbao', BAO, 'sh', '-c', 'mv /openbao/logs/audit.log /openbao/logs/audit.log.1 && chmod 0500 /openbao/logs && pkill -HUP -x bao || kill -HUP $(pidof bao)']), 'audit break');
  await sleep(1500);
  const broken = api1(30, { method: 'GET', path: 'auth/token/lookup-self', token: t });
  const health = api1(30, { method: 'GET', path: 'sys/health' });
  must(docker(['exec', '-u', 'openbao', BAO, 'sh', '-c', 'chmod 0700 /openbao/logs && (pkill -HUP -x bao || kill -HUP $(pidof bao))']), 'audit restore');
  await sleep(1500);
  const restored = api1(30, { method: 'GET', path: 'auth/token/lookup-self', token: t });
  record('audit-fail-closed', 'audit device cannot write: authenticated request / sys/health / after restore', 'request refused (5xx); health still answers; restored → 200', [ok.status, broken.status, health.status, restored.status], ok.status === 200 && broken.status >= 500 && restored.status === 200);
  const logged = docker(['exec', BAO, 'sh', '-c', `grep -c '${t}' /openbao/logs/audit.log /openbao/logs/audit.log.1 || true`]);
  record('audit-hmac', 'audit log contains the client token in clear?', 'no (HMAC)', logged.out.trim(), !/:[1-9]/.test(logged.out));
}

// ---------------------------------------------------------------------------------------------------------------------
// 9. Seal: health 503, service token use refused.
// ---------------------------------------------------------------------------------------------------------------------
{
  const t = makeToken(['exp-svc']);
  must(R(['operator', 'seal']), 'seal');
  const [h, l] = api(30, [{ method: 'GET', path: 'sys/health' }, { method: 'GET', path: 'auth/token/lookup-self', token: t }]);
  record('seal', 'after `bao operator seal`: sys/health / lookup-self', '503 / 503', [h!.status, l!.status], h!.status === 503 && l!.status === 503);
  unseal();
  await waitStatus();
}

// ---------------------------------------------------------------------------------------------------------------------
// 10. Raft snapshot and restore into a fresh node.
// ---------------------------------------------------------------------------------------------------------------------
{
  const snap = R(['operator', 'raft', 'snapshot', 'save', '/tmp/snap.bin']);
  const copy = docker(['exec', BAO, 'sh', '-c', 'sha256sum /tmp/snap.bin && wc -c < /tmp/snap.bin']);
  record('raft-snapshot', '`bao operator raft snapshot save` inside the container (tmpfs) → file', 'ok', { code: snap.code, info: copy.out.trim().split('\n')[1] }, snap.code === 0);
  const pre = RJ<{ data: { data: { value: string } } }>(['kv', 'get', '-mount=platform', 'server/demo']).data.data.value;
  // Bring up a fresh node, init it, then force-restore the snapshot (the unseal key and root token of the old cluster apply).
  docker(['exec', BAO, 'sh', '-c', 'cat /tmp/snap.bin']);
  const bin = docker(['exec', BAO, 'base64', '/tmp/snap.bin']).out;
  docker(['rm', '-f', BAO]);
  docker(['volume', 'rm', '-f', 'exp43a-baodata']);
  must(docker(['volume', 'create', 'exp43a-baodata']), 'vol');
  // A fresh volume is root-owned only when the mount point did not exist in the image; /openbao/file exists (openbao-owned).
  startBao('bootstrap.hcl');
  await waitStatus();
  const fresh = baoJson<{ unseal_keys_b64: string[]; root_token: string }>('none', ['operator', 'init', '-key-shares=1', '-key-threshold=1']);
  must(bao('none', ['write', '-format=json', 'sys/unseal', '-'], JSON.stringify({ key: fresh.unseal_keys_b64[0] })), 'unseal fresh');
  await waitStatus();
  await sleep(2000);
  must(docker(['exec', '-i', BAO, 'sh', '-c', 'base64 -d > /tmp/snap.bin'], bin), 'copy snapshot');
  const restore = bao(fresh.root_token, ['operator', 'raft', 'snapshot', 'restore', '-force', '/tmp/snap.bin']);
  await sleep(2000);
  const s = await waitStatus();
  if (s.status.sealed === true) unseal();
  await waitStatus();
  await sleep(1500);
  const post = bao(ROOT_TOKEN, ['kv', 'get', '-format=json', '-mount=platform', 'server/demo']);
  const value = post.code === 0 ? (JSON.parse(post.out) as { data: { data: { value: string } } }).data.data.value : undefined;
  record('raft-restore', 'restore -force into a fresh node: old unseal key and root token apply, data intact', 'value equal', { restore: restore.code, sealedAfter: s.status.sealed, equal: value === pre }, restore.code === 0 && value === pre);
}

// ---------------------------------------------------------------------------------------------------------------------
// 11. SeaweedFS 4.53: gRPC mTLS with a dedicated issuer + allowed_commonNames; JWT for volume / filer writes.
// ---------------------------------------------------------------------------------------------------------------------
{
  must(R(['secrets', 'enable', '-path=pki-seaweed', '-max-lease-ttl=87600h', 'pki']), 'pki-seaweed');
  const sca = RJ<{ data: { certificate: string } }>(['write', 'pki-seaweed/root/generate/internal', 'common_name=guling-seaweed-ca', 'key_type=ec', 'key_bits=256', 'ttl=87600h']).data.certificate;
  must(R(['write', 'pki-seaweed/roles/seaweedfs', 'allowed_domains=seaweedfs.internal', 'allow_bare_domains=true', 'allow_subdomains=false', 'allow_ip_sans=false', 'server_flag=true', 'client_flag=true', 'key_type=ec', 'key_bits=256', 'max_ttl=2160h']), 'seaweed role');
  const cert = RJ<{ data: { certificate: string; private_key: string } }>(['write', 'pki-seaweed/issue/seaweedfs', 'common_name=seaweedfs.internal', 'ttl=2160h']).data;
  const wrongCa = RJ<{ data: { certificate: string; private_key: string } }>(['write', 'pki/issue/openbao-server', `ip_sans=${SUB}.31`, 'ttl=1h']).data;
  must(R(['write', 'pki-seaweed/roles/other', 'allowed_domains=other.internal', 'allow_bare_domains=true', 'client_flag=true', 'key_type=ec', 'key_bits=256']), 'other role');
  const otherCn = RJ<{ data: { certificate: string; private_key: string } }>(['write', 'pki-seaweed/issue/other', 'common_name=other.internal', 'ttl=1h']).data;
  const jwt = randomBytes(32).toString('base64');
  const dir = resolve(WORK, 'seaweed');
  docker(['run', '--rm', '-v', `${WORK}:/w`, 'alpine:3.22', 'sh', '-c', 'mkdir -p /w/seaweed && chmod 755 /w/seaweed']);
  const files: Record<string, string> = { 'ca.pem': sca + '\n', 'cert.pem': cert.certificate + '\n', 'key.pem': cert.private_key + '\n', 'wrong-cert.pem': wrongCa.certificate, 'wrong-key.pem': wrongCa.private_key, 'other-cert.pem': otherCn.certificate, 'other-key.pem': otherCn.private_key };
  for (const [n, v] of Object.entries(files)) writeFileSync(resolve(dir, n), v, { mode: 0o644 });
  const sec = ['[jwt.signing]', `key = "${jwt}"`, 'expires_after_seconds = 10', '[jwt.filer_signing]', `key = "${jwt}x"`, 'expires_after_seconds = 10', '[access]', 'ui = false', '[grpc]', 'ca = "/etc/seaweedfs/tls/ca.pem"'];
  for (const c of ['master', 'volume', 'filer', 's3']) sec.push(`[grpc.${c}]`, 'cert = "/etc/seaweedfs/tls/cert.pem"', 'key = "/etc/seaweedfs/tls/key.pem"', 'allowed_commonNames = "seaweedfs.internal"');
  sec.push('[grpc.client]', 'cert = "/etc/seaweedfs/tls/cert.pem"', 'key = "/etc/seaweedfs/tls/key.pem"');
  writeFileSync(resolve(dir, 'security.toml'), sec.join('\n') + '\n', { mode: 0o644 });
  const s3 = { identities: [{ name: 'admin', credentials: [{ accessKey: 'exp-admin', secretKey: 'exp-admin-secret-synthetic' }], actions: ['Admin', 'Read', 'Write', 'List'] }] };
  writeFileSync(resolve(dir, 's3.json'), JSON.stringify(s3), { mode: 0o644 });
  must(
    docker(['run', '-d', '--name', 'exp-seaweed', '--network', NET, '--ip', `${SUB}.10`, '--user', '1000:1000', '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '-v', 'exp43a-seaweed:/data', '-v', `${dir}/security.toml:/etc/seaweedfs/security.toml:ro`, '-v', `${dir}/s3.json:/etc/seaweedfs/s3.json:ro`, '-v', `${dir}:/etc/seaweedfs/tls:ro`, IMAGES.seaweed, 'server', '-dir=/data', '-s3', '-s3.config=/etc/seaweedfs/s3.json', '-s3.iam=false', '-s3.port.iceberg=0', '-s3.port.lance=0', '-ip=127.0.0.1', '-ip.bind=127.0.0.1', '-s3.ip.bind=0.0.0.0', '-master.volumeSizeLimitMB=256', '-volume.max=8']),
    'seaweed',
  );
  let s3up = false;
  for (let i = 0; i < 60 && !s3up; i++) {
    const r = docker(['exec', 'exp-seaweed', 'sh', '-c', "wget -S -O /dev/null http://127.0.0.1:8333/ 2>&1 | grep -q 'HTTP/1.1 403'"]);
    s3up = r.code === 0;
    if (!s3up) await sleep(1000);
  }
  record('seaweed-start', 'SeaweedFS 4.53 with security.toml (mTLS on master/volume/filer/s3 gRPC, JWT) starts; S3 answers', 'S3 403 for anonymous', s3up ? 'up' : docker(['logs', '--tail', '30', 'exp-seaweed']).err.slice(-800), s3up);
  // gRPC 18333 from another container: no cert / wrong issuer / wrong CN / right cert.
  const tlsJs = `import tls from 'node:tls';import {readFileSync} from 'node:fs';const d='/ca/seaweed/';const tryit=(c,k)=>new Promise(r=>{const s=tls.connect({host:'${SUB}.10',port:18333,ALPNProtocols:['h2'],ca:readFileSync(d+'ca.pem'),checkServerIdentity:()=>undefined,...(c?{cert:readFileSync(d+c),key:readFileSync(d+k)}:{})});s.on('secureConnect',()=>{s.write(Buffer.from('PRI * HTTP/2.0\\r\\n\\r\\nSM\\r\\n\\r\\n'));s.write(Buffer.from([0,0,0,4,0,0,0,0,0]));});let got=false;s.on('data',()=>{got=true;s.destroy();r('h2-ok')});s.on('error',e=>r('err:'+(e.code??e.message)));s.on('close',()=>{if(!got)r('closed')});setTimeout(()=>{s.destroy();r(got?'h2-ok':'timeout')},4000)});console.log(JSON.stringify({none:await tryit(),wrongIssuer:await tryit('wrong-cert.pem','wrong-key.pem'),wrongCn:await tryit('other-cert.pem','other-key.pem'),right:await tryit('cert.pem','key.pem')}))`;
  writeFileSync(resolve(WORK, 'tlsclient.mjs'), tlsJs);
  const g = JSON.parse(docker(['exec', 'exp-client-31', 'node', '/ca/tlsclient.mjs']).out || '{}') as Record<string, string>;
  record('seaweed-grpc-mtls', '18333 gRPC from another container: no client cert / other issuer / other CN / seaweedfs.internal', 'refused ×3, right cert gets an HTTP/2 answer', g, g.none !== 'h2-ok' && g.wrongIssuer !== 'h2-ok' && g.wrongCn !== 'h2-ok' && g.right === 'h2-ok');
  // JWT: write to the volume server without a JWT (assign via master returns a fid + auth); filer write / delete without JWT.
  // The master's HTTP /dir/assign does not return an "auth" field in 4.53 (observed); mint the HS256 file-id JWT with the key.
  const assign = JSON.parse(docker(['exec', 'exp-seaweed', 'curl', '-s', 'http://127.0.0.1:9333/dir/assign']).out) as { fid: string; url: string; auth?: string };
  const unsigned = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ fid: assign.fid, exp: Math.floor(Date.now() / 1000) + 10 })}`;
  const jwtTok = `${unsigned}.${createHmac('sha256', jwt).update(unsigned).digest('base64url')}`;
  const post = (auth: string) => docker(['exec', 'exp-seaweed', 'sh', '-c', `echo x | curl -s -o /dev/null -w '%{http_code}' ${auth} -F file=@- http://${assign.url}/${assign.fid}`]).out.trim();
  const v = { assignAuthField: assign.auth === undefined ? 'absent' : 'present', nojwt: post(''), wrongKey: post(`-H 'Authorization: BEARER ${unsigned}.AAAA'`), jwt: post(`-H 'Authorization: BEARER ${jwtTok}'`) };
  const filer = docker(['exec', 'exp-seaweed', 'sh', '-c', `echo "put:$(echo x | curl -s -o /dev/null -w '%{http_code}' -F file=@- http://127.0.0.1:8888/exp/a.txt)"; echo "del:$(curl -s -o /dev/null -w '%{http_code}' -X DELETE http://127.0.0.1:8888/buckets)"`]);
  const f = Object.fromEntries(filer.out.trim().split('\n').map((l) => l.split(':') as [string, string]));
  record('seaweed-volume-jwt', 'volume write without a JWT / with a wrongly signed one / with an HS256 fid JWT signed by jwt.signing.key', '401 / 401 / 201', v, v.nojwt === '401' && v.wrongKey === '401' && v.jwt === '201');
  record('seaweed-filer-jwt', 'filer HTTP write and delete without a JWT', '401 / 401', f, f.put === '401' && f.del === '401');
  // S3 put still works (the gateway signs filer JWTs itself).
  const s3js = `import {createHash,createHmac} from 'node:crypto';const host='${SUB}.10:8333';const ak='exp-admin',sk='exp-admin-secret-synthetic';const h=(d)=>createHash('sha256').update(d).digest('hex');const hm=(k,d)=>createHmac('sha256',k).update(d).digest();async function req(method,path,body=''){const now=new Date();const amz=now.toISOString().replace(/[-:]/g,'').replace(/\\.\\d+/,'');const day=amz.slice(0,8);const ph=h(body);const ch='host:'+host+'\\nx-amz-content-sha256:'+ph+'\\nx-amz-date:'+amz+'\\n';const sh='host;x-amz-content-sha256;x-amz-date';const cr=[method,path,'',ch,sh,ph].join('\\n');const scope=day+'/us-east-1/s3/aws4_request';const sts=['AWS4-HMAC-SHA256',amz,scope,h(cr)].join('\\n');let k=hm('AWS4'+sk,day);k=hm(k,'us-east-1');k=hm(k,'s3');k=hm(k,'aws4_request');const sig=createHmac('sha256',k).update(sts).digest('hex');const r=await fetch('http://'+host+path,{method,body:method==='PUT'&&body?body:undefined,headers:{'x-amz-date':amz,'x-amz-content-sha256':ph,authorization:'AWS4-HMAC-SHA256 Credential='+ak+'/'+scope+', SignedHeaders='+sh+', Signature='+sig}});return r.status}console.log(JSON.stringify({bucket:await req('PUT','/expb'),put:await req('PUT','/expb/o.txt','hello'),get:await req('GET','/expb/o.txt')}))`;
  writeFileSync(resolve(WORK, 's3client.mjs'), s3js);
  const s3r = JSON.parse(docker(['exec', 'exp-client-31', 'node', '/ca/s3client.mjs']).out || '{}') as Record<string, number>;
  record('seaweed-s3-with-jwt', 'S3 bucket create / put / get with JWT and mTLS enabled', '200 ×3', s3r, s3r.bucket === 200 && s3r.put === 200 && s3r.get === 200);
}

// ---------------------------------------------------------------------------------------------------------------------
// 11b. Signal forwarding under cap_drop ALL: valkey (tini) and openbao (dumb-init) forward signals to a non-root child.
// ---------------------------------------------------------------------------------------------------------------------
{
  const tryValkey = async (caps: string[]) => {
    docker(['rm', '-f', 'exp-valkey']);
    must(docker(['run', '-d', '--name', 'exp-valkey', '--network', NET, '--cap-drop', 'ALL', ...caps.flatMap((c) => ['--cap-add', c]), '--security-opt', 'no-new-privileges:true', 'valkey/valkey:8.1-alpine', 'valkey-server', '--requirepass', 'synthetic-pass', '--appendonly', 'yes']), 'valkey');
    await sleep(2500);
    docker(['restart', 'exp-valkey']);
    await sleep(2500);
    const ok = docker(['exec', '-e', 'REDISCLI_AUTH=synthetic-pass', 'exp-valkey', 'valkey-cli', 'ping']).out.trim() === 'PONG';
    docker(['rm', '-f', 'exp-valkey']);
    return ok;
  };
  const v = { 'SETUID,SETGID': await tryValkey(['SETUID', 'SETGID']), 'SETUID,SETGID,KILL,DAC_READ_SEARCH': await tryValkey(['SETUID', 'SETGID', 'KILL', 'DAC_READ_SEARCH']) };
  record('valkey-caps', 'valkey with cap_drop ALL survives a restart (tini forwards SIGTERM; entrypoint find in appendonlydir)', 'SETUID,SETGID,KILL,DAC_READ_SEARCH works; SETUID,SETGID alone fails', v, v['SETUID,SETGID,KILL,DAC_READ_SEARCH'] && !v['SETUID,SETGID']);
  const stopTime = (caps: string[]) => {
    docker(['rm', '-f', 'exp-bao-stop']);
    must(docker(['run', '-d', '--name', 'exp-bao-stop', '--network', NET, '-e', 'SKIP_CHOWN=1', '--cap-drop', 'ALL', ...caps.flatMap((c) => ['--cap-add', c]), '--security-opt', 'no-new-privileges:true', '--read-only', '--tmpfs', '/tmp', '-v', `${HERE}/config:/openbao/config:ro`, IMAGES.bao, 'bao', 'server', '-config=/openbao/config/uninit.hcl']), 'bao stop');
    spawnSync('sleep', ['2']);
    const t0 = Date.now();
    docker(['stop', '-t', '5', 'exp-bao-stop']);
    const ms = Date.now() - t0;
    docker(['rm', '-f', 'exp-bao-stop']);
    return ms;
  };
  const b = { 'SETUID,SETGID': stopTime(['SETUID', 'SETGID']), 'SETUID,SETGID,KILL': stopTime(['SETUID', 'SETGID', 'KILL']) };
  record('openbao-stop-caps', 'docker stop of openbao (dumb-init forwards SIGTERM to the openbao user): ms', 'without KILL the stop waits for the timeout (SIGKILL); with KILL it is graceful', b, b['SETUID,SETGID,KILL'] < 3000 && b['SETUID,SETGID'] >= 4500);
}

// ---------------------------------------------------------------------------------------------------------------------
// 12. PKCS#11 seal in this build (documentation only).
// ---------------------------------------------------------------------------------------------------------------------
{
  const r = docker(['run', '--rm', '-v', `${HERE}/config:/openbao/config:ro`, '-e', 'SKIP_CHOWN=1', IMAGES.bao, 'bao', 'server', '-config=/openbao/config/pkcs11.hcl']);
  const t = (r.out + r.err).replace(/\s+/g, ' ');
  record('pkcs11', 'seal "pkcs11" in openbao/openbao:2.4.4', 'observe (operations docs only)', t.slice(0, 240), true);
}

const failed = findings.filter((f) => !f.ok);
writeFileSync(resolve(ROOT, 'experiments/results/openbao-4.3a.json'), JSON.stringify({ when: new Date().toISOString(), images: IMAGES, findings }, null, 2) + '\n');
console.log(failed.length === 0 ? `T001: ${findings.length} findings, all as expected` : `T001: ${failed.length}/${findings.length} differ: ${failed.map((f) => f.id).join(', ')}`);
if (!process.argv.includes('--keep')) clean();
void createHash;
process.exit(failed.length === 0 ? 0 : 1);
