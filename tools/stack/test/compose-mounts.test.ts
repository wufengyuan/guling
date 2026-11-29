// Spec 040 AC9 / AC4: what the compose file mounts and where the package source listens (text-level, no docker).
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

describe('NFR-SEC-008 实例数据只在个人宿主（规格 040 AC9）', () => {
  it('NFR-SEC-008 server 与数据平面不挂载实例数据', () => {
    for (const name of ['server', 'data-plane', 'package-source', 'model-gateway']) {
      const s = service(name);
      expect(s, name).not.toMatch(/\/var\/lib\/guling\/p\b/);
      expect(s, name).not.toMatch(/personal-data|instance-data/);
      // Named volumes: only the shared-instance workspace volume (spec 003), never personal instance data.
      expect((s.match(/^ {6}- [a-z0-9-]+:\/[^\n]*$/gm) ?? []).filter((v) => !v.includes('workspaces:/data/ws')), name).toEqual([]);
    }
  });

  it('原型期工作区持久化：p1、p2、pn1 各自挂载自己的持久工作区卷，其他服务不挂载（2026-11-29）', () => {
    for (const host of ['p1', 'p2', 'pn1']) {
      const s = service(`runtime-dsh-${host}`);
      expect(s, host).toMatch(/WORKSPACE_KEEP_DIR: \/var\/lib\/guling\/keep/);
      expect(s.match(/^ {6}- ws-keep-[a-z0-9]+:[^\n]*$/gm), host).toEqual([`      - ws-keep-${host}:/var/lib/guling/keep`]);
    }
    const all = (servicesText.match(/^ {6}- ws-keep-[a-z0-9]+:/gm) ?? []).length;
    expect(all).toBe(3);
    // never the intake host
    expect(service('runtime-dsh-pi')).not.toMatch(/ws-keep|WORKSPACE_KEEP_DIR/);
  });

  it('REQ-EGR-005 包源只在个人网络地址上监听 8095，app 网络上不监听', () => {
    const s = service('package-source');
    const hosts = /PACKAGE_SOURCE_HOSTS: \$\{PACKAGE_SOURCE_HOSTS:-([^}]+)\}/.exec(s)![1]!.split(',');
    expect(hosts).toEqual(['172.30.22.50', '172.30.23.50']);
    const app = /app: \{ ipv4_address: ([0-9.]+) \}/.exec(s)![1]!;
    expect(hosts).not.toContain(app);
    expect(s).not.toMatch(/ports:/);
    expect(s).toMatch(/read_only: true/);
    expect(s).toMatch(/cap_drop: \[ALL\]/);
    // the red-team host's network is reachable for the isolation profile (its address comes from tools/stack)
    expect(s).toMatch(/kernel-prt: \{ ipv4_address: 172\.30\.24\.50 \}/);
  });

  it('REQ-KER-011 夹具插件集只在开发 compose 中显式开启', () => {
    for (const name of ['server', 'data-plane', 'package-source']) expect(service(name), name).toMatch(/PLUGIN_FIXTURES_ENABLED: "1"/);
    expect(service('package-source')).toMatch(/NODE_ENV: development/);
    expect(service('package-source')).toMatch(/\.generated\/plugin-fixtures\/\$\{PLUGIN_FIXTURES_PROFILE:-default\}:\/fixtures:ro/);
  });
});
