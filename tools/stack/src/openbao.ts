// OpenBao bootstrap for the local stack (spec 019 design "启动顺序"; ADR-0024). Every step is idempotent and any failure
// throws, so `pnpm stack:up` stops before starting application services.
//
// Secrets never travel in a command line or an environment variable: every `bao` call runs inside the openbao container
// through `sh -c BAO_SH`, whose stdin carries the token on its first line (written to a tmpfs file only `bao` reads, then
// deleted) followed by the payload (`bao write … -` JSON or `bao kv put … field=-`). Outputs that hold secrets are parsed
// in memory and written to 0600 files; nothing here prints a secret value.
import { createHash, createPublicKey, randomBytes, X509Certificate } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { controlKeyFile, DATA_RUNNER_IDS, PLUGIN_RUNNER_IDS, SUPERVISED_IDS, supervisorKeyFile } from './plugin-runner-keys.ts';
import { join } from 'node:path';
import { scramVerifier } from '@guling/db';
import { legacyAuditPublicKeys, SERVICES } from './env.ts';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
export interface Runner {
  /** `docker compose exec -T [-u user] <service> <args…>` with `input` on stdin. */
  exec(service: string, args: string[], opts?: { input?: string; user?: string }): ExecResult;
  /** `docker compose <args…>` (stdio inherited); returns the exit code. */
  compose(args: string[]): number;
  /** `docker <args…>` captured. */
  docker(args: string[]): ExecResult;
  /** Whether a compose service has a running container. */
  running(service: string): boolean;
  /** Compose project name (volume names are `<project>_<volume>`). */
  project(): string;
}

export const BAO_IP = '172.30.10.73';
/** Spec 044: OpenBao also listens on the data runner's control network (the runner reaches nothing else). */
/** Spec 044: the data runner's listener; spec 027: connector-lake's listener on connsecrets (one certificate, all SANs). */
export const BAO_IPS = [BAO_IP, '172.30.140.73', '172.30.71.73', '172.30.150.73'];
const BAO_SH = 'umask 077; d=$(mktemp -d /tmp/bao.XXXXXX); IFS= read -r t; printf %s "$t" > "$d/.vault-token"; HOME=$d BAO_ADDR=http://127.0.0.1:8201 bao "$@"; rc=$?; rm -rf "$d"; exit $rc';
export const DB_ROLES = { 'guling-app': 'guling_app', 'guling-dataplane': 'guling_dataplane', 'guling-gateway': 'guling_gateway', 'guling-archiver': 'guling_archiver' } as const;
/** AppRole per service: address on the app network (secret_id and token bound to it, /32). */
export const APPROLES: Record<(typeof SERVICES)[number], { role: string; policy: string; ip: string }> = {
  server: { role: 'guling-server', policy: 'guling-server', ip: '172.30.10.20' },
  data_plane: { role: 'guling-data-plane', policy: 'guling-data-plane', ip: '172.30.10.30' },
  model_gateway: { role: 'guling-model-gateway', policy: 'guling-model-gateway', ip: '172.30.10.60' },
  archiver: { role: 'guling-archiver', policy: 'guling-archiver', ip: '172.30.10.25' },
};
export const POLICIES = ['guling-server', 'guling-data-plane', 'guling-model-gateway', 'guling-archiver', 'guling-ops'] as const;
export const TRANSIT_SIGNING_KEYS = ['guling-model-token', 'guling-audit-checkpoint'] as const;
export const DEMO_MODEL_KEY_NAME = 'vendor-demo';
const RENEW_BEFORE_MS = 30 * 86_400_000;
const AUDIT_ROTATE_BYTES = 100 * 1024 * 1024;

export class BaoError extends Error {}

