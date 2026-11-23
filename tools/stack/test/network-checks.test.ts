// Spec 015 smoke helpers: topology, probe verdicts, dev-ports config, log scanning. Synthetic values only.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { containerNetworkProblems, deploymentSecrets, devPortsProblems, judgeProbes, parseProbe, parseTargets, scanLog, serviceOf, topologyProblems, type NetworkInfo } from '../src/network-checks.ts';

/** Spec 018: the audit signing key, the archiver's connection string and its S3 secret. */
const archiverFiles = (dir: string) => {
  writeFileSync(join(dir, 'audit_signing_key'), '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIauditauditauditaudit\n-----END PRIVATE KEY-----\n');
  writeFileSync(join(dir, 'database_url_archiver'), 'postgres://guling_archiver:synthetic-archiver-pass@postgres:5432/guling');
  writeFileSync(join(dir, 'archive_s3_secret_key'), 'synthetic-archive-s3-secret');
};
const good: NetworkInfo[] = [
  { name: 'guling_app', internal: true, members: ['guling-server-1', 'guling-postgres-1'] },
  { name: 'guling_kernel', internal: true, members: ['guling-runtime-dsh-1'] },
  { name: 'guling_connectors', internal: true, members: [] },
  { name: 'guling_sso', internal: true, members: ['guling-edge-1', 'guling-server-1', 'guling-keycloak-1'] },
  { name: 'guling_archive', internal: true, members: ['guling-seaweedfs-1', 'guling-archiver-1', 'guling-dev-ports-1'] },
  // Spec 038 design 9.
  ...['kernel-np', 'plugin-t1', 'plugin-t2', 'plugin-t1-sup', 'plugin-t2-sup', 'runtime-dsh-np-sup', 'kernel-p1', 'kernel-p2', 'kernel-prt', 'runtime-dsh-p1-sup', 'runtime-dsh-p2-sup', 'runtime-dsh-prt-sup', 'kernel-pi', 'kernel-pn1', 'runtime-dsh-pn1-sup', 'data-run-t1', 'dsnet-t1', 'data-run-t1-sup', 'data-run-t2', 'dsnet-d2', 'data-run-t2-sup'].map((n) => ({ name: `guling_${n}`, internal: true, members: [] as string[] })),
  { name: 'guling_edge', internal: false, members: ['guling-edge-1'] },
  { name: 'guling_egress', internal: false, members: ['guling-model-gateway-1'] },
  { name: 'guling_devports', internal: false, members: ['guling-dev-ports-1'] },
];

describe('NFR-PRIV-002 网络拓扑（规格 015 AC5）', () => {
  it('accepts the intended topology', () => {
    expect(serviceOf('guling-model-gateway-1')).toBe('model-gateway');
    expect(topologyProblems(good)).toEqual([]);
  });

  it('flags a non-internal app network, an unknown outbound network, an extra member and a missing network', () => {
    const bad = good.map((n) => (n.name === 'guling_app' ? { ...n, internal: false } : n));
    expect(topologyProblems(bad)).toEqual(expect.arrayContaining(['guling_app 不是 internal', 'guling_app 不是 internal 且不在白名单']));
    expect(topologyProblems([...good, { name: 'guling_default', internal: false, members: ['guling-server-1'] }])).toEqual(['guling_default 不是 internal 且不在白名单']);
    expect(topologyProblems(good.map((n) => (n.name === 'guling_egress' ? { ...n, members: [...n.members, 'guling-server-1'] } : n)))).toEqual(['guling_egress 成员为 model-gateway,server']);
    expect(topologyProblems(good.filter((n) => n.name !== 'guling_kernel'))).toEqual(['guling_kernel 不存在']);
  });
});

const probe = (service: string, out: boolean) => ({ service, dns: out, tcp: false });

