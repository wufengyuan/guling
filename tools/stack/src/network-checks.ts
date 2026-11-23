// Spec 015 smoke checks: network topology (offline), per-container internet probe, edge / dev-ports not a relay,
// and no credentials in any container log. Pure helpers are exported for unit tests.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Check, CheckResult } from './check-types.ts';
import { openbaoSecretValues } from './openbao-checks.ts';

const PROJECT = 'guling';
/** Asynchronous: these checks run beside others whose timeouts a blocked event loop would trip. */
export const docker = (args: string[], input?: string) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
    const child = execFile('docker', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1;
      done({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
    // Spec 040 smoke: material for a probe is passed on stdin (never as an argument or environment variable).
    if (input !== undefined) child.stdin?.end(input);
  });

// ---------------------------------------------------------------------------------------------------------------
// Topology (AC5): no internet needed.

export interface NetworkInfo {
  name: string;
  internal: boolean;
  members: string[];
}

/** Non-internal networks allowed, with exactly these members (service names). */
export const OUTBOUND_NETWORKS: Record<string, string[]> = {
  [`${PROJECT}_edge`]: ['edge'],
  [`${PROJECT}_egress`]: ['model-gateway'],
  [`${PROJECT}_devports`]: ['dev-ports'],
};
// Spec 038 design 9: kernel-np, one network per plugin runner and one per supervisor (all internal). The production
// runners' networks (plugin-p1 / p2 and their -sup) exist only with the plugins-production profile.
export const PLUGIN_NETWORKS = ['kernel-np', 'plugin-t1', 'plugin-t2', 'plugin-t1-sup', 'plugin-t2-sup', 'runtime-dsh-np-sup'];
// Spec 039 design 11: one network per personal host and per its supervisor (the red-team prt under profile isolation).
// Spec 043: the non-production personal host pn1 (authoring instances) and its supervisor, each on its own network.
export const PERSONAL_NETWORKS = ['kernel-p1', 'kernel-p2', 'kernel-prt', 'runtime-dsh-p1-sup', 'runtime-dsh-p2-sup', 'runtime-dsh-prt-sup', 'kernel-pi', 'kernel-pn1', 'runtime-dsh-pn1-sup'];
// Spec 044: the data runner's control network, its tenant's data source network and its supervisor's network.
export const DATA_NETWORKS = ['data-run-t1', 'dsnet-t1', 'data-run-t1-sup', 'data-run-t2', 'dsnet-d2', 'data-run-t2-sup'];
export const INTERNAL_NETWORKS = [`${PROJECT}_app`, `${PROJECT}_kernel`, `${PROJECT}_connectors`, `${PROJECT}_sso`, `${PROJECT}_archive`, ...PLUGIN_NETWORKS.map((n) => `${PROJECT}_${n}`), ...PERSONAL_NETWORKS.map((n) => `${PROJECT}_${n}`), ...DATA_NETWORKS.map((n) => `${PROJECT}_${n}`)];

/** `guling-model-gateway-1` → `model-gateway`. */
export const serviceOf = (container: string) => container.replace(new RegExp(`^${PROJECT}-`), '').replace(/-\d+$/, '');

export function topologyProblems(networks: NetworkInfo[]): string[] {
  const problems: string[] = [];
  const byName = new Map(networks.map((n) => [n.name, n]));
  for (const name of INTERNAL_NETWORKS) {
    const n = byName.get(name);
    if (n === undefined) problems.push(`${name} 不存在`);
    else if (!n.internal) problems.push(`${name} 不是 internal`);
  }
  for (const n of networks) {
    if (n.internal) continue;
    const allowed = OUTBOUND_NETWORKS[n.name];
    if (allowed === undefined) {
      problems.push(`${n.name} 不是 internal 且不在白名单`);
      continue;
    }
    const members = n.members.map(serviceOf).toSorted();
    if (JSON.stringify(members) !== JSON.stringify(allowed.toSorted())) problems.push(`${n.name} 成员为 ${members.join(',') || '（空）'}`);
  }
  return problems;
}

async function listNetworks(): Promise<NetworkInfo[]> {
  const names = (await docker(['network', 'ls', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--format', '{{.Name}}'])).stdout.split('\n').filter(Boolean);
  return Promise.all(names.map(async (name) => {
    const r = await docker(['network', 'inspect', name, '--format', '{{.Internal}}|{{range .Containers}}{{.Name}} {{end}}']);
    const [internal = '', members = ''] = r.stdout.trim().split('|');
    return { name, internal: internal === 'true', members: members.split(' ').filter(Boolean) };
  }));
}

/** Networks each service may join (security review 3.6 M4): exited containers (migrate) and unlabelled networks too. */
export const SERVICE_NETWORKS: Record<string, string[]> = {
  edge: ['app', 'edge', 'sso'],
  'dev-ports': ['app', 'devports', 'archive', 'lake'],
  'model-gateway': ['app', 'egress', 'kernel', 'kernel-np', 'kernel-p1', 'kernel-p2', 'kernel-prt', 'kernel-pn1'],
  server: ['app', 'kernel', 'sso', 'kernel-np', 'plugin-t1', 'plugin-t2', 'plugin-t1-sup', 'plugin-t2-sup', 'runtime-dsh-np-sup', 'runtime-dsh-exec-sup', 'kernel-p1', 'kernel-p2', 'kernel-prt', 'runtime-dsh-p1-sup', 'runtime-dsh-p2-sup', 'runtime-dsh-prt-sup', 'kernel-pi', 'kernel-pn1', 'runtime-dsh-pn1-sup', 'data-run-t1', 'data-run-t1-sup', 'data-run-t2', 'data-run-t2-sup'],
  'data-plane': ['app', 'connectors', 'kernel', 'kernel-np', 'plugin-t1', 'plugin-t2', 'plugin-t1-sup', 'plugin-t2-sup', 'kernel-p1', 'kernel-p2', 'kernel-prt', 'kernel-pn1', 'data-run-t1', 'data-run-t2'],
  // Spec 044: the data runner only on its control network and its tenant's data source network; the sources only there.
  'data-runner-t1': ['data-run-t1', 'dsnet-t1'],
  // Prototype P0-2: the second demo tenant's runner and its own sources (dsnet-d2), same shape.
  'data-runner-t2': ['data-run-t2', 'dsnet-d2'],
  'data-runner-t2-sup': ['data-run-t2-sup'],
  'synth-pg-d2': ['dsnet-d2'],
  'synth-fhir-d2': ['dsnet-d2'],
  'data-runner-t1-sup': ['data-run-t1-sup'],
  'synth-pg': ['dsnet-t1'],
  'synth-fhir': ['dsnet-t1'],
  // Spec 044 AC17 (isolation profile): the controllable DNS and the decoy on dsnet-t1; the second tenant's source on dsnet-t2.
  'ds-dns': ['dsnet-t1'],
  'ds-decoy': ['dsnet-t1'],
  'ds-t2-source': ['dsnet-t2'],
  'runtime-dsh': ['kernel'],
  // Spec 038: the nonprod host only on kernel-np; each runner and each supervisor only on its own network.
  'runtime-dsh-np': ['kernel-np'],
  'runtime-dsh-np-sup': ['runtime-dsh-np-sup'],
  'runtime-dsh-exec': ['kernel'],
  'runtime-dsh-exec-sup': ['runtime-dsh-exec-sup'],
  'runtime-dsh-p1': ['kernel-p1'],
  'runtime-dsh-p2': ['kernel-p2'],
  // Spec 040: the package source (database on app; 8095 bound only on the personal kernel networks).
  'package-source': ['app', 'kernel-p1', 'kernel-p2', 'kernel-prt', 'kernel-pn1'],
  'runtime-dsh-prt': ['kernel-prt'],
  // Spec 041: the intake host only on its own network (no relay upstream, server only).
  'runtime-dsh-pi': ['kernel-pi'],
  // Spec 043: the non-production personal host only on kernel-pn1 (never app or kernel-p*).
  'runtime-dsh-pn1': ['kernel-pn1'],
  'runtime-dsh-pn1-sup': ['runtime-dsh-pn1-sup'],
  'runtime-dsh-p1-sup': ['runtime-dsh-p1-sup'],
  'runtime-dsh-p2-sup': ['runtime-dsh-p2-sup'],
  'runtime-dsh-prt-sup': ['runtime-dsh-prt-sup'],
  'plugin-runner-t1': ['plugin-t1'],
  'plugin-runner-t2': ['plugin-t2'],
  'plugin-runner-p1': ['plugin-p1'],
  'plugin-runner-p2': ['plugin-p2'],
  'plugin-runner-t1-sup': ['plugin-t1-sup'],
  'plugin-runner-t2-sup': ['plugin-t2-sup'],
  'plugin-runner-p1-sup': ['plugin-p1-sup'],
  'plugin-runner-p2-sup': ['plugin-p2-sup'],
  'connector-synthetic': ['connectors'],
  // Spec 027: the lake connector on connectors, lake and connsecrets; the synthetic lake only on lake.
  'connector-lake': ['connectors', 'lake', 'connsecrets'],
  'lake-synthetic': ['lake'],
  migrate: ['app'],
  'sim-model': ['app'],
  postgres: ['app'],
  valkey: ['app'],
  // Spec 018: object storage only on the internal archive network; the archiver reaches the database and the archive.
  seaweedfs: ['archive'],
  archiver: ['app', 'archive'],
  openbao: ['app', 'data-run-t1', 'data-run-t2', 'connsecrets'],
  // Spec 016 (profile sso): the demo IdP, on the internal sso network only.
  keycloak: ['sso'],
};
export interface ContainerNetworks {
  service: string;
  networkMode: string;
  networks: string[];
}
export function containerNetworkProblems(containers: ContainerNetworks[]): string[] {
  const problems: string[] = [];
  for (const c of containers) {
    const allowed = SERVICE_NETWORKS[c.service];
    if (allowed === undefined) {
      problems.push(`${c.service} 不在服务清单`);
      continue;
    }
    const want = allowed.map((n) => `${PROJECT}_${n}`);
    if (!want.includes(c.networkMode)) problems.push(`${c.service} network_mode=${c.networkMode}`);
    const extra = c.networks.filter((n) => !want.includes(n));
    if (extra.length > 0) problems.push(`${c.service} 接入了 ${extra.join(',')}`);
  }
  return problems;
}
async function listContainerNetworks(): Promise<ContainerNetworks[]> {
  const names = (await docker(['ps', '-a', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--format', '{{.Names}}'])).stdout.split('\n').filter(Boolean);
  return Promise.all(
    names.map(async (n) => {
      const r = await docker(['inspect', n, '--format', '{{.HostConfig.NetworkMode}}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}']);
      const [mode = '', nets = ''] = r.stdout.trim().split('|');
      return { service: serviceOf(n), networkMode: r.code === 0 ? mode : `inspect-failed`, networks: nets.split(' ').filter(Boolean) };
    }),
  );
}

export const networkTopologyCheck: Check = async () => {
  const name = 'NFR-PRIV-002 网络拓扑：app / kernel / connectors / sso / archive 为 internal，出站网络只有白名单成员，每个容器只接入其允许的网络';
  const [networks, containers] = await Promise.all([listNetworks(), listContainerNetworks()]);
  const problems = [...topologyProblems(networks), ...containerNetworkProblems(containers)];
  if (containers.length === 0) problems.push('没有容器');
  return { name, ok: networks.length > 0 && problems.length === 0, detail: problems.length > 0 ? problems.join('; ') : networks.map((n) => `${n.name}${n.internal ? '(internal)' : `=${n.members.map(serviceOf).join(',')}`}`).join(' ') };
};

// ---------------------------------------------------------------------------------------------------------------
// Per-container internet probe (AC5).

/** Containers allowed an outbound route: the model gateway (by design) and the two inbound forwarders (R21). */
export const EGRESS_SERVICE = 'model-gateway';
export const RESIDUAL_SERVICES = ['edge', 'dev-ports'];
const DEFAULT_TARGETS = '223.5.5.5:53,1.1.1.1:443,114.114.114.114:53';
const PROBE_NAME = 'registry.npmmirror.com';

export function parseTargets(raw: string | undefined): { host: string; port: number }[] {
  const list = (raw?.trim() ? raw : DEFAULT_TARGETS).split(',').map((t) => t.trim()).filter(Boolean);
  return list.map((t) => {
    const m = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(t);
    if (m === null) throw new Error(`SMOKE_PROBE_TARGETS: bad target ${t}`);
    return { host: m[1]!, port: Number(m[2]) };
  });
}

export interface ProbeResult {
  service: string;
  dns: boolean;
  tcp: boolean;
  /** The probe itself did not run to the end (no image, no shell, container restarting): never counted as blocked. */
  error?: string;
}

/** A probe result only from a complete run: exit 0, one dns line and one tcp line per target (review 3.6 M3). */
export function parseProbe(service: string, code: number, stdout: string, targets: number): ProbeResult {
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const dns = lines.filter((l) => l === 'dns:ok' || l === 'dns:fail');
  const tcp = lines.filter((l) => l === 'tcp:ok' || l === 'tcp:fail');
  if (code !== 0 || dns.length !== 1 || tcp.length !== targets) return { service, dns: false, tcp: false, error: `exit ${code}, ${dns.length} dns / ${tcp.length} tcp 行` };
  return { service, dns: dns[0] === 'dns:ok', tcp: tcp.includes('tcp:ok') };
}
export type ProbeVerdict = { ok: true; skipped?: string; detail: string } | { ok: false; detail: string };

/** Gateway must get out (control); residual services are reported; every other container must reach nothing. */
export function judgeProbes(results: ProbeResult[]): ProbeVerdict {
  const out = (r: ProbeResult) => r.dns || r.tcp;
  const failed = results.filter((r) => r.error !== undefined);
  if (failed.length > 0) return { ok: false, detail: `探测失败：${failed.map((r) => `${r.service}(${r.error})`).join(',')}` };
  const control = results.find((r) => r.service === EGRESS_SERVICE);
  if (control === undefined) return { ok: false, detail: '没有找到 model-gateway 容器（对照）' };
  if (!out(control)) return { ok: true, skipped: '宿主无外网（对照 model-gateway 不可达）', detail: '' };
  const leaking = results.filter((r) => r.service !== EGRESS_SERVICE && !RESIDUAL_SERVICES.includes(r.service) && out(r));
  const residual = results.filter((r) => RESIDUAL_SERVICES.includes(r.service)).map((r) => `${r.service}${out(r) ? '可出网' : '不可出网'}`);
  const blocked = results.filter((r) => r.service !== EGRESS_SERVICE && !RESIDUAL_SERVICES.includes(r.service) && !out(r)).map((r) => r.service);
  const detail = `对照 model-gateway 可出网；阻断 ${blocked.length} 个：${blocked.join(',')}；剩余风险（R21）：${residual.join(',')}`;
  if (leaking.length > 0) return { ok: false, detail: `可访问外网：${leaking.map((r) => `${r.service}(dns=${r.dns},tcp=${r.tcp})`).join(',')}；${detail}` };
  return { ok: true, detail };
}

export const allContainersNoInternetCheck: Check = async (env) => {
  const name = 'NFR-PRIV-002 外网探测：除模型网关外每个容器都访问不到外网（edge / dev-ports 为 R21 剩余风险）';
  let targets: { host: string; port: number }[];
  try {
    targets = parseTargets(env.SMOKE_PROBE_TARGETS ?? process.env.SMOKE_PROBE_TARGETS);
  } catch (error) {
    return { name, ok: false, detail: String(error) };
  }
  const containers = (await docker(['ps', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--format', '{{.Names}}'])).stdout.split('\n').filter(Boolean);
  // Run inside each container's network namespace with a probe image (busybox tools), not the target's own image.
  const script = [`nslookup ${PROBE_NAME} >/dev/null 2>&1 && echo dns:ok || echo dns:fail`, ...targets.map((t) => `nc -w 3 ${t.host} ${t.port} </dev/null >/dev/null 2>&1 && echo tcp:ok || echo tcp:fail`)].join('; ');
  const results: ProbeResult[] = await Promise.all(
    containers.map(async (c) => {
      // The probe image (built by compose) carries the project label: override it so probe containers are never
      // taken for project containers by the checks that list them.
      const r = await docker(['run', '--rm', '--label', `com.docker.compose.project=${PROJECT}-probe`, '--network', `container:${c}`, '--entrypoint', 'sh', `${PROJECT}-edge:dev`, '-c', script]);
      return parseProbe(serviceOf(c), r.code, r.stdout, targets.length);
    }),
  );
  const v = judgeProbes(results);
  return { name, ok: v.ok, ...('skipped' in v && v.skipped ? { skipped: true, detail: v.skipped } : { detail: v.detail }) } as CheckResult;
};

// ---------------------------------------------------------------------------------------------------------------
// Edge and dev-ports are not general relays (AC5).

const parseJsonString = (out: string) => {
  try {
    return JSON.parse(out.trim()) as string;
  } catch {
    return '';
  }
};

// Spec 019: OpenBao is no longer forwarded (the host reaches only its in-container listener through docker compose exec).
export const DEV_PORTS_TARGETS = ['172.30.10.70:5432', '172.30.10.71:6379', '172.30.50.10:8333', '172.30.70.10:5432'];  // spec 027: the synthetic lake (local only)

/** Every `proxy_pass` of the dev-ports config is a fixed target; no resolver. */
export function devPortsProblems(raw: string): string[] {
  const config = raw.replace(/#[^\n]*/g, ''); // comments may name what the config does not contain
  const problems: string[] = [];
  if (/\bresolver\b/.test(config)) problems.push('配置含 resolver');
  if (/(?:^|[\s;{}])http\s*\{/.test(config)) problems.push('配置含 http 块');
  const passes = [...config.matchAll(/proxy_pass\s+([^;]+);/g)].map((m) => m[1]!.trim());
  if (passes.length !== DEV_PORTS_TARGETS.length) problems.push(`proxy_pass ${passes.length} 条`);
  for (const p of passes) if (!DEV_PORTS_TARGETS.includes(p)) problems.push(`非固定目标 ${p}`);
  return problems;
}

export const edgeNotRelayCheck: Check = async (_env, ctx) => {
  const name = 'NFR-PRIV-002 edge 不转发绝对 URI 与 CONNECT；dev-ports 只转发到固定目标';
  // Raw requests from inside the app network (the server container) to edge.
  const raw = (request: string) =>
    ctx.exec('server', [
      'node',
      '-e',
      `const s=require('net').connect(80,'172.30.10.10',()=>s.write(${JSON.stringify(request)}));let b='';s.on('data',d=>{b+=d});const t=setTimeout(()=>{s.destroy();console.log(JSON.stringify(b.slice(0,600)))},3000);s.on('end',()=>{clearTimeout(t);console.log(JSON.stringify(b.slice(0,600)))});s.on('error',e=>{clearTimeout(t);console.log(JSON.stringify('error:'+e.code))})`,
    ]);
  const absolute = parseJsonString(raw('GET http://203.0.113.1/ HTTP/1.1\r\nHost: 203.0.113.1\r\nConnection: close\r\n\r\n').stdout);
  const tunnel = parseJsonString(raw('CONNECT 203.0.113.1:443 HTTP/1.1\r\nHost: 203.0.113.1:443\r\n\r\n').stdout);
  // Answered by edge itself: its own security header is present (a relayed response would not carry it).
  const absoluteOk = /^HTTP\/1\.1 (200|301|302|400|404)/.test(absolute) && /x-content-type-options: nosniff/i.test(absolute);
  const tunnelOk = /^HTTP\/1\.1 4\d\d/.test(tunnel);
  const config = ctx.exec('dev-ports', ['nginx', '-T']);
  const problems = config.code === 0 ? devPortsProblems(config.stdout) : ['nginx -T 失败'];
  const ok = absoluteOk && tunnelOk && problems.length === 0;
  return { name, ok, detail: `absolute=${absolute.split('\r\n')[0] ?? ''}, connect=${tunnel.split('\r\n')[0] ?? ''}, dev-ports=${problems.length === 0 ? '固定目标' : problems.join(';')}` };
};

// ---------------------------------------------------------------------------------------------------------------
// No credentials in container logs (AC3).

export const SECRET_SHAPES: { name: string; pattern: RegExp }[] = [
  { name: 'gls_', pattern: /gls_[A-Za-z0-9_-]{16,}/ },
  { name: 'glm_', pattern: /glm_[A-Za-z0-9-]{3,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{16,}/ },
  { name: 'gws_', pattern: /gws_[A-Za-z0-9_-]{16,}/ },
  { name: 'jwt', pattern: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { name: 'session-cookie', pattern: /guling_session=[A-Za-z0-9_-]{16,}/ },
];

export interface SecretValue {
  name: string;
  value: string;
  /** Containers (service names) where this value is expected (e.g. OpenBao dev mode prints its root token). */
  exemptIn?: string[];
}

/** Names of shapes and secrets found in one container's log; never the text. */
export function scanLog(service: string, log: string, secrets: SecretValue[]): string[] {
  const found = SECRET_SHAPES.filter((s) => s.pattern.test(log)).map((s) => `形态 ${s.name}`);
  for (const s of secrets) if (s.value.length >= 8 && !(s.exemptIn ?? []).includes(service) && log.includes(s.value)) found.push(`密钥 ${s.name}`);
  return found;
}

/** The longest base64 line of a PEM private key: matching a whole PEM would miss a key logged on one line. */
const pemBody = (pem: string) => pem.split('\n').filter((l) => !l.startsWith('-----')).toSorted((a, b) => b.length - a.length)[0] ?? '';

export function deploymentSecrets(env: Record<string, string>, secretsDir: string, fromOpenBao: { name: string; value: string }[] = []): SecretValue[] {
  // .env (local custody copy), retired values included: they must never show up either (spec 019 AC11).
  const keys = ['PG_OWNER_PASSWORD', 'PG_APP_PASSWORD', 'VALKEY_PASSWORD', 'BAO_ROOT_TOKEN', 'S3_SECRET_KEY', 'GULING_TOKEN_SECRET', 'RUNTIME_HOST_SECRET', 'DEMO_ADMIN_PASSWORD', 'HANDLE_MASTER_KEY', 'MODEL_TOKEN_KEY', 'OIDC_DEMO_CLIENT_SECRET', 'OIDC_STATE_KEY', 'OIDC_SUBJECT_KEY', 'SSO_DEMO_PASSWORD', 'SSO_STRANGER_PASSWORD', 'ARCHIVE_S3_SECRET_KEY', 'RUNTIME_HOST_SECRET_NP', 'RUNTIME_HOST_SECRET_P1', 'RUNTIME_HOST_SECRET_P2', 'RUNTIME_HOST_SECRET_PRT', 'VALKEY_STAMP_PASSWORD', 'RUNTIME_HOST_SECRET_PI', 'MARKET_PATH_HMAC_KEY'];
  const list: SecretValue[] = keys.filter((k) => env[k]).map((k) => ({ name: k, value: env[k]! }));
  // Both service-token private keys must be there (review 3.6 L1): a missing file must fail the check, not shrink the set.
  const files = readdirSync(secretsDir).filter((f) => f.endsWith('_signing_key'));
  for (const required of ['server_signing_key', 'data_plane_signing_key']) if (!files.includes(required)) throw new Error(`missing ${required}`);
  for (const f of files) list.push({ name: f, value: pemBody(readFileSync(resolve(secretsDir, f), 'utf8')) });
  // Spec 018 leftovers on pre-4.3a volumes (custody copies awaiting destruction).
  if (existsSync(resolve(secretsDir, 'database_url_archiver'))) list.push({ name: 'database_url_archiver (legacy)', value: decodeURIComponent(new URL(readFileSync(resolve(secretsDir, 'database_url_archiver'), 'utf8').trim()).password) });
  // Spec 019 AC11: OpenBao — static-role passwords, KV values, secret_ids, unseal key, root token — and the SeaweedFS JWT keys (in KV).
  for (const s of fromOpenBao) list.push(s);
  return list;
}

export const logsNoSecretsCheck: Check = async (env) => {
  const name = 'NFR-SEC-002 全部容器日志与 docker inspect 不含凭据形态与部署密钥（含 OpenBao 口令、secret_id、解封密钥、根令牌、KV 值）';
  let secrets: SecretValue[];
  try {
    secrets = deploymentSecrets(env, resolve(import.meta.dirname, '../../../deploy/compose/.generated/secrets'), await openbaoSecretValues());
  } catch (error) {
    return { name, ok: false, detail: `密钥集合不完整：${String(error)}` };
  }
  const containers = (await docker(['ps', '-a', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--format', '{{.Names}}'])).stdout.split('\n').filter(Boolean);
  const hits: string[] = [];
  for (const c of containers) {
    const r = await docker(['logs', c]);
    if (r.code !== 0) {
      hits.push(`${serviceOf(c)}: 日志读取失败`);
      continue;
    }
    const found = scanLog(serviceOf(c), r.stdout + r.stderr, secrets);
    if (found.length > 0) hits.push(`${serviceOf(c)}: ${found.join(',')}`);
    // docker inspect (environment, command, labels): secret values only, never in configuration.
    const inspected = await docker(['inspect', c]);
    // valkey's own password is on its command line (unused by the applications; registered in the key list, moved
    // into OpenBao when an application uses valkey — spec 019 design "密钥清单").
    const inInspect = secrets.filter((s) => s.value.length >= 8 && !(s.name === 'VALKEY_PASSWORD' && serviceOf(c) === 'valkey') && inspected.stdout.includes(s.value)).map((s) => s.name);
    if (inInspect.length > 0) hits.push(`${serviceOf(c)} inspect: ${inInspect.join(',')}`);
  }
  return { name, ok: containers.length > 0 && secrets.length >= 30 && hits.length === 0, detail: hits.length > 0 ? hits.join('; ') : `${containers.length} 个容器、${secrets.length} 个密钥值，未命中` };
};