/** A `bao` CLI bound to a token, run inside the container. */
export class Bao {
  private readonly r: Runner;
  private readonly token: string;
  constructor(r: Runner, token: string) {
    this.r = r;
    this.token = token;
  }
  run(args: string[], payload = ''): ExecResult {
    return this.r.exec('openbao', ['sh', '-c', BAO_SH, 'sh', ...args], { input: `${this.token}\n${payload}` });
  }
  must(args: string[], payload = ''): ExecResult {
    const res = this.run(args, payload);
    // stderr of bao holds the API error text (never request bodies): safe to surface, shortened.
    if (res.code !== 0) throw new BaoError(`bao ${args.slice(0, 2).join(' ')}: exit ${res.code}: ${res.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300)}`);
    return res;
  }
  json<T = Record<string, unknown>>(args: string[], payload = ''): T {
    let i = 0;
    while (i < args.length && /^[a-z-]+$/.test(args[i]!) && !args[i]!.startsWith('-')) i++;
    return JSON.parse(this.must([...args.slice(0, i), '-format=json', ...args.slice(i)], payload).stdout) as T;
  }
  /** `bao write <path> -` with a JSON body on stdin. */
  write<T = Record<string, unknown>>(path: string, body: Record<string, unknown>): T {
    const out = this.must(['write', '-format=json', path, '-'], JSON.stringify(body)).stdout.trim();
    return (out === '' ? {} : JSON.parse(out)) as T;
  }
  exists(path: string): boolean {
    return this.run(['read', '-format=json', path]).code === 0;
  }
  kvExists(mount: string, path: string): boolean {
    return this.run(['kv', 'get', `-mount=${mount}`, '-format=json', path]).code === 0;
  }
  kvGet(mount: string, path: string): Record<string, string> {
    return this.json<{ data: { data: Record<string, string> } }>(['kv', 'get', `-mount=${mount}`, path]).data.data;
  }
  /**
   * Writes each field through stdin (`field=-`, which reads everything after the token line exactly — PEM included,
   * T001), one field per call: the first with put, the rest with patch.
   */
  kvPutFields(mount: string, path: string, fields: Record<string, string>): void {
    let first = true;
    for (const [field, value] of Object.entries(fields)) {
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(field)) throw new BaoError(`bad field name ${field}`);
      this.must(['kv', first ? 'put' : 'patch', `-mount=${mount}`, path, `${field}=-`], value);
      first = false;
    }
  }
}

/** Static database role request (AC8): created with an immediate rotation; `skip_import_rotation` is refused. */
export function staticRoleRequest(username: string, rotationPeriod: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const body = { db_name: 'guling', username, rotation_period: rotationPeriod, ...extra };
  if ('skip_import_rotation' in body) throw new BaoError('skip_import_rotation is refused: static roles rotate on creation (spec 019 AC8)');
  return body;
}

export interface Paths {
  composeDir: string;
  secrets: string;
  openbao: string;
  seaweed: string;
}
export function pathsOf(composeDir: string): Paths {
  return { composeDir, secrets: join(composeDir, '.generated/secrets'), openbao: join(composeDir, '.generated/openbao'), seaweed: join(composeDir, '.generated/seaweedfs') };
}