describe('NFR-PRIV-002 每个容器只接入其允许的网络（审查 3.6 M4）', () => {
  it('accepts the intended attachments and flags any other network, mode or unknown service', () => {
    expect(containerNetworkProblems([{ service: 'migrate', networkMode: 'guling_app', networks: ['guling_app'] }, { service: 'data-plane', networkMode: 'guling_app', networks: ['guling_app', 'guling_kernel', 'guling_connectors'] }])).toEqual([]);
    expect(containerNetworkProblems([{ service: 'server', networkMode: 'guling_app', networks: ['guling_app', 'bridge'] }])).toEqual(['server 接入了 bridge']);
    expect(containerNetworkProblems([{ service: 'postgres', networkMode: 'host', networks: [] }])).toEqual(['postgres network_mode=host']);
    expect(containerNetworkProblems([{ service: 'migrate', networkMode: 'guling_app', networks: ['guling_app', 'guling_devports'] }])).toEqual(['migrate 接入了 guling_devports']);
    expect(containerNetworkProblems([{ service: 'mystery', networkMode: 'guling_app', networks: ['guling_app'] }])).toEqual(['mystery 不在服务清单']);
  });
});

describe('NFR-PRIV-002 外网探测判定（规格 015 AC5）', () => {

  it('passes when only the gateway (and the residual forwarders) get out', () => {
    const v = judgeProbes([probe('model-gateway', true), probe('edge', true), probe('dev-ports', true), probe('server', false), probe('postgres', false)]);
    expect(v.ok).toBe(true);
    expect('skipped' in v && v.skipped).toBeFalsy();
  });

  it('fails when any other container gets out, by DNS or TCP', () => {
    expect(judgeProbes([probe('model-gateway', true), probe('server', true)]).ok).toBe(false);
    expect(judgeProbes([probe('model-gateway', true), { service: 'postgres', dns: false, tcp: true }]).ok).toBe(false);
  });

  it('skips (neither pass nor fail) when the control cannot get out; fails without a control', () => {
    expect(judgeProbes([probe('model-gateway', false), probe('server', false)])).toMatchObject({ ok: true, skipped: expect.stringContaining('宿主无外网') });
    expect(judgeProbes([probe('server', false)]).ok).toBe(false);
  });

  it('a probe that did not run to the end is a failure, never "blocked" (review 3.6 M3)', () => {
    expect(parseProbe('server', 0, 'dns:fail\ntcp:fail\ntcp:fail\n', 2)).toEqual({ service: 'server', dns: false, tcp: false });
    expect(parseProbe('model-gateway', 0, 'dns:ok\ntcp:fail\ntcp:ok\n', 2)).toEqual({ service: 'model-gateway', dns: true, tcp: true });
    for (const [code, out] of [[125, ''], [0, ''], [0, 'dns:fail\ntcp:fail\n'], [1, 'dns:fail\ntcp:fail\ntcp:fail\n']] as const) expect(parseProbe('server', code, out, 2).error).toBeDefined();
    const v = judgeProbes([{ service: 'model-gateway', dns: true, tcp: true }, parseProbe('server', 125, '', 2)]);
    expect(v).toMatchObject({ ok: false, detail: expect.stringContaining('探测失败') });
    // A failed control probe is a failure too, not "the host has no internet".
    expect(judgeProbes([parseProbe('model-gateway', 125, '', 2)]).ok).toBe(false);
  });

  it('probe targets: configurable, IP:port only', () => {
    expect(parseTargets(undefined).length).toBeGreaterThanOrEqual(2);
    expect(parseTargets('192.0.2.1:443, 198.51.100.2:53')).toEqual([{ host: '192.0.2.1', port: 443 }, { host: '198.51.100.2', port: 53 }]);
    expect(() => parseTargets('example.com:443')).toThrow(/SMOKE_PROBE_TARGETS/);
  });
});

