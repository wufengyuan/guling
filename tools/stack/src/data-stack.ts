// Spec 044 T013: the data plugin runner of the local compose — DATA_ALWAYS_DENY generated item by item from the compose
// networks (every one except dsnet-*, security M6), the development certificates (runner server certificate naming its
// pinned tenant, the server / data-plane client identities, the synthetic data sources' CA and server certificates), and
// the runner's OpenBao side (its own policy — exactly read on kv/data/guling/data-sources/<tenant>/* — and AppRole bound to
// its control address, the synthetic sources' credentials, the claims key pair). Everything lands in
// deploy/compose/.generated (gitignored); nothing here prints a secret.
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { devPki } from '@guling/relay-stamp';
import { Bao, issueSecretId, ownerSql, secretIdValid, type Paths, type Runner } from './openbao.ts';

export const DATA_RUNNER_ID = 'data-runner-t1';
export const DATA_RUNNER_IP = '172.30.140.20';
/** OpenBao's listener on the runner's control network (the runner is on no other network that reaches it). */
export const BAO_DATA_IP = '172.30.140.73';
export const DATA_RUNNER_URL = `https://${DATA_RUNNER_ID}:8443`;

/**
 * Prototype P0-2 (spec 044 revision 2026-11-23): the development stack's data runners, one per demo tenant, each statically
 * pinned (certificate, AppRole policy, DATA_RUNNERS) exactly like t1. `seed` writes the synthetic source credentials into
 * OpenBao for that tenant (t1 only: the second tenant's administrator enters them in the console).
 */
export interface DevDataRunner { id: string; ip: string; envKey: string; tenantCodeKey: string; fileStem: string; seed: boolean }
export const DEV_DATA_RUNNERS: readonly DevDataRunner[] = [
  { id: DATA_RUNNER_ID, ip: DATA_RUNNER_IP, envKey: 'DATA_RUNNER_T1_TENANT', tenantCodeKey: 'DEMO_TENANT_CODE', fileStem: 'data_runner_t1', seed: true },
  { id: 'data-runner-t2', ip: '172.30.150.20', envKey: 'DATA_RUNNER_T2_TENANT', tenantCodeKey: 'DEMO2_TENANT_CODE', fileStem: 'data_runner_t2', seed: false },
];
/** Placeholder tenants before the stack has bootstrapped them (compose defaults; never a real tenant id). */
export const PLACEHOLDER_TENANT: Record<string, string> = { DATA_RUNNER_T1_TENANT: '00000000-0000-4000-8000-000000000000', DATA_RUNNER_T2_TENANT: '00000000-0000-4000-8000-000000000001' };
/** The second demo tenant's synthetic sources (same host names as t1, only resolvable on dsnet-d2). */
export const DATA_ALLOWLIST_SEED_D2 = [{ cidr: '172.30.151.30/32', ports: [5432] }, { cidr: '172.30.151.31/32', ports: [8443] }];

/** The synthetic data sources on dsnet-t1 (registered hostnames are network aliases; TLS end to end). */
export const DATA_SOURCE_HOSTS = {
  pg: { hostname: 'synth-pg.example.internal', ip: '172.30.141.30', port: 5432, protocol: 'postgresql' as const, credentialRef: 'synth-pg-ro', httpCredentialRef: 'synth-pg-ro-http' },
  fhir: { hostname: 'synth-fhir.example.internal', ip: '172.30.141.31', port: 8443, protocol: 'https' as const, credentialRef: 'synth-fhir-token', httpCredentialRef: 'synth-fhir-token-http' },
};
/** Spec 044 AC17: the controllable DNS of the isolation profile (`ds-dns` on dsnet-t1). */
export const DS_DNS_IP = '172.30.141.53';
/** Isolation-only red-team helpers on the data source networks (decoy outside the allowlist, second tenant's source). */
export const REDTEAM_DATA_HOSTS = {
  decoy: { hostname: 'rt-decoy.example.internal', ip: '172.30.141.40', port: 5432 },
  t2: { hostname: 'synth-pg-t2.example.internal', ip: '172.30.144.30', port: 5432 },
};
/** The runner's resolvers for the active compose profiles: ds-dns only in the isolation profile, else the container's. */
export const dataDnsServersFor = (profiles: string): string => (profiles.split(',').map((x) => x.trim()).includes('isolation') ? DS_DNS_IP : '');
/** Security M6: the seed allowlist covers each synthetic source alone (/32), never the whole dsnet-t1. */
export const DATA_ALLOWLIST_SEED = Object.values(DATA_SOURCE_HOSTS).map((h) => ({ cidr: `${h.ip}/32`, ports: [h.port] }));

