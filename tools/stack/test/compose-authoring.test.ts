// Spec 043 T011 (AC2, AC17): the non-production personal host and the three authoring listeners in the compose file and
// the generated host lists. Text-level parse (no docker).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SERVICE_NETWORKS } from '../src/network-checks.ts';
import { AUTHORING_HOST, personalComposeEnv, personalHostsFor } from '../src/personal-tls.ts';

const text = readFileSync(join(import.meta.dirname, '../../../deploy/compose/docker-compose.yml'), 'utf8');
const servicesText = text.slice(text.indexOf('\nservices:\n'));
function service(name: string): string {
  const start = servicesText.indexOf(`\n  ${name}:\n`);
  if (start < 0) throw new Error(`no service ${name}`);
  const rest = servicesText.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}
const networksOf = (name: string) => {
  const s = service(name);
  const block = s.slice(s.indexOf('\n    networks:\n') + 1).split('\n').slice(1);
  const out: string[] = [];
  for (const l of block) {
    const m = /^ {6}([a-z0-9-]+):/.exec(l);
    if (m) out.push(m[1]!);
    else if (!/^ {6}#/.test(l)) break;
  }
  return out;
};

describe('REQ-EGR-005 非生产个人宿主与创作监听的网络归属（规格 043 AC2）', () => {
  it('runtime-dsh-pn1 只在 kernel-pn1 上（不在 app 与 kernel-p*），以 personal-nonprod 运行，上游为 kernel-pn1 上的三个监听', () => {
    expect(networksOf('runtime-dsh-pn1')).toEqual(['kernel-pn1']);
    expect(SERVICE_NETWORKS['runtime-dsh-pn1']).toEqual(['kernel-pn1']);
    const s = service('runtime-dsh-pn1');
    expect(s).toContain('HOST_CLASS: personal-nonprod');
    for (const [svc, port] of [['model-gateway', 8093], ['data-plane', 8094], ['package-source', 8095]] as const) expect(s).toContain(`https://${svc}.kernel-pn1:${port}`);
    expect(s).toContain('mem_limit: 3g');
    expect(s).toContain('MAX_INSTANCES: "3"');
    expect(networksOf('runtime-dsh-pn1-sup')).toEqual(['runtime-dsh-pn1-sup']);
    expect(text).toMatch(/\n {2}kernel-pn1:\n {4}internal: true\n/);
  });

  it('三个服务在 kernel-pn1 上各有一个创作监听地址，server 在 kernel-pn1 上只出站（不监听）', () => {
    expect(networksOf('model-gateway')).toContain('kernel-pn1');
    expect(networksOf('data-plane')).toContain('kernel-pn1');
    expect(networksOf('package-source')).toContain('kernel-pn1');
    expect(service('model-gateway')).toContain('MODEL_GATEWAY_HOSTS_PN: ${MODEL_GATEWAY_HOSTS_PN:-172.30.26.40}');
    expect(service('data-plane')).toContain('MCP_HOSTS_PN: ${MCP_HOSTS_PN:-172.30.26.30}');
    expect(service('package-source')).toContain('PACKAGE_SOURCE_AUTHOR_HOSTS: ${PACKAGE_SOURCE_AUTHOR_HOSTS:-172.30.26.50}');
    const server = service('server');
    expect(networksOf('server')).toContain('kernel-pn1');
    // the server binds only its app address
    expect(server).toContain('HOST: 172.30.10.20');
    expect(server).toContain('INTERNAL_HOST: 172.30.10.20');
    expect(server).not.toMatch(/HOST: 172\.30\.26\./);
    expect(server).toContain('RUNTIME_HOSTS_AUTHORING');
    // the personal listeners never bind a kernel-pn1 address
    for (const svc of ['model-gateway', 'data-plane', 'package-source']) expect(service(svc)).not.toMatch(/_HOSTS_P: \$\{[A-Z_]+:-[^}]*172\.30\.26\./);
  });

  it('生成的宿主清单与变量：pn1 只在创作变量中，个人监听地址不含 kernel-pn1', () => {
    const hosts = personalHostsFor('');
    expect(hosts.map((h) => h.id)).toContain(AUTHORING_HOST.id);
    const env = personalComposeEnv(hosts, '0.2.2-rc.1');
    expect(env.RUNTIME_HOSTS_AUTHORING).toBe('runtime-dsh-pn1=0.2.2-rc.1@http://172.30.26.20:7070');
    expect(env.RUNTIME_HOST_SUPERVISOR_AUTHORING).toBe('runtime-dsh-pn1=http://172.30.128.10:9444');
    expect(env.RUNTIME_HOSTS_PERSONAL).not.toContain('pn1');
    for (const k of ['MODEL_GATEWAY_HOSTS_P', 'MCP_HOSTS_P', 'PACKAGE_SOURCE_HOSTS'] as const) expect(env[k]).not.toContain('172.30.26.');
    expect([env.MODEL_GATEWAY_HOSTS_PN, env.MCP_HOSTS_PN, env.PACKAGE_SOURCE_AUTHOR_HOSTS]).toEqual(['172.30.26.40', '172.30.26.30', '172.30.26.50']);
    expect(env.PERSONAL_HOSTS!.split(',')).toContain('runtime-dsh-pn1');
  });
});