function writePrivate(file: string, value: string, mode = 0o600): void {
  writeFileSync(file, value, { mode });
  chmodSync(file, mode);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface BaoStatus {
  initialized: boolean;
  sealed: boolean;
}
/** `bao status` through the in-container listener; undefined while the server does not answer yet. */
export function status(r: Runner): BaoStatus | undefined {
  const res = r.exec('openbao', ['bao', 'status', '-address=http://127.0.0.1:8201', '-format=json']);
  if (!res.stdout.trim().startsWith('{')) return undefined;
  const j = JSON.parse(res.stdout) as { initialized: boolean; sealed: boolean };
  return { initialized: j.initialized, sealed: j.sealed };
}
async function waitAnswer(r: Runner): Promise<BaoStatus> {
  for (let i = 0; i < 120; i++) {
    const s = status(r);
    if (s !== undefined) return s;
    await sleep(500);
  }
  throw new BaoError('OpenBao does not answer on its in-container listener');
}

/** Initialise (local: 1 share, threshold 1) and keep the unseal key and initial root token in .generated/openbao (0600). */
function initialise(r: Runner, p: Paths, log: (s: string) => void): void {
  const res = r.exec('openbao', ['bao', 'operator', 'init', '-address=http://127.0.0.1:8201', '-key-shares=1', '-key-threshold=1', '-format=json']);
  if (res.code !== 0) throw new BaoError(`operator init failed (exit ${res.code})`);
  const j = JSON.parse(res.stdout) as { unseal_keys_b64: string[]; root_token: string };
  mkdirSync(p.openbao, { recursive: true, mode: 0o700 });
  chmodSync(p.openbao, 0o700);
  writePrivate(join(p.openbao, 'unseal'), j.unseal_keys_b64[0]!);
  writePrivate(join(p.openbao, 'root-token'), j.root_token);
  log('OpenBao 已初始化（本地 1/1；解封密钥与初始根令牌在 deploy/compose/.generated/openbao/，0600；生产按运维文档 3/5 仪式）');
}

/** Unseal through the API (`bao write sys/unseal -`, key in the JSON on stdin; `operator unseal` needs a TTY, T001). */
export function unseal(r: Runner, p: Paths): void {
  const key = readFileSync(join(p.openbao, 'unseal'), 'utf8').trim();
  new Bao(r, 'none').must(['write', '-format=json', 'sys/unseal', '-'], JSON.stringify({ key }));
}

export function rootToken(p: Paths): string {
  const f = join(p.openbao, 'root-token');
  if (!existsSync(f)) throw new BaoError('OpenBao is initialised but the local root token file is missing (deploy/compose/.generated/openbao/root-token)');
  return readFileSync(f, 'utf8').trim();
}

/** Whether the OpenBao volume already holds the external TLS certificate (decides the first-start configuration). */
function hasServerCert(r: Runner): boolean {
  if (r.running('openbao')) return r.exec('openbao', ['test', '-f', '/openbao/file/tls/server.pem'], { user: 'openbao' }).code === 0;
  return r.docker(['run', '--rm', '--network', 'none', '-v', `${r.project()}_baodata:/x:ro`, '--entrypoint', 'test', 'openbao/openbao:2.4.4', '-f', '/x/tls/server.pem']).code === 0;
}

function ensureMount(bao: Bao, path: string, type: string, extra: string[] = []): void {
  const mounts = bao.json<Record<string, unknown>>(['secrets', 'list']);
  if (`${path}/` in mounts) return;
  bao.must(['secrets', 'enable', `-path=${path}`, ...extra, type]);
}

export function certExpiresSoon(pem: string | undefined, now = Date.now()): boolean {
  if (pem === undefined || !pem.includes('BEGIN CERTIFICATE')) return true;
  return new Date(new X509Certificate(pem).validTo).getTime() - now < RENEW_BEFORE_MS;
}

/** Whether the first certificate of a PEM bundle names every address (a missing one reissues). */
export function certHasIps(pem: string, ips: readonly string[]): boolean {
  try {
    const san = new X509Certificate(pem).subjectAltName ?? '';
    return ips.every((ip) => san.split(',').map((x) => x.trim()).includes(`IP Address:${ip}`));
  } catch {
    return false;
  }
}

/** OpenBao's own PKI: root (ECDSA P-256, 10 years) and the server certificate (IP SANs on app and data-run-t1, 90 days). */
function ensureServerCert(r: Runner, bao: Bao, p: Paths, log: (s: string) => void): { reissued: boolean } {
  ensureMount(bao, 'pki', 'pki', ['-max-lease-ttl=87600h']);
  const ca = bao.run(['read', '-field=certificate', 'pki/cert/ca']);
  if (ca.code !== 0 || !ca.stdout.includes('BEGIN CERTIFICATE')) bao.write('pki/root/generate/internal', { common_name: 'guling-openbao-ca', key_type: 'ec', key_bits: 256, ttl: '87600h' });
  bao.write('pki/roles/openbao-server', { allow_ip_sans: true, allow_any_name: false, allow_bare_domains: false, allow_subdomains: false, allow_localhost: false, require_cn: false, server_flag: true, client_flag: false, key_type: 'ec', key_bits: 256, max_ttl: '2160h' });
  const caPem = bao.must(['read', '-field=certificate', 'pki/cert/ca']).stdout.trim();
  writeFileSync(join(p.secrets, 'openbao_ca'), `${caPem}\n`, { mode: 0o600 });
  chmodSync(join(p.secrets, 'openbao_ca'), 0o600);
  // The files are 0600, owned by openbao (root in the container has no DAC_OVERRIDE): read as openbao.
  const current = r.exec('openbao', ['cat', '/openbao/file/tls/server.pem'], { user: 'openbao' });
  if (!certExpiresSoon(current.code === 0 ? current.stdout : undefined) && certHasIps(current.stdout, BAO_IPS)) return { reissued: false };
  const issued = bao.write<{ data: { certificate: string; private_key: string; issuing_ca: string } }>('pki/issue/openbao-server', { ip_sans: BAO_IPS.join(','), ttl: '2160h' }).data;
  const put = (file: string, content: string) => {
    const res = r.exec('openbao', ['sh', '-c', `umask 077; mkdir -p /openbao/file/tls && cat > /openbao/file/tls/${file}`], { input: content, user: 'openbao' });
    if (res.code !== 0) throw new BaoError(`writing ${file} into the OpenBao volume failed`);
  };
  put('server-key.pem', `${issued.private_key}\n`);
  put('server.pem', `${issued.certificate}\n${issued.issuing_ca}\n`);
  log(`已签发 OpenBao 服务端证书（IP SAN ${BAO_IPS.join('、')}，90 天）`);
  return { reissued: true };
}

/** Audit log rotation (≥ 100 MiB: rename + SIGHUP) and local retention (186 days). */
function rotateAuditLog(r: Runner, log: (s: string) => void): void {
  const size = Number(r.exec('openbao', ['sh', '-c', 'stat -c %s /openbao/logs/audit.log 2>/dev/null || echo 0']).stdout.trim() || '0');
  if (size >= AUDIT_ROTATE_BYTES) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    r.exec('openbao', ['mv', '/openbao/logs/audit.log', `/openbao/logs/audit-${stamp}.log`], { user: 'openbao' });
    r.compose(['kill', '-s', 'HUP', 'openbao']);
    log(`OpenBao 审计日志已轮转（audit-${stamp}.log）`);
  }
  r.exec('openbao', ['find', '/openbao/logs', '-name', 'audit-*.log', '-mtime', '+186', '-delete'], { user: 'openbao' });
}