describe('NFR-PRIV-002 dev-ports 不是通用中继（规格 015 AC5）', () => {
  const fixed = 'stream {\n server { listen 5432; proxy_pass 172.30.10.70:5432; }\n server { listen 6379; proxy_pass 172.30.10.71:6379; }\n server { listen 8333; proxy_pass 172.30.50.10:8333; }\n server { listen 172.30.15.80:5433; proxy_pass 172.30.70.10:5432; }\n}';
  it('accepts the fixed targets only', () => {
    expect(devPortsProblems(fixed)).toEqual([]);
    expect(devPortsProblems(`# 无 resolver、无 http 块\n${fixed}`)).toEqual([]);
    expect(devPortsProblems(`${fixed}\n  resolver 127.0.0.11;`)).toContain('配置含 resolver');
    expect(devPortsProblems(fixed.replace('172.30.10.70:5432', '$upstream'))).toContain('非固定目标 $upstream');
    expect(devPortsProblems(`http {\n}\n${fixed}`)).toContain('配置含 http 块');
    expect(devPortsProblems(fixed.replace('listen 5432;', 'listen 5432; resolver 127.0.0.11;'))).toContain('配置含 resolver');
  });
});

describe('NFR-SEC-002 日志凭据扫描（规格 015 AC3）', () => {
  it('finds credential shapes and secret values, names only; honours the scoped exemption', () => {
    const secrets = [{ name: 'PG_APP_PASSWORD', value: 'synthetic-pg-pass-1' }, { name: 'BAO_ROOT_TOKEN', value: 'synthetic-bao-root', exemptIn: ['openbao'] }];
    expect(scanLog('server', 'ok line\nanother', secrets)).toEqual([]);
    expect(scanLog('server', 'credential gls_AAAAAAAAAAAAAAAAAAAA', secrets)).toEqual(['形态 gls_']);
    expect(scanLog('server', 'Bearer eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlc2ln', secrets)).toEqual(['形态 jwt']);
    expect(scanLog('server', 'x-model-key: glm_inst-1.bW9kZWxz.AAAAAAAAAAAAAAAAAAAAAA', secrets)).toEqual(['形态 glm_']);
    expect(scanLog('edge', 'cookie: guling_session=AAAAAAAAAAAAAAAAAAAAAAAA', secrets)).toEqual(['形态 session-cookie']);
    expect(scanLog('server', 'value gws_AAAAAAAAAAAAAAAAAAAAAAAA', secrets)).toEqual(['形态 gws_']);
    expect(scanLog('server', 'x-model-key: glm_abc.bW9kZWxz.AAAAAAAAAAAAAAAAAAAAAA', secrets)).toEqual(['形态 glm_']);
    expect(scanLog('server', 'connecting with synthetic-pg-pass-1', secrets)).toEqual(['密钥 PG_APP_PASSWORD']);
    expect(scanLog('openbao', 'Root Token: synthetic-bao-root', secrets)).toEqual([]);
    expect(scanLog('server', 'token synthetic-bao-root', secrets)).toEqual(['密钥 BAO_ROOT_TOKEN']);
  });

  it('collects the deployment secrets: env values (retired ones too), private keys (not public keys), legacy files, OpenBao values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-secrets-'));
    writeFileSync(join(dir, 'server_signing_key'), '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIsyntheticsyntheticsynthetic\n-----END PRIVATE KEY-----\n');
    writeFileSync(join(dir, 'server_public_key'), '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEApublicpublicpublic\n-----END PUBLIC KEY-----\n');
    const env = { PG_APP_PASSWORD: 'synthetic-pg-pass-1', BAO_ROOT_TOKEN: 'synthetic-bao-root', HANDLE_MASTER_KEY: 'a'.repeat(64) };
    // A missing private key fails rather than shrinking the set (review 3.6 L1).
    expect(() => deploymentSecrets(env, dir)).toThrow(/data_plane_signing_key/);
    writeFileSync(join(dir, 'data_plane_signing_key'), '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIdataplanedataplanedataplane\n-----END PRIVATE KEY-----\n');
    archiverFiles(dir);
    const list = deploymentSecrets(env, dir, [{ name: 'openbao root-token', value: 's.synthetic-root-token' }]);
    expect(list.map((s) => s.name).toSorted()).toEqual(['BAO_ROOT_TOKEN', 'HANDLE_MASTER_KEY', 'PG_APP_PASSWORD', 'audit_signing_key', 'data_plane_signing_key', 'database_url_archiver (legacy)', 'openbao root-token', 'server_signing_key']);
    expect(list.find((s) => s.name === 'database_url_archiver (legacy)')!.value).toBe('synthetic-archiver-pass');
    expect(list.find((s) => s.name === 'server_signing_key')!.value).toBe('MC4CAQAwBQYDK2VwBCIEIsyntheticsyntheticsynthetic');
    // Spec 019: no dev-mode exemption any more.
    expect(list.find((s) => s.name === 'BAO_ROOT_TOKEN')!.exemptIn).toBeUndefined();
  });

  it('REQ-TEN-003 includes the SSO values of spec 016: client secret, state and subject keys, both demo passwords', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-secrets-'));
    for (const f of ['server_signing_key', 'data_plane_signing_key']) writeFileSync(join(dir, f), `-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIE${f}synthetic\n-----END PRIVATE KEY-----\n`);
    archiverFiles(dir);
    const sso = { OIDC_DEMO_CLIENT_SECRET: '1'.repeat(64), OIDC_STATE_KEY: '2'.repeat(64), OIDC_SUBJECT_KEY: '3'.repeat(64), SSO_DEMO_PASSWORD: '4'.repeat(64), SSO_STRANGER_PASSWORD: '5'.repeat(64) };
    const names = deploymentSecrets(sso, dir).map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(Object.keys(sso)));
    expect(scanLog('keycloak', `password ${'4'.repeat(64)}`, deploymentSecrets(sso, dir))).toEqual(['密钥 SSO_DEMO_PASSWORD']);
  });

  it('REQ-TEN-003 lets keycloak join the sso network only, and edge and server join sso besides their own', () => {
    expect(containerNetworkProblems([{ service: 'keycloak', networkMode: 'guling_sso', networks: ['guling_sso'] }, { service: 'edge', networkMode: 'guling_app', networks: ['guling_app', 'guling_edge', 'guling_sso'] }, { service: 'server', networkMode: 'guling_app', networks: ['guling_app', 'guling_kernel', 'guling_sso'] }])).toEqual([]);
    expect(containerNetworkProblems([{ service: 'keycloak', networkMode: 'guling_sso', networks: ['guling_sso', 'guling_app'] }])).toEqual(['keycloak 接入了 guling_app']);
    expect(containerNetworkProblems([{ service: 'data-plane', networkMode: 'guling_app', networks: ['guling_app', 'guling_sso'] }])).toEqual(['data-plane 接入了 guling_sso']);
    expect(topologyProblems(good.map((n) => (n.name === 'guling_sso' ? { ...n, internal: false } : n)))).toEqual(expect.arrayContaining(['guling_sso 不是 internal']));
  });
});

describe('REQ-AUD-003 归档网络（规格 018 AC12）', () => {
  it('archive is internal; seaweedfs only on archive, the archiver on app and archive, dev-ports also on archive', () => {
    expect(topologyProblems(good)).toEqual([]);
    expect(topologyProblems(good.filter((n) => n.name !== 'guling_archive'))).toContain('guling_archive 不存在');
    expect(containerNetworkProblems([{ service: 'seaweedfs', networkMode: 'guling_archive', networks: ['guling_archive'] }, { service: 'archiver', networkMode: 'guling_app', networks: ['guling_app', 'guling_archive'] }, { service: 'dev-ports', networkMode: 'guling_devports', networks: ['guling_devports', 'guling_app', 'guling_archive'] }])).toEqual([]);
    expect(containerNetworkProblems([{ service: 'seaweedfs', networkMode: 'guling_archive', networks: ['guling_archive', 'guling_app'] }])).toEqual(['seaweedfs 接入了 guling_app']);
    expect(containerNetworkProblems([{ service: 'server', networkMode: 'guling_app', networks: ['guling_app', 'guling_archive'] }])).toEqual(['server 接入了 guling_archive']);
  });
});
