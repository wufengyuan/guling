// Spec 024 AC21 / AC33 (review M3): the executor host in the compose file — its own class, the executor-work volume
// mounted by it alone, never the workspaces volume, tenant-pinned with its own supervisor. Text-level parse (no docker);
// the live check (containers' mounts) is `apps/server/test/executor-host.isolation.test.ts` on the stack.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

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

describe('REQ-KER-003 执行者宿主与工作卷（compose 静态检查）', () => {
  it('REQ-KER-003 执行者宿主按租户固定且只有它挂载执行者工作卷（compose 静态检查）', () => {
    const exec = service('runtime-dsh-exec');
    expect(exec).toContain('HOST_CLASS: executor');
    expect(exec).toContain('executor-work:/var/lib/guling/executor-work');
    expect(exec).not.toContain('workspaces:');
    expect(exec).toMatch(/networks: \[kernel\]/);
    expect(exec).toContain('restart: always');
    // No other service mounts executor-work.
    expect(serviceNames.filter((n) => n !== 'runtime-dsh-exec' && /executor-work:/.test(service(n)))).toEqual([]);
    // The space, nonprod and personal hosts never mount it; the volume is declared.
    for (const n of ['runtime-dsh', 'runtime-dsh-np', 'runtime-dsh-p1', 'runtime-dsh-p2']) expect(service(n)).not.toContain('executor-work');
    expect(text).toMatch(/\n {2}executor-work: \{\}/);
    // Tenant pin: its own supervisor on its own network, and the server is told both.
    expect(service('runtime-dsh-exec-sup')).toContain('LISTEN_HOST: 172.30.129.10');
    const server = service('server');
    expect(server).toContain('RUNTIME_HOSTS_EXECUTOR: ${DSH_VERSION}=http://runtime-dsh-exec:7070');
    expect(server).toContain('RUNTIME_HOST_SUPERVISOR_EXECUTOR: http://172.30.129.10:9444');
    // Connectors declare whether they are in the domain (deployment fact).
    expect(service('data-plane')).toContain('"name":"synth","url":"http://172.30.30.40:9101/mcp","domain":"in-domain"');
  });
});