/**
 * Steps 4–8: start OpenBao (bootstrap config while no certificate exists), initialise, unseal, confirm the audit device,
 * PKI and the server certificate, then the full configuration (sealed again after the restart → unseal).
 */
export async function openbaoUp(r: Runner, p: Paths, log: (s: string) => void = console.log): Promise<void> {
  const full = hasServerCert(r);
  process.env.BAO_CONFIG = full ? 'config.hcl' : 'config-bootstrap.hcl';
  if (r.compose(['up', '-d', '--no-deps', 'openbao']) !== 0) throw new BaoError('starting openbao failed');
  let s = await waitAnswer(r);
  if (!s.initialized) {
    initialise(r, p, log);
    s = await waitAnswer(r);
  }
  if (s.sealed) unseal(r, p);
  const bao = new Bao(r, rootToken(p));
  const audit = bao.json<Record<string, { type: string; options?: { file_path?: string } }>>(['audit', 'list', '-detailed']);
  if (!Object.values(audit).some((d) => d.type === 'file' && d.options?.file_path === '/openbao/logs/audit.log')) throw new BaoError('the OpenBao audit device is not active (declarative audit block missing)');
  rotateAuditLog(r, log);
  const { reissued } = ensureServerCert(r, bao, p, log);
  if (!full) {
    process.env.BAO_CONFIG = 'config.hcl';
    if (r.compose(['up', '-d', '--no-deps', '--force-recreate', 'openbao']) !== 0) throw new BaoError('restarting openbao with the full configuration failed');
    s = await waitAnswer(r);
    if (s.sealed) unseal(r, p);
  } else if (reissued) {
    r.compose(['kill', '-s', 'HUP', 'openbao']);
  }
  for (let i = 0; i < 60; i++) {
    const st = status(r);
    if (st && !st.sealed) return;
    await sleep(500);
  }
  throw new BaoError('OpenBao stays sealed');
}

/** psql as the owner over the container socket (only route pg_hba trusts); SQL on stdin. */
export function ownerSql(r: Runner, sql: string): string {
  const res = r.exec('postgres', ['psql', '-v', 'ON_ERROR_STOP=1', '-U', 'guling_owner', '-d', 'guling', '-Atq'], { input: sql });
  if (res.code !== 0) throw new BaoError(`owner SQL failed: ${res.stderr.trim().slice(0, 200)}`);
  return res.stdout;
}

/** Steps 10–11: guling_bao's bootstrap password (SCRAM verifier only), the database connection, rotate-root, static roles. */
function ensureDatabaseEngine(r: Runner, bao: Bao, rotationPeriod: string, log: (s: string) => void): void {
  ensureMount(bao, 'database', 'database');
  if (!bao.exists('database/config/guling')) {
    const password = randomBytes(24).toString('base64url');
    // The statement carries the verifier, never the password; rotate-root right after makes it known to OpenBao only.
    ownerSql(r, `alter role guling_bao login password '${scramVerifier(password)}';\n`);
    bao.write('database/config/guling', {
      plugin_name: 'postgresql-database-plugin',
      connection_url: 'postgresql://{{username}}:{{password}}@172.30.10.70:5432/guling?sslmode=disable',
      username: 'guling_bao',
      password,
      password_authentication: 'scram-sha-256',
      verify_connection: true,
      allowed_roles: Object.keys(DB_ROLES),
    });
    bao.must(['write', '-f', 'database/rotate-root/guling']);
    log('OpenBao 数据库引擎已配置（guling_bao 口令已 rotate-root，此后只有 OpenBao 知道）');
  }
  for (const [name, username] of Object.entries(DB_ROLES)) {
    if (bao.exists(`database/static-roles/${name}`)) continue;
    bao.write(`database/static-roles/${name}`, staticRoleRequest(username, rotationPeriod));
    log(`静态角色 ${name} 已创建并立即轮换口令（${username}）`);
  }
}

export interface SeedSource {
  env: Record<string, string>;
  secretsDir: string;
  demoTenantId: string | undefined;
}

