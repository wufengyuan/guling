// Spec 019 AC4 / AC2 / AC8 / AC16: what the compose file mounts and sets. Text-level parse of the services (no docker):
// the OpenBao clients mount only their AppRole files and the public CA; no retired secret is mounted anywhere.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const text = readFileSync(join(import.meta.dirname, '../../../deploy/compose/docker-compose.yml'), 'utf8');
const servicesText = text.slice(text.indexOf('\nservices:\n'));
function service(name: string): string {
  const start = servicesText.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`no service ${name}`);
  const rest = servicesText.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}
function secretsOf(name: string): string[] {
  const s = service(name);
  const inline = /\n {4}secrets: \[([^\]]*)\]/.exec(s);
  if (inline) return inline[1]!.split(',').map((x) => x.trim()).filter(Boolean);
  const block = /\n {4}secrets:\n((?: {6}- [a-z_]+\n)+)/.exec(s);
  return block ? block[1]!.split('\n').map((l) => l.replace(/^ {6}- /, '').trim()).filter(Boolean) : [];
}

const RETIRED = ['database_url_app', 'server_signing_key', 'data_plane_signing_key', 'handle_master_key', 'model_token_key', 'oidc_client_secret', 'oidc_state_key', 'oidc_subject_key', 'audit_signing_key', 'audit_public_keys', 'database_url_archiver', 'archive_s3_secret_key', 'server_public_key'];

describe('REQ-OPS-004 服务不再挂载密钥文件（规格 019 AC4）', () => {
  it.each([
    ['server', 'server'],
    ['data-plane', 'data_plane'],
    ['model-gateway', 'model_gateway'],
    ['archiver', 'archiver'],
  ])('%s mounts only its AppRole files and the OpenBao CA, and reaches OpenBao over TLS', (name, prefix) => {
    // Spec 039 design 7 / 8: the personal listeners' TLS material and the Valkey stamp password are files (design "配置").
    // Spec 044: the data runner's mTLS client identities and the data gateway's Valkey user (files; no secret value in OpenBao paths).
    const personal: Record<string, string[]> = { 'data-plane': ['personal_ca', 'dp_personal_cert', 'dp_personal_key', 'valkey_stamp_password', 'data_ca', 'data_dp_cert', 'data_dp_key', 'valkey_dgate_password'], 'model-gateway': ['personal_ca', 'gateway_personal_cert', 'gateway_personal_key', 'valkey_stamp_password'], server: ['data_ca', 'data_server_cert', 'data_server_key'] };
    expect(secretsOf(name).toSorted()).toEqual(['openbao_ca', `${prefix}_approle_role_id`, `${prefix}_approle_secret_id`, ...(personal[name] ?? [])].toSorted());
    const s = service(name);
    expect(s).toContain('OPENBAO_ADDR: https://172.30.10.73:8200');
    expect(s).not.toMatch(/SECRETS_BACKEND|GULING_ALLOW_FILE_SECRETS|NODE_EXTRA_CA_CERTS/);
    expect(s).toMatch(/DATABASE_URL: postgres:\/\/guling_[a-z]+@172\.30\.10\.70:5432\/guling\n/);
    expect(s).toMatch(/openbao: \{ condition: service_healthy \}/);
  });

  it('server no longer mounts runtime_host_secret (read from platform/server/runtime-host); only runtime-dsh does', () => {
    expect(secretsOf('server')).not.toContain('runtime_host_secret');
    expect(secretsOf('runtime-dsh')).toEqual(['runtime_host_secret']);
  });

  it('no service mounts a retired secret, and the top-level list no longer declares them', () => {
    for (const name of ['server', 'data-plane', 'model-gateway', 'archiver', 'migrate', 'connector-synthetic', 'runtime-dsh', 'postgres']) for (const r of RETIRED) expect(secretsOf(name), `${name}:${r}`).not.toContain(r);
    const top = text.slice(text.indexOf('\nsecrets:\n'), text.indexOf('\nvolumes:\n'));
    for (const r of RETIRED) expect(top, r).not.toMatch(new RegExp(`\\n  ${r}:`));
  });

  it('the OIDC client secret is a reference into OpenBao, never a file', () => {
    expect(service('server')).toContain('"clientSecretRef":"platform:server/oidc/${DEMO_TENANT_CODE:-demo-hospital}#clientSecret"');
    expect(service('server')).not.toContain('clientSecretFile');
  });
});

