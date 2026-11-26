// Spec 039 AC3 / AC15: the personal sandbox OCI spec and runsc flags (generated only by the launcher), kernel probes.
import { describe, expect, it } from 'vitest';
import { delegateCgroups, hostForm, kernelChecks, personalOciSpec, personalRunscGlobalFlags, runscGlobalFlags, workspacePath, type CgroupOps, type PersonalOciInput } from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const S = '22222222-2222-4222-8222-222222222222';
const M = '33333333-3333-4333-8333-333333333333';
const input: PersonalOciInput = {
  id: 'pi-abc123',
  tenantId: T,
  spaceId: S,
  memberId: M,
  purpose: 'clinical',
  instanceDir: '/var/lib/guling/p/pi-abc123',
  rootfs: '/opt/sbxroot',
  dirs: ['dsh-home', 'home', 'agents-home'],
  launchDir: 'launch',
  limits: { memoryMiB: 768, pids: 512, cpus: 2 },
  env: { HOME: '${INSTANCE_ROOT}/home', DSH_HOME: '${INSTANCE_ROOT}/dsh-home' },
  secrets: { GULING_MODEL_KEY: 'glm3_synthetic' },
  exec: { entry: '/opt/dsh/bin/dsh', args: ['acp', '--home', '${INSTANCE_ROOT}/home'] },
};
type Spec = { process: any; root: any; mounts: { destination: string; type: string; source: string; options?: string[] }[]; linux: any };