/** Spec 038: the plugin runner and supervisor keys stack:up generated (plugin-runner-keys.ts), read when seeding. */
function pluginKeySeeds(dir: string): { mount: 'platform'; path: string; fields: () => Record<string, string> }[] {
  const read = (name: string) => () => ({ secret: readFileSync(join(dir, name), 'utf8').trim() });
  return [
    ...PLUGIN_RUNNER_IDS.map((id) => ({ mount: 'platform' as const, path: `server/plugin-runner/${id}`, fields: read(controlKeyFile(id)) })),
    ...SUPERVISED_IDS.map((id) => ({ mount: 'platform' as const, path: `server/plugin-supervisor/${id}`, fields: read(supervisorKeyFile(id)) })),
    ...PLUGIN_RUNNER_IDS.map((id) => ({ mount: 'platform' as const, path: `data-plane/plugin-supervisor/${id}`, fields: read(supervisorKeyFile(id)) })),
    // Spec 044: each data runner's control key (server only; the data plane uses one-time call tokens).
    ...DATA_RUNNER_IDS.map((id) => ({ mount: 'platform' as const, path: `server/data-runner/${id}`, fields: read(controlKeyFile(id)) })),
  ];
}

/** The platform secrets and their local seed values (spec 019 design "密钥清单"). */
export function platformSeeds(src: SeedSource): { mount: 'platform' | 'kv'; path: string; fields: () => Record<string, string> }[] {
  const file = (name: string) => () => readFileSync(join(src.secretsDir, name), 'utf8').trim();
  const env = (key: string) => {
    const v = src.env[key];
    if (v === undefined || v === '') throw new BaoError(`${key} missing in the local custody copy (.env)`);
    return v;
  };
  const code = src.env.DEMO_TENANT_CODE ?? 'demo-hospital';
  const seeds: ReturnType<typeof platformSeeds> = [
    { mount: 'platform', path: 'server/service-token', fields: () => ({ privateKeyPem: file('server_signing_key')() }) },
    { mount: 'platform', path: 'server/peer-keys', fields: () => ({ dataPlanePublicKeyPem: file('data_plane_public_key')() }) },
    { mount: 'platform', path: 'server/runtime-host', fields: () => ({ secret: env('RUNTIME_HOST_SECRET') }) },
    // Spec 038 design 8: the nonprod runtime host's own secret.
    { mount: 'platform', path: 'server/runtime-host-np', fields: () => ({ secret: env('RUNTIME_HOST_SECRET_NP') }) },
    // Spec 024 AC33: the executor host's own secret.
    { mount: 'platform', path: 'server/runtime-host-exec', fields: () => ({ secret: env('RUNTIME_HOST_SECRET_EXEC') }) },
    // Spec 039: one secret per personal host.
    { mount: 'platform', path: 'server/runtime-host-p/runtime-dsh-p1', fields: () => ({ secret: env('RUNTIME_HOST_SECRET_P1') }) },
    { mount: 'platform', path: 'server/runtime-host-p/runtime-dsh-p2', fields: () => ({ secret: env('RUNTIME_HOST_SECRET_P2') }) },
    { mount: 'platform', path: 'server/runtime-host-p/runtime-dsh-prt', fields: () => ({ secret: env('RUNTIME_HOST_SECRET_PRT') }) },
    // Spec 041: the intake host (HOST_CLASS=intake) has its own secret under the same path.
    { mount: 'platform', path: 'server/runtime-host-p/runtime-dsh-pi', fields: () => ({ secret: env('RUNTIME_HOST_SECRET_PI') }) },
    // Spec 043 AC2: the non-production personal host (authoring instances) has its own secret path.
    { mount: 'platform', path: 'server/runtime-host-pn/runtime-dsh-pn1', fields: () => ({ secret: env('RUNTIME_HOST_SECRET_PN1') }) },
    // Spec 041: the per-deployment path HMAC key of the intake (only the server reads it; never in reports or logs).
    { mount: 'platform', path: 'server/market-path-hmac', fields: () => ({ key: env('MARKET_PATH_HMAC_KEY') }) },
    // Spec 038 design 3a / 4: one control key per plugin runner, one key per supervisor (server and data plane copies).
    ...pluginKeySeeds(join(src.secretsDir, '..', 'plugin-runner')),
    { mount: 'platform', path: 'server/oidc-keys', fields: () => ({ stateKey: env('OIDC_STATE_KEY'), subjectKey: env('OIDC_SUBJECT_KEY') }) },
    { mount: 'platform', path: `server/oidc/${code}`, fields: () => ({ clientSecret: env('OIDC_DEMO_CLIENT_SECRET') }) },
    { mount: 'platform', path: 'data-plane/service-token', fields: () => ({ privateKeyPem: file('data_plane_signing_key')() }) },
    { mount: 'platform', path: 'data-plane/peer-keys', fields: () => ({ serverPublicKeyPem: file('server_public_key')() }) },
    { mount: 'platform', path: 'data-plane/handles', fields: () => ({ masterKey: env('HANDLE_MASTER_KEY') }) },
    // Spec 022: the model gateway's peer public keys (data-plane review tokens; server doc-review tokens) and the
    // supervisor's canary seed. Rotation: pnpm secrets:peer-keys model-gateway.
    { mount: 'platform', path: 'model-gateway/peer-public-keys', fields: () => ({ ed25519: file('data_plane_public_key')(), serverEd25519: file('server_public_key')() }) },
    { mount: 'platform', path: 'model-gateway/canary-seed', fields: () => ({ seed: env('SUPERVISOR_CANARY_SEED') }) },
    { mount: 'platform', path: 'archiver/s3', fields: () => ({ accessKey: src.env.ARCHIVE_S3_ACCESS_KEY ?? 'guling-archiver', secretKey: env('ARCHIVE_S3_SECRET_KEY') }) },
    { mount: 'platform', path: 'archiver/peer-public-keys', fields: () => ({ serverPublicKeyPem: file('server_public_key')(), dataPlanePublicKeyPem: file('data_plane_public_key')() }) },
    // Spec 018's file key: its public key stays forever (old checkpoints); "none" on deployments that never had one.
    // Pinned at the cutover (security review L1): the fingerprints and the time; those keys verify only older checkpoints.
    { mount: 'platform', path: 'archiver/legacy-audit-keys', fields: () => legacyAuditSeed(legacyAuditPublicKeys(src.secretsDir)) },
    { mount: 'platform', path: 'seaweedfs/jwt', fields: () => ({ signing: randomBytes(32).toString('base64'), filerSigning: randomBytes(32).toString('base64') }) },
  ];
  if (src.demoTenantId !== undefined) seeds.push({ mount: 'kv', path: `guling/${src.demoTenantId}/models/${DEMO_MODEL_KEY_NAME}`, fields: () => ({ apiKey: `synthetic-${randomBytes(16).toString('hex')}` }) });
  return seeds;
}