/** Every compose network subnet except dsnet-* (listed one by one; never "everything except"). */
export function alwaysDenyFromCompose(composeText: string): string[] {
  const out: string[] = [];
  for (const m of composeText.matchAll(/\n {2}([a-z0-9-]+):\n(?: {4}[^\n]*\n)*? {4}ipam: \{ config: \[\{ subnet: ([0-9./]+)/g)) {
    if (!m[1]!.startsWith('dsnet-')) out.push(m[2]!);
  }
  return [...new Set(out)];
}

export const dataTlsDirOf = (composeDir: string) => join(composeDir, '.generated', 'data-tls');

/**
 * Copies a CA certificate for a compose file secret only when its content changed (found on the full stack: a copy
 * rewritten on every `stack:up` was seen by a recreated container with the source's 0600 mode, unreadable for the data
 * sandboxes' uid 65534). The caller sets the mode.
 */
function copyIfChanged(src: string, dest: string): void {
  const data = readFileSync(src);
  if (existsSync(dest) && readFileSync(dest).equals(data)) return;
  writeFileSync(dest, data, { mode: 0o644 });
}

/** Certificates (re-issued only when their names change): the runner's names its pinned tenant (security L1). */
export function ensureDataTls(composeDir: string, tenants: Record<string, string>): void {
  const dir = dataTlsDirOf(composeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const issueFrom = (pki: ReturnType<typeof devPki>) => (name: string, sans: string[], eku: 'clientAuth' | 'serverAuth') => {
    const sanFile = join(dir, `${name}.sans`);
    if (existsSync(join(dir, `${name}.crt`)) && existsSync(sanFile) && readFileSync(sanFile, 'utf8') === sans.join(',')) return;
    const c = pki.issue(name, sans, eku);
    copyFileSync(c.certFile, join(dir, `${name}.crt`));
    copyFileSync(c.keyFile, join(dir, `${name}.key`));
    writeFileSync(sanFile, sans.join(','), { mode: 0o600 });
  };
  const control = issueFrom(devPki(dir, 'guling-dev-data-ca', 365));
  for (const r of DEV_DATA_RUNNERS) control(r.id, [r.id, `tenant-${tenants[r.envKey] ?? PLACEHOLDER_TENANT[r.envKey]!}.data-runner`], 'serverAuth');
  control('server', ['server'], 'clientAuth');
  control('data-plane', ['data-plane'], 'clientAuth');
  copyIfChanged(join(dir, 'guling-dev-data-ca.pem'), join(dir, 'ca.crt'));
  // The data sources' own CA (the runner's sandboxes trust it through NODE_EXTRA_CA_CERTS; TLS is end to end).
  const sources = issueFrom(devPki(dir, 'guling-dev-ds-ca', 365));
  sources('synth-pg', [DATA_SOURCE_HOSTS.pg.hostname], 'serverAuth');
  sources('synth-fhir', [DATA_SOURCE_HOSTS.fhir.hostname], 'serverAuth');
  copyIfChanged(join(dir, 'guling-dev-ds-ca.pem'), join(dir, 'ds-ca.crt'));
  // Security review L9: certificates 0644, private keys 0600 (each read by its own container; the data sandboxes read the
  // runner's own 0644 copy of the data source CA, never these files).
  for (const f of ['ca.crt', 'ds-ca.crt', ...DEV_DATA_RUNNERS.map((r) => `${r.id}.crt`), 'server.crt', 'data-plane.crt', 'synth-pg.crt', 'synth-fhir.crt']) chmodSync(join(dir, f), 0o644);
  for (const f of [...DEV_DATA_RUNNERS.map((r) => `${r.id}.key`), 'server.key', 'data-plane.key', 'synth-pg.key', 'synth-fhir.key']) chmodSync(join(dir, f), 0o600);
}

/** The demo tenant the runner is pinned to (created by the migrate service's bootstrap). */
export function demoTenantId(r: Runner, env: Record<string, string>, codeKey: string = 'DEMO_TENANT_CODE'): string {
  const code = env[codeKey] ?? (codeKey === 'DEMO2_TENANT_CODE' ? 'demo-clinic' : 'demo-hospital');
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(code)) throw new Error('DEMO_TENANT_CODE is invalid');
  const id = ownerSql(r, `select id from tenants where code = '${code}';\n`).trim();
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('演示租户不存在（迁移未完成？）');
  return id;
}

/** The runner's policy: token self-service and exactly read on its tenant's data source credentials (re-review 7). */
export function dataRunnerPolicy(tenantId: string, runnerId: string = DATA_RUNNER_ID): string {
  if (!/^[0-9a-f-]{36}$/.test(tenantId)) throw new Error('invalid tenant id');
  return [
    `# guling-${runnerId}（规格 044，生成文件）：只读本租户的数据源凭据；声明私钥与任何平台路径都不可读。`,
    'path "auth/token/renew-self" { capabilities = ["update"] }',
    'path "auth/token/lookup-self" { capabilities = ["read"] }',
    `path "kv/data/guling/data-sources/${tenantId}/*" { capabilities = ["read"] }`,
    '',
  ].join('\n');
}

/**
 * OpenBao side of the data runner: policy + AppRole bound to the runner's control address, its role_id / secret_id files
 * (secret_id 0400), the synthetic sources' credentials under the demo tenant, and the claims key pair (private key for the
 * data plane, public key for the server).
 */
export function configureDataRunner(r: Runner, p: Paths, rootToken: string, tenantId: string, env: Record<string, string>, log: (s: string) => void = console.log, runner: DevDataRunner = DEV_DATA_RUNNERS[0]!): void {
  const bao = new Bao(r, rootToken);
  const role = `guling-${runner.id}`;
  bao.must(['policy', 'write', role, '-'], dataRunnerPolicy(tenantId, runner.id));
  bao.write(`auth/approle/role/${role}`, { token_policies: [role], token_no_default_policy: true, secret_id_bound_cidrs: [`${runner.ip}/32`], token_bound_cidrs: [`${runner.ip}/32`], token_ttl: '1h', token_max_ttl: '24h', secret_id_ttl: 0, token_type: 'service' });
  const roleId = bao.json<{ data: { role_id: string } }>(['read', `auth/approle/role/${role}/role-id`]).data.role_id;
  const roleFile = join(p.secrets, `${runner.fileStem}_approle_role_id`);
  writeFileSync(roleFile, roleId, { mode: 0o600 });
  const secretFile = join(p.secrets, `${runner.fileStem}_approle_secret_id`);
  const current = existsSync(secretFile) ? readFileSync(secretFile, 'utf8').trim() : '';
  if (current === '' || !secretIdValid(bao, role, current)) {
    if (existsSync(secretFile)) chmodSync(secretFile, 0o600);
    writeFileSync(secretFile, issueSecretId(bao, role), { mode: 0o400 });
    log(`已为 ${role} 签发 secret_id（绑定 ${runner.ip}/32）`);
  }
  chmodSync(secretFile, 0o400);
  if (!runner.seed) return;
  // Synthetic data source credentials (the runner's only readable secrets; the server sees metadata only).
  // Spec 046: a second reference per source for the HTTP sample (one reference per install; same synthetic account).
  for (const [ref, value] of [[DATA_SOURCE_HOSTS.pg.credentialRef, env.SYNTH_PG_RO_PASSWORD], [DATA_SOURCE_HOSTS.fhir.credentialRef, env.SYNTH_FHIR_TOKEN], [DATA_SOURCE_HOSTS.pg.httpCredentialRef, env.SYNTH_PG_RO_PASSWORD], [DATA_SOURCE_HOSTS.fhir.httpCredentialRef, env.SYNTH_FHIR_TOKEN]] as const) {
    if (value === undefined || value.length < 16) throw new Error('synthetic data source credential missing in the local custody copy');
    const path = `guling/data-sources/${tenantId}/${ref}`;
    const have = bao.kvExists('kv', path) ? bao.kvGet('kv', path).value : undefined;
    if (have !== value) bao.must(['kv', 'put', '-mount=kv', path, 'value=-'], value);
  }
  // Claims key pair (design 4.3): generated once into the local custody copy, private key for the data plane only.
  const claimsFile = join(p.secrets, 'data_claims_key');
  if (!existsSync(claimsFile)) writeFileSync(claimsFile, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 });
  const priv = readFileSync(claimsFile, 'utf8');
  const pub = createPublicKey(priv).export({ type: 'spki', format: 'pem' }).toString();
  const field = (path: string, f: string) => (bao.kvExists('platform', path) ? bao.kvGet('platform', path)[f] : undefined);
  if (field('data-plane/claims', 'privateKeyPem') !== priv.trim()) bao.must(['kv', 'put', '-mount=platform', 'data-plane/claims', 'privateKeyPem=-'], priv.trim());
  if (field('server/data-claims-public', 'publicKeyPem') !== pub.trim()) bao.must(['kv', 'put', '-mount=platform', 'server/data-claims-public', 'publicKeyPem=-'], pub.trim());
}

/** Spec 023 AC18 (M3): `isolation` only when COMPOSE_PROFILES includes the isolation profile; otherwise empty (off). */
export const testRecorderFor = (profiles: string): string => (profiles.split(',').map((p) => p.trim()).includes('isolation') ? 'isolation' : '');
