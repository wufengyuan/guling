// Spec 044 T013 (AC3, AC7, security M6): the data runner, its supervisor and the synthetic data sources in the compose
// file — only the runner and the sources on dsnet-*, the runner only on data-run-* and dsnet-* and listening on its
// control address, no other service on dsnet-*, DATA_ALWAYS_DENY generated item by item from every non-dsnet network, the
// seed allowlist /32 only, the carve-out marker only with GULING_DEPLOYMENT=compose-dev. Text-level parse (no docker).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { testRecorderFile } from '@guling/core';
import { alwaysDenyFromCompose, DATA_ALLOWLIST_SEED, DATA_SOURCE_HOSTS, dataDnsServersFor, DS_DNS_IP, testRecorderFor } from '../src/data-stack.ts';
import { SERVICE_NETWORKS } from '../src/network-checks.ts';

const text = readFileSync(join(import.meta.dirname, '../../../deploy/compose/docker-compose.yml'), 'utf8');
const servicesText = text.slice(text.indexOf('\nservices:\n'));
const serviceNames = [...servicesText.matchAll(/\n {2}([a-z][a-z0-9-]*):\n/g)].map((m) => m[1]!);
function service(name: string): string {
  const start = servicesText.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`no service ${name}`);
  const rest = servicesText.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}