/** `legacy-audit-keys` fields: the PEM bundle (or `none`), its pinned SHA-256 fingerprints, the cutover time. */
export function legacyAuditSeed(pem: string | undefined, now = new Date()): Record<string, string> {
  const blocks = pem?.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? [];
  if (blocks.length === 0) return { publicKeysPem: 'none', fingerprints: 'none', cutoverAt: now.toISOString() };
  const fingerprints = blocks.map((b) => createHash('sha256').update(createPublicKey(b).export({ type: 'spki', format: 'der' })).digest('hex'));
  return { publicKeysPem: blocks.join('\n'), fingerprints: fingerprints.join(','), cutoverAt: now.toISOString() };
}

/** Step 12: KV mounts and seeding from the local custody copy — a path that exists is never overwritten. */
function seedKv(bao: Bao, src: SeedSource, p: Paths, log: (s: string) => void): string[] {
  ensureMount(bao, 'platform', 'kv', ['-version=2']);
  ensureMount(bao, 'kv', 'kv', ['-version=2']);
  bao.write('platform/config', { max_versions: 5 });
  const seeded: string[] = [];
  for (const s of platformSeeds(src)) {
    if (bao.kvExists(s.mount, s.path)) {
      // An entry written before the cutover fields existed (development stacks of step 4.3a): pin it now, once.
      if (s.path === 'archiver/legacy-audit-keys') {
        const cur = bao.kvGet('platform', s.path);
        if (cur.fingerprints === undefined || cur.cutoverAt === undefined) {
          const pin = legacyAuditSeed(cur.publicKeysPem === 'none' ? undefined : cur.publicKeysPem);
          bao.kvPutFields('platform', s.path, { publicKeysPem: cur.publicKeysPem ?? pin.publicKeysPem!, fingerprints: pin.fingerprints!, cutoverAt: pin.cutoverAt! });
        }
      }
      continue;
    }
    bao.kvPutFields(s.mount, s.path, s.fields());
    seeded.push(`${s.mount}:${s.path}`);
  }
  if (seeded.length > 0) log(`已从本地托管副本播种 OpenBao：${seeded.length} 个路径（已存在的值不覆盖）`);
  mkdirSync(p.openbao, { recursive: true, mode: 0o700 });
  const marker = join(p.openbao, 'migrated.json');
  const previous = existsSync(marker) ? (JSON.parse(readFileSync(marker, 'utf8')) as { paths: string[] }).paths : [];
  writePrivate(marker, `${JSON.stringify({ updatedAt: new Date().toISOString(), paths: [...new Set([...previous, ...seeded])].toSorted() }, null, 2)}\n`);
  return seeded;
}