describe('personal OCI spec (spec 039 design 3.3)', () => {
  it('REQ-SES-010 OCI 规格无网络、只读根、uid 65534、能力为空、挂载清单固定', () => {
    const s = personalOciSpec(input) as unknown as Spec;
    expect(s.root).toEqual({ path: '/opt/sbxroot', readonly: true });
    expect(s.process.user).toEqual({ uid: 65534, gid: 65534, additionalGids: [] });
    expect(Object.values(s.process.capabilities).every((c) => Array.isArray(c) && c.length === 0)).toBe(true);
    expect(s.process.noNewPrivileges).toBe(true);
    expect(s.process.args).toEqual(['/usr/local/bin/node', '/opt/guling/forwarder.ts']);
    expect(s.linux.namespaces.map((n: { type: string }) => n.type)).toEqual(['pid', 'ipc', 'uts', 'mount', 'network']);
    expect(s.linux.cgroupsPath).toBe('/guling-personal/pi-abc123');
    expect(s.linux.resources).toEqual({ memory: { limit: 805306368, swap: 805306368 }, pids: { limit: 512 }, cpu: { quota: 200000, period: 100000 } });
    expect(s).not.toHaveProperty('hooks');
    expect(s.linux).not.toHaveProperty('devices');
    expect(s.mounts.map((m) => [m.destination, m.source, m.options?.includes('ro') ? 'ro' : m.type === 'bind' ? 'rw' : m.type])).toEqual([
      ['/proc', 'proc', 'proc'],
      ['/dev', 'tmpfs', 'tmpfs'],
      ['/sys', 'sysfs', 'ro'],
      ['/tmp', 'tmpfs', 'tmpfs'],
      ['/dev/shm', 'tmpfs', 'tmpfs'],
      ['/inst/dsh-home', `${input.instanceDir}/data/dsh-home`, 'rw'],
      ['/inst/home', `${input.instanceDir}/data/home`, 'rw'],
      ['/inst/agents-home', `${input.instanceDir}/data/agents-home`, 'rw'],
      ['/data/ws', `${input.instanceDir}/instr`, 'ro'],
      [`/data/ws/${T}/${S}/${M}/clinical`, `${input.instanceDir}/data/ws`, 'rw'],
      ['/inst/launch', `${input.instanceDir}/launch`, 'ro'],
      ['/inst/profile', `${input.instanceDir}/profile`, 'ro'],
      ['/run/up', `${input.instanceDir}/up`, 'ro'],
    ]);
    for (const m of s.mounts.filter((x) => x.type === 'bind')) expect(m.options).toEqual(expect.arrayContaining(['nosuid', 'nodev']));
    const env = Object.fromEntries((s.process.env as string[]).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
    expect(Object.keys(env).toSorted()).toEqual(['DSH_HOME', 'GULING_EXEC', 'GULING_MODEL_KEY', 'HOME', 'PATH']);
    expect(env.HOME).toBe('/inst/home');
    expect(JSON.parse(env.GULING_EXEC!)).toEqual({ entry: '/opt/dsh/bin/dsh', args: ['acp', '--home', '/inst/home'] });
  });

  it('REQ-SES-010 启动目录只读且在工作区与 DSH_HOME 之外', () => {
    const s = personalOciSpec(input) as unknown as Spec;
    expect(s.process.cwd).toBe('/inst/launch');
    const launch = s.mounts.find((m) => m.destination === '/inst/launch')!;
    expect(launch.options).toContain('ro');
    for (const rw of [workspacePath(input), '/inst/dsh-home', '/inst/home']) expect(launch.destination.startsWith(`${rw}/`)).toBe(false);
  });

  it('NFR-SEC-008 启动器只接受固定形式的参数（越界即抛出）', () => {
    expect(() => personalOciSpec({ ...input, id: '../x' })).toThrow();
    expect(() => personalOciSpec({ ...input, tenantId: 'not-a-uuid' })).toThrow();
    expect(() => personalOciSpec({ ...input, purpose: 'admin' as never })).toThrow();
    expect(() => personalOciSpec({ ...input, limits: { memoryMiB: 2048, pids: 512, cpus: 2 } })).toThrow();
    expect(() => personalOciSpec({ ...input, instanceDir: '/var/lib/guling/p/../x' })).toThrow();
    // Spec 051 revision: only the launcher's package overlay may be a read-write profile mount
    const nm = '/inst/dsh-home/profiles/acp/node_modules';
    expect(() => personalOciSpec({ ...input, profileMounts: [{ source: `${input.instanceDir}/data/prep/g1/dsh-home/profiles/acp/node_modules`, destination: nm, rw: true }] })).toThrow();
    const s = personalOciSpec({ ...input, profileMounts: [{ source: `${input.instanceDir}/pw/e4`, destination: nm, rw: true }] }) as unknown as Spec;
    expect(s.mounts.find((m) => m.destination === nm)!.options).toEqual(['rbind', 'rw', 'nosuid', 'nodev']);
  });

  it('REQ-SES-010 个人沙箱的 runsc 全局参数固定', () => {
    expect(personalRunscGlobalFlags('/run/rh/runsc')).toEqual([
      '--root=/run/rh/runsc', '--platform=systrap', '--network=none', '--directfs=false', '--overlay2=none', '--host-uds=open', '--host-fifo=none',
      '--file-access=exclusive', '--file-access-mounts=shared', '--net-raw=false', '--nvproxy=false', '--tpuproxy=false', '--debug=false', '--strace=false',
      '--systemd-cgroup=false', '--ignore-cgroups=false',
    ]);
    expect(runscGlobalFlags('/r')).toContain('--host-uds=none');
  });
});

describe('kernel probes and cgroup layout (spec 039 AC15)', () => {
  const mountNoDelegate = '35 30 0:30 / /sys/fs/cgroup rw,nosuid - cgroup2 cgroup rw';
  const mountDelegate = '35 30 0:30 / /sys/fs/cgroup rw,nosuid - cgroup2 cgroup rw,nsdelegate';
  it('NFR-SEC-008 环境变量不能把宿主形态升为 production', () => {
    const dev = kernelChecks({ uidMap: '0 0 4294967295', ptraceScope: undefined, mountInfo: mountNoDelegate });
    expect(dev).toEqual({ userns: false, yama: false, nsdelegate: false });
    for (const env of [undefined, 'production', 'prod', '']) expect(hostForm(dev, env)).toBe('dev');
    const prod = kernelChecks({ uidMap: '0 100000 65536', ptraceScope: '2\n', mountInfo: mountDelegate });
    expect(prod).toEqual({ userns: true, yama: true, nsdelegate: true });
    expect(hostForm(prod, undefined)).toBe('production');
    expect(hostForm(prod, 'dev')).toBe('dev');
    expect(hostForm({ ...prod, yama: false }, 'production')).toBe('dev');
  });

  it('NFR-SEC-008 个人宿主的 cgroup 委派使用 guling-personal 与 launcher 叶子', () => {
    const files = new Map<string, string>([['/c/memory.max', 'max'], ['/c/cgroup.procs', '1\n7\n']]);
    const dirs: string[] = [];
    const ops: CgroupOps = {
      remountReadWrite: () => {},
      mountInfo: () => mountNoDelegate.replace('/sys/fs/cgroup', '/c'),
      readFile: (p) => {
        if (p === '/c/memory.max') return 'max';
        if (p === '/c/cgroup.procs') return files.get(p) ?? '';
        return files.get(p) ?? '';
      },
      writeFile: (p, d) => {
        if (p === '/c/memory.max') throw Object.assign(new Error('x'), { code: 'EPERM' });
        if (p.endsWith('/cgroup.procs')) files.set('/c/cgroup.procs', '');
        files.set(p, d.replace(/\+/g, ''));
      },
      mkdir: (p) => void dirs.push(p),
    };
    expect(delegateCgroups(ops, '/c', 'strict', { parent: 'guling-personal', leaf: 'launcher' })).toEqual({ ok: true });
    expect(dirs).toEqual(['/c/launcher', '/c/guling-personal']);
  });
});