const networksOf = (name: string) => {
  const s = service(name);
  const i = s.indexOf('\n    networks:\n');
  if (i < 0) return [];
  const out: string[] = [];
  for (const l of s.slice(i + 1).split('\n').slice(1)) {
    const m = /^ {6}([a-z0-9-]+):/.exec(l);
    if (m) out.push(m[1]!);
    else if (!/^ {6}#/.test(l)) break;
  }
  return out;
};

describe('规格 044 数据插件运行器与合成数据源的 compose 拓扑', () => {
  it('REQ-DP-010 数据源网络上只有运行器与数据源', () => {
    expect(text).toMatch(/\n {2}dsnet-t1:\n {4}internal: true\n/);
    expect(text).toMatch(/\n {2}data-run-t1:\n {4}internal: true\n/);
    const onDsnet = serviceNames.filter((n) => networksOf(n).some((x) => x.startsWith('dsnet-'))).toSorted();
    expect(onDsnet).toEqual(['data-runner-t1', 'data-runner-t2', 'ds-decoy', 'ds-dns', 'ds-t2-source', 'synth-fhir', 'synth-fhir-d2', 'synth-pg', 'synth-pg-d2']);
    // Prototype P0-2: the second demo tenant's runner and its own sources are alone on dsnet-d2 (never on dsnet-t1).
    expect(serviceNames.filter((n) => networksOf(n).includes('dsnet-d2')).toSorted()).toEqual(['data-runner-t2', 'synth-fhir-d2', 'synth-pg-d2']);
    expect(networksOf('data-runner-t2').toSorted()).toEqual(['data-run-t2', 'dsnet-d2']);
    expect(text).toMatch(/\n {2}dsnet-d2:\n {4}internal: true\n/);
    expect(text).toMatch(/\n {2}data-run-t2:\n {4}internal: true\n/);
    // Security review L1: the second tenant's sources have their own credentials (never t1's).
    expect(service('synth-pg-d2')).toContain('{ source: synth_pg_ro_password_d2, target: synth_pg_ro_password }');
    expect(service('synth-fhir-d2')).toContain('{ source: synth_fhir_token_d2, target: synth_fhir_token }');
    for (const n of ['synth-pg-d2', 'synth-fhir-d2']) expect(service(n)).not.toMatch(/[, \[]synth_(pg_ro_password|fhir_token)[,\]]/);
    // The red-team helpers exist only in the isolation profile; the second tenant's source is alone on dsnet-t2.
    for (const n of ['ds-dns', 'ds-decoy', 'ds-t2-source']) expect(service(n), n).toContain('profiles: [isolation]');
    expect(networksOf('ds-t2-source')).toEqual(['dsnet-t2']);
    expect(text).toMatch(/\n {2}dsnet-t2:\n {4}internal: true\n/);
    expect(serviceNames.filter((n) => networksOf(n).includes('dsnet-t2'))).toEqual(['ds-t2-source']);
    for (const s of ['server', 'data-plane', 'model-gateway', 'runtime-dsh-p1', 'runtime-dsh-p2', 'runtime-dsh-pn1', 'runtime-dsh-pi', 'openbao', 'postgres', 'valkey']) expect(networksOf(s).some((x) => x.startsWith('dsnet-')), s).toBe(false);
    expect(SERVICE_NETWORKS['synth-pg']).toEqual(['dsnet-t1']);
    expect(SERVICE_NETWORKS['synth-fhir']).toEqual(['dsnet-t1']);
  });

  it('REQ-DP-009 运行器的进程数上限容纳 DATA_SANDBOX_MAX 个数据沙箱（E8：每个就绪沙箱约 50 个进程与线程），监督进程按同一上限核对', () => {
    // Found on the full stack (T014): with the plugin runner's pids_limit 256 only four data sandboxes started; the fifth
    // runsc exited 2. 8 sandboxes × ~50 + one install sandbox + the runner fit in 768.
    // Spec 024 AC28 (T021): two tiers per server double the sandboxes — DATA_SANDBOX_MAX 16, 16 × ~50 + install + runner
    // fit in 1024 pids; memory 16 × ~70 MiB + the 1 GiB install sandbox + the runner within 3584m.
    expect(service('data-runner-t1')).toContain('DATA_SANDBOX_MAX: "16"');
    expect(service('data-runner-t1')).toMatch(/\n {4}pids_limit: 1024 /);
    expect(service('data-runner-t1')).toMatch(/\n {4}mem_limit: 3584m\n/);
    expect(service('data-runner-t1-sup')).toContain('SUP_EXPECT_PIDS_MAX: "1024"');
    expect(service('data-runner-t1-sup')).toContain('SUP_EXPECT_MEMORY_MAX: "3758096384"');
  });

  it('NFR-SEC-008 isolation profile 中运行器经可控 DNS 解析，其他 profile 用容器解析器', () => {
    expect(service('data-runner-t1')).toContain('DATA_DNS_SERVERS: ${DATA_DNS_SERVERS:-}');
    expect(dataDnsServersFor('isolation')).toBe(DS_DNS_IP);
    expect(dataDnsServersFor('sso,isolation')).toBe(DS_DNS_IP);
    expect(dataDnsServersFor('')).toBe('');
    expect(dataDnsServersFor('sso')).toBe('');
    expect(service('ds-dns')).toContain(`ipv4_address: ${DS_DNS_IP}`);
  });

  it('NFR-PRIV-001 泄漏测试录制器只在 isolation profile 开启，数据平面与模型网关的录制文件在 tmpfs（规格 023 安全审查 M3）', () => {
    for (const svc of ['data-plane', 'model-gateway']) {
      expect(service(svc)).toContain('GULING_TEST_RECORDER: ${GULING_TEST_RECORDER:-}');
      expect(service(svc)).toContain('GULING_DEPLOYMENT: compose-dev');
      expect(service(svc)).toContain('/run/guling-record:size=16m,noexec,nosuid');
    }
    expect(testRecorderFor('isolation')).toBe('isolation');
    expect(testRecorderFor('sso, isolation')).toBe('isolation');
    expect(testRecorderFor('')).toBe('');
    expect(testRecorderFor('sso')).toBe('');
  });

  it('NFR-PRIV-001 isolation profile 下数据平面与模型网关的实际环境（镜像默认 + compose environment）启用录制器，其他 profile 不启用', () => {
    // The image default (deploy/docker/node-app.Dockerfile) plus the service's `environment:` block, interpolated with the
    // profile's per-call value as tools/stack sets it.
    const dockerfile = readFileSync(join(import.meta.dirname, '../../../deploy/docker/node-app.Dockerfile'), 'utf8');
    const imageEnv = Object.fromEntries([...dockerfile.matchAll(/^ENV (\w+)=(\S+)$/gm)].map((m) => [m[1]!, m[2]!]));
    expect(imageEnv.NODE_ENV).toBe('production');
    const envOf = (svc: string, vars: Record<string, string>): Record<string, string> => {
      const lines = service(svc).split('\n');
      const start = lines.findIndex((l) => l === '    environment:');
      const out: Record<string, string> = { ...imageEnv };
      for (const l of lines.slice(start + 1)) {
        if (!l.startsWith('      ')) break;
        const m = /^ {6}([A-Z0-9_]+): (.*)$/.exec(l);
        if (m === null) continue;
        let v = m[2]!.replace(/\s+#.*$/, '').trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        out[m[1]!] = v.replace(/\$\{(\w+):-([^}]*)\}/g, (_, k: string, d: string) => vars[k] ?? d);
      }
      return out;
    };
    for (const svc of ['data-plane', 'model-gateway']) {
      const isolation = envOf(svc, { GULING_TEST_RECORDER: testRecorderFor('isolation') });
      expect(testRecorderFile(isolation), svc).toBe(`/run/guling-record/${svc}.ndjson`);
      expect(testRecorderFile(envOf(svc, { GULING_TEST_RECORDER: testRecorderFor('sso') })), svc).toBeUndefined();
      // A production deployment never sets GULING_DEV_BUILD: the same setting would refuse to start.
      expect(() => testRecorderFile({ ...isolation, GULING_DEV_BUILD: '' })).toThrow(/only allowed/);
    }
  });

  it('REQ-DP-010 运行器的控制监听只在控制网络地址上，证书身份中的租户被核对', () => {
    expect(networksOf('data-runner-t1').toSorted()).toEqual(['data-run-t1', 'dsnet-t1']);
    expect(SERVICE_NETWORKS['data-runner-t1']).toEqual(['data-run-t1', 'dsnet-t1']);
    const r = service('data-runner-t1');
    expect(r).toContain('RUNNER_CLASS: data');
    expect(r).toContain('DATA_RUNNER_LISTEN: 172.30.140.20:8443');
    expect(r).toContain('GULING_DEPLOYMENT: compose-dev');
    expect(r).not.toMatch(/0\.0\.0\.0/);
    // server and data plane reach it on the control network only, with the tenant pinned in DATA_RUNNERS.
    for (const s of ['server', 'data-plane']) {
      expect(service(s)).toContain('DATA_RUNNERS: data-runner-t1:${DATA_RUNNER_T1_TENANT');
      expect(networksOf(s)).toContain('data-run-t1');
    }
    expect(networksOf('data-runner-t1-sup')).toEqual(['data-run-t1-sup']);
    expect(service('data-runner-t1-sup')).toContain('SUP_MODE: data');
    // The installs root is a size-limited tmpfs (security re-review 2).
    expect(r).toMatch(/\/run\/data:size=\d+m/);
  });

  it('REQ-DP-009 DATA_ALWAYS_DENY 逐个列出除 dsnet-* 以外的全部网段，种子允许清单只有 /32 条目，例外标记只在 compose-dev', () => {
    const denied = alwaysDenyFromCompose(text);
    const subnets = [...text.matchAll(/\n {2}([a-z0-9-]+):\n {4}internal: true\n {4}ipam: \{ config: \[\{ subnet: ([0-9./]+)/g)].map((m) => [m[1]!, m[2]!] as const);
    expect(subnets.length).toBeGreaterThan(20);
    for (const [name, subnet] of subnets) expect(denied.includes(subnet), name).toBe(!name.startsWith('dsnet-'));
    expect(denied).not.toContain('172.30.141.0/24');
    expect(DATA_ALLOWLIST_SEED.every((e) => e.cidr.endsWith('/32'))).toBe(true);
    expect(DATA_ALLOWLIST_SEED.map((e) => e.cidr)).toEqual(['172.30.141.30/32', '172.30.141.31/32']);
    expect(Object.values(DATA_SOURCE_HOSTS).map((h) => h.hostname)).toEqual(['synth-pg.example.internal', 'synth-fhir.example.internal']);
    for (const s of ['server', 'data-runner-t1']) {
      expect(service(s)).toContain('GULING_DEV_DATA_CARVEOUT: "1"');
      expect(service(s)).toContain('GULING_DEPLOYMENT: compose-dev');
    }
  });
});