describe('REQ-OPS-004 数据库与 OpenBao 的部署形态（规格 019 AC1、AC8、AC16）', () => {
  it('postgres: owner password only as a file, pg_hba and SCRAM; no password in the environment', () => {
    const s = service('postgres');
    expect(s).toContain('POSTGRES_PASSWORD_FILE: /run/secrets/pg_owner_password');
    expect(s).not.toMatch(/POSTGRES_PASSWORD:|GULING_APP_PASSWORD/);
    expect(s).toContain('hba_file=/etc/postgresql/pg_hba.conf');
    expect(s).toContain('password_encryption=scram-sha-256');
  });

  it('migrate has the fixed address the owner may connect from', () => {
    expect(service('migrate')).toContain('ipv4_address: 172.30.10.15');
  });

  it('openbao: no dev mode, raft + audit volumes, read-only, health = unsealed, app network only', () => {
    const s = service('openbao');
    expect(s).not.toMatch(/-dev|BAO_DEV_ROOT_TOKEN_ID|BAO_ROOT_TOKEN/);
    expect(s).toContain('baodata:/openbao/file');
    expect(s).toContain('baoaudit:/openbao/logs');
    expect(s).toContain('read_only: true');
    expect(s).toContain('"bao", "status", "-address=http://127.0.0.1:8201"');
    expect(s).toMatch(/networks:\n\s+app: \{ ipv4_address: 172\.30\.10\.73 \}\n/);
    expect(s).not.toContain('ports:');
  });

  it('dev-ports no longer forwards OpenBao', () => {
    expect(service('dev-ports')).not.toMatch(/8200|BAO_PORT/);
    expect(readFileSync(join(import.meta.dirname, '../../../deploy/compose/dev-ports/nginx.conf'), 'utf8')).not.toContain('172.30.10.73');
  });

  it.each(['postgres', 'valkey', 'seaweedfs', 'openbao'])('%s drops every capability (no NET_RAW) and adds none of NET_RAW / NET_ADMIN', (name) => {
    const s = service(name);
    expect(s).toContain('cap_drop: [ALL]');
    expect(s).not.toMatch(/cap_add: \[[^\]]*(NET_RAW|NET_ADMIN|IPC_LOCK|SYS_ADMIN)/);
  });

  it('pg_hba: each role from its own address, everything else rejected (IPv4, IPv6, local non-owner)', () => {
    const hba = readFileSync(join(import.meta.dirname, '../../../deploy/compose/postgres/pg_hba.conf'), 'utf8')
      .split('\n')
      .map((l) => l.replace(/#.*/, '').trim())
      .filter(Boolean)
      .map((l) => l.split(/\s+/).join(' '));
    expect(hba).toEqual([
      'local all guling_owner trust',
      'local all all reject',
      'host guling guling_owner 172.30.10.15/32 scram-sha-256',
      'host guling guling_owner 172.30.10.80/32 scram-sha-256',
      'host /^guling_t[0-9a-f]{8}$ guling_owner 172.30.10.80/32 scram-sha-256',
      'host guling guling_app 172.30.10.20/32 scram-sha-256',
      'host guling guling_app 172.30.10.80/32 scram-sha-256',
      'host guling guling_dataplane 172.30.10.30/32 scram-sha-256',
      'host guling guling_gateway 172.30.10.60/32 scram-sha-256',
      'host guling guling_archiver 172.30.10.25/32 scram-sha-256',
      'host guling guling_bao 172.30.10.73/32 scram-sha-256',
      'host guling guling_pkgsrc 172.30.10.26/32 scram-sha-256',
      'include_if_exists /var/lib/postgresql/data/guling_backfill_hba.conf',
      'host all all 0.0.0.0/0 reject',
      'host all all ::/0 reject',
    ]);
  });
});

describe('REQ-OPS-004 数据湖的密钥分布（规格 027 AC3 / T008）', () => {
  it('lake-synthetic: the registered /run/secrets exception — owner and six role passwords (synthetic data only, local compose)', () => {
    expect(secretsOf('lake-synthetic').toSorted()).toEqual(['lake_owner_password', 'lake_demo1_r1', 'lake_demo1_r2', 'lake_demo1_r3', 'lake_demo2_r1', 'lake_demo2_r2', 'lake_demo2_r3'].toSorted());
    expect(service('lake-synthetic')).toMatch(/lake: \{ ipv4_address: 172\.30\.70\.10 \}\n/);
    expect(service('lake-synthetic')).not.toMatch(/\n {6}(app|connectors|kernel|connsecrets):/);
  });

  it('NFR-SEC-002 sim-model: the supervisor canary seed only as a mounted file, never in the environment (docker inspect)', () => {
    const s = service('sim-model');
    expect(secretsOf('sim-model')).toEqual(['supervisor_canary_seed']);
    expect(s).toContain('SIM_SUPERVISOR_SEED_FILE: /run/secrets/supervisor_canary_seed');
    expect(s).not.toMatch(/SIM_SUPERVISOR_SEED:|SUPERVISOR_CANARY_SEED/);
    expect(text).toContain('supervisor_canary_seed: { file: ./.generated/secrets/supervisor_canary_seed }');
  });

  it('spec 023 AC18: the test recorder directory is a tmpfs writable by the service user (uid 999) only', () => {
    for (const svc of ['data-plane', 'model-gateway']) expect(service(svc), svc).toContain('"/run/guling-record:size=16m,noexec,nosuid,uid=999,gid=999,mode=0700"');
  });

  it('lake-synthetic: pg_hba lets the image initialisation reach the maintenance database over the socket only; graded roles unchanged', () => {
    const hba = readFileSync(join(import.meta.dirname, '../../../deploy/compose/lake/pg_hba.conf'), 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean).map((l) => l.split(/\s+/).join(' '));
    // The entrypoint creates POSTGRES_DB from the `postgres` database (socket, lake_owner); nothing else is added.
    expect(hba).toEqual([
      'local lake lake_owner trust',
      'local postgres lake_owner trust',
      'local all all reject',
      'host lake lake_owner 172.30.70.80/32 scram-sha-256',
      'host lake lake_demo1_r1,lake_demo1_r2,lake_demo1_r3,lake_demo2_r1,lake_demo2_r2,lake_demo2_r3 172.30.70.20/32 scram-sha-256',
      'host all all 0.0.0.0/0 reject',
      'host all all ::/0 reject',
    ]);
  });

  it('lake-synthetic: healthy only once the initialisation completed (listener up and the last grant of the role script present)', () => {
    const s = service('lake-synthetic');
    expect(s).toContain('pg_isready -h 172.30.70.10');
    expect(s).toContain("has_column_privilege('lake_demo2_r3', 'svc_demo2.discharge_notes', 'note', 'select')");
  });

  it('connector-lake: no password file and no password variable; only its AppRole files, the CA and the public bus keys', () => {
    expect(secretsOf('connector-lake').toSorted()).toEqual(['connector_lake_approle_role_id', 'connector_lake_approle_secret_id', 'data_plane_public_key', 'data_plane_sm2_public_key', 'openbao_ca'].toSorted());
    const s = service('connector-lake');
    expect(s).toContain('OPENBAO_ADDR: https://172.30.71.73:8200');
    expect(s).not.toMatch(/PASSWORD|lake_owner|secrets\/lake_|- lake_demo/); // role names appear in LAKE_SOURCES; passwords never
    expect(s).toMatch(/read_only: true/);
    expect(s).toMatch(/replicas: 1/);
    // Networks: connectors, lake, connsecrets only.
    expect([...s.matchAll(/\n {6}([a-z0-9-]+): \{ ipv4_address/g)].map((m) => m[1]).toSorted()).toEqual(['connectors', 'connsecrets', 'lake']);
  });

  it('data-plane reads the model backends file (spec 024 composition, required in production images)', () => {
    const s = service('data-plane');
    expect(s).toContain('MODEL_BACKENDS_FILE: /run/guling/model-backends.json');
    expect(s).toContain('- ./model-backends.json:/run/guling/model-backends.json:ro');
  });

  it('the development domain-only egress override is on the gateway (and the server, display only) and off unless set in the local env file', () => {
    expect(service('model-gateway')).toContain('GULING_DEV_DOMAIN_ONLY_EGRESS: ${GULING_DEV_DOMAIN_ONLY_EGRESS:-0}');
    expect(service('model-gateway')).toContain('GULING_DEPLOYMENT: compose-dev');
    // The server reads it for display only (the label); the data plane never.
    expect(service('server')).toContain('GULING_DEV_DOMAIN_ONLY_EGRESS: ${GULING_DEV_DOMAIN_ONLY_EGRESS:-0}');
    expect(service('data-plane')).not.toContain('GULING_DEV_DOMAIN_ONLY_EGRESS');
  });

  it('data-plane registers lake as statistical with its L0 list fixed', () => {
    expect(service('data-plane')).toContain('{"name":"lake","url":"http://172.30.30.41:9102/mcp","statistical":true,"l0Tools":["icd_lookup"],"domain":"in-domain"}');
  });
});