/**
 * Step 13: Transit signing keys (Ed25519, not exportable, not deletable) and two KEKs per existing tenant (spec 020):
 * guling-tenant-<id> (columns DEKs, instruction HMAC) and guling-handles-<id> (handle DEKs, data plane only).
 */
function ensureTransit(r: Runner, bao: Bao): void {
  ensureMount(bao, 'transit', 'transit');
  for (const key of TRANSIT_SIGNING_KEYS) {
    if (!bao.exists(`transit/keys/${key}`)) bao.write(`transit/keys/${key}`, { type: 'ed25519', exportable: false });
    bao.write(`transit/keys/${key}/config`, { deletion_allowed: false });
  }
  ensureTenantKeys(r, bao);
}

/** Both KEKs of every tenant (idempotent): also for tenants created by the bootstrap CLI after stack:up (spec 020). */
export function ensureTenantKeys(r: Runner, bao: Bao): number {
  const ids = tenantIds(r);
  for (const id of ids) {
    bao.write(`transit/keys/guling-tenant-${id}`, { type: 'aes256-gcm96' });
    bao.write(`transit/keys/guling-handles-${id}`, { type: 'aes256-gcm96' });
  }
  return ids.length;
}

export function tenantIds(r: Runner): string[] {
  return ownerSql(r, 'select id from tenants order by created_at;\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[0-9a-f-]{36}$/.test(l));
}

/** Step 14: policies, AppRoles bound to each service address, role_id / secret_id files (secret_id kept while valid). */
function ensureAppRoles(bao: Bao, p: Paths, policyDir: string, log: (s: string) => void): void {
  for (const name of POLICIES) bao.must(['policy', 'write', name, '-'], readFileSync(join(policyDir, `${name}.hcl`), 'utf8'));
  const auths = bao.json<Record<string, unknown>>(['auth', 'list']);
  if (!('approle/' in auths)) bao.must(['auth', 'enable', 'approle']);
  for (const [svc, a] of Object.entries(APPROLES)) {
    bao.write(`auth/approle/role/${a.role}`, {
      token_policies: [a.policy],
      token_no_default_policy: true,
      secret_id_bound_cidrs: [`${a.ip}/32`],
      token_bound_cidrs: [`${a.ip}/32`],
      token_ttl: '1h',
      token_max_ttl: '24h',
      secret_id_ttl: 0,
      token_type: 'service',
    });
    const roleId = bao.json<{ data: { role_id: string } }>(['read', `auth/approle/role/${a.role}/role-id`]).data.role_id;
    writeFileSync(join(p.secrets, `${svc}_approle_role_id`), roleId, { mode: 0o600 });
    const secretFile = join(p.secrets, `${svc}_approle_secret_id`);
    const current = existsSync(secretFile) ? readFileSync(secretFile, 'utf8').trim() : '';
    if (current !== '' && secretIdValid(bao, a.role, current)) continue;
    writeFileSync(secretFile, issueSecretId(bao, a.role), { mode: 0o600 });
    chmodSync(secretFile, 0o600);
    log(`已为 ${a.role} 签发 secret_id（绑定 ${a.ip}/32）`);
  }
}

export function secretIdValid(bao: Bao, role: string, secretId: string): boolean {
  const res = bao.run(['write', '-format=json', `auth/approle/role/${role}/secret-id/lookup`, '-'], JSON.stringify({ secret_id: secretId }));
  return res.code === 0 && res.stdout.includes('secret_id_accessor');
}
export function issueSecretId(bao: Bao, role: string): string {
  return bao.json<{ data: { secret_id: string } }>(['write', '-f', `auth/approle/role/${role}/secret-id`]).data.secret_id;
}

/** Step 15: SeaweedFS gRPC mTLS (dedicated issuer pki-seaweed/, CN seaweedfs.internal, 90 days) and JWT signing keys. */
export function ensureSeaweedSecurity(bao: Bao, p: Paths, log: (s: string) => void, force = false): { renewed: boolean } {
  ensureMount(bao, 'pki-seaweed', 'pki', ['-max-lease-ttl=87600h']);
  const ca = bao.run(['read', '-field=certificate', 'pki-seaweed/cert/ca']);
  if (ca.code !== 0 || !ca.stdout.includes('BEGIN CERTIFICATE')) bao.write('pki-seaweed/root/generate/internal', { common_name: 'guling-seaweed-ca', key_type: 'ec', key_bits: 256, ttl: '87600h' });
  bao.write('pki-seaweed/roles/seaweedfs', { allowed_domains: ['seaweedfs.internal'], allow_bare_domains: true, allow_subdomains: false, allow_ip_sans: false, allow_localhost: false, server_flag: true, client_flag: true, key_type: 'ec', key_bits: 256, max_ttl: '2160h' });
  const tls = join(p.seaweed, 'tls');
  mkdirSync(tls, { recursive: true, mode: 0o700 });
  chmodSync(p.seaweed, 0o700);
  const certFile = join(tls, 'cert.pem');
  const renew = force || certExpiresSoon(existsSync(certFile) ? readFileSync(certFile, 'utf8') : undefined);
  if (renew) {
    const c = bao.write<{ data: { certificate: string; private_key: string; issuing_ca: string } }>('pki-seaweed/issue/seaweedfs', { common_name: 'seaweedfs.internal', ttl: '2160h' }).data;
    writeFileSync(join(tls, 'ca.pem'), `${c.issuing_ca}\n`, { mode: 0o600 });
    writeFileSync(join(tls, 'key.pem'), `${c.private_key}\n`, { mode: 0o600 });
    writeFileSync(certFile, `${c.certificate}\n`, { mode: 0o600 });
    for (const f of readdirSync(tls)) chmodSync(join(tls, f), 0o600);
    log('已签发 SeaweedFS gRPC 证书（pki-seaweed/，CN seaweedfs.internal，90 天）');
  }
  const jwt = bao.kvGet('platform', 'seaweedfs/jwt');
  const toml = renderSeaweedSecurity(jwt.signing!, jwt.filerSigning!);
  const file = join(p.seaweed, 'security.toml');
  const changed = !existsSync(file) || readFileSync(file, 'utf8') !== toml;
  if (changed) writeFileSync(file, toml, { mode: 0o600 });
  chmodSync(file, 0o600);
  return { renewed: renew || changed };
}

function tomlBase64(v: string): string {
  if (!/^[A-Za-z0-9+/=]+$/.test(v)) throw new BaoError('JWT keys must be base64');
  return `"${v}"`;
}

export function renderSeaweedSecurity(signing: string, filerSigning: string): string {
  const lines = [
    '# 由 pnpm stack:up 从 OpenBao 渲染（规格 019 AC12）。宿主文件例外：SeaweedFS 不是 OpenBao 客户端。勿提交。',
    '[jwt.signing]',
    `key = ${tomlBase64(signing)}`,
    'expires_after_seconds = 10',
    '[jwt.filer_signing]',
    `key = ${tomlBase64(filerSigning)}`,
    'expires_after_seconds = 10',
    '[access]',
    'ui = false',
    '[grpc]',
    'ca = "/etc/seaweedfs/tls/ca.pem"',
  ];
  for (const c of ['master', 'volume', 'filer', 's3']) lines.push(`[grpc.${c}]`, 'cert = "/etc/seaweedfs/tls/cert.pem"', 'key = "/etc/seaweedfs/tls/key.pem"', 'allowed_commonNames = "seaweedfs.internal"');
  lines.push('[grpc.client]', 'cert = "/etc/seaweedfs/tls/cert.pem"', 'key = "/etc/seaweedfs/tls/key.pem"');
  return `${lines.join('\n')}\n`;
}

export interface ConfigureOptions {
  env: Record<string, string>;
  policyDir: string;
  rotationPeriod?: string;
  log?: (s: string) => void;
}

/** Steps 10–16, after the migrations (0018 created the roles). Returns whether SeaweedFS needs a restart. */
export function configureOpenBao(r: Runner, p: Paths, o: ConfigureOptions): { seaweedRenewed: boolean } {
  const log = o.log ?? console.log;
  const bao = new Bao(r, rootToken(p));
  ensureDatabaseEngine(r, bao, o.rotationPeriod ?? '720h', log);
  const code = o.env.DEMO_TENANT_CODE ?? 'demo-hospital';
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(code)) throw new BaoError('DEMO_TENANT_CODE is invalid');
  const demo = ownerSql(r, `select id from tenants where code = '${code}';\n`).trim();
  seedKv(bao, { env: o.env, secretsDir: p.secrets, demoTenantId: /^[0-9a-f-]{36}$/.test(demo) ? demo : undefined }, p, log);
  ensureTransit(r, bao);
  ensureAppRoles(bao, p, o.policyDir, log);
  const { renewed } = ensureSeaweedSecurity(bao, p, log);
  return { seaweedRenewed: renewed };
}

/** A short-lived `guling-ops` token (15 minutes), issued with the local root token. */
export function opsToken(r: Runner, p: Paths, ttl = '15m'): string {
  return new Bao(r, rootToken(p)).json<{ auth: { client_token: string } }>(['token', 'create', '-no-default-policy', '-policy=guling-ops', `-ttl=${ttl}`, '-orphan']).auth.client_token;
}

/** SHA-256 of a file's bytes (snapshot output). */
export function sha256Of(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}
