import { describe, expect, it } from 'vitest';
import { EXPECTED_SANDBOX_CGROUP, SANDBOX_NODE_ARGS, SANDBOX_ROOTFS, ociSpec } from '../src/oci.ts';
import { CHOOM_PATH, RUNSC_PATH, deleteArgs, killArgs, listArgs, runCommand, runscGlobalFlags } from '../src/runsc-args.ts';

const ID = 'c0123456789abcdef';
type Mount = { destination: string; type: string; source: string; options?: string[] };
const spec = () => ociSpec(ID, { pluginSource: '/run/plugin/src' }) as {
  process: { user: { uid: number; gid: number; additionalGids: number[] }; args: string[]; env: string[]; capabilities: Record<string, string[]>; noNewPrivileges: boolean } & Record<string, unknown>;
  root: { path: string; readonly: boolean };
  mounts: Mount[];
  linux: { namespaces: { type: string }[]; cgroupsPath: string; resources: { memory: { limit: number; swap: number }; pids: { limit: number }; cpu: { quota: number; period: number } } };
};

describe('OCI spec (spec 038 design 3)', () => {
  it('NFR-SEC-001 OCI 规格无网络、专用只读沙箱根、uid 65534、能力为空、每沙箱 cgroup', () => {
    const s = spec();
    // A fresh network namespace (runsc --network=none: loopback only), and the other namespaces fresh too.
    expect(s.linux.namespaces.map((n) => n.type).toSorted()).toEqual(['ipc', 'mount', 'network', 'pid', 'uts']);
    expect(s.root).toEqual({ path: SANDBOX_ROOTFS, readonly: true });
    expect(SANDBOX_ROOTFS).toBe('/opt/plugin-sandbox/rootfs');
    expect(s.process.user).toEqual({ uid: 65534, gid: 65534, additionalGids: [] });
    expect(s.process.noNewPrivileges).toBe(true);
    for (const set of ['bounding', 'effective', 'inheritable', 'permitted', 'ambient']) expect(s.process.capabilities[set]).toEqual([]);
    expect(s.linux.cgroupsPath).toBe(`/guling-plugin/${ID}`);
    // Only the plugin source is bound in, read-only; no keys, runner code or volumes.
    const binds = s.mounts.filter((m) => m.type === 'bind');
    expect(binds).toEqual([{ destination: '/plugin', type: 'bind', source: '/run/plugin/src', options: ['rbind', 'ro', 'nosuid', 'nodev'] }]);
    expect(JSON.stringify(s)).not.toMatch(/secrets|control_key|bus_public|\/run\/plugin\/(calls|runsc)/);
    // The environment holds only the crypto suite name and the compile cache path.
    expect(s.process.env).toEqual(['GULING_CRYPTO=intl', 'NODE_COMPILE_CACHE=/opt/app/compile-cache']);
    expect(s.process.args).toEqual([...SANDBOX_NODE_ARGS]);
    expect(SANDBOX_NODE_ARGS).toEqual(['/usr/local/bin/node', '--permission', '--allow-fs-read=/opt/app', '--allow-fs-read=/plugin', '--allow-fs-write=/opt/app/compile-cache', '--disallow-code-generation-from-strings', '--import', '/opt/app/sandbox/hooks.js', '/opt/app/sandbox/child.js']);
    expect(() => ociSpec('../../etc', { pluginSource: '/x' })).toThrow();
  });

  it('NFR-SEC-001 /tmp 与 /dev/shm 显式挂只读 tmpfs', () => {
    const s = spec();
    for (const dst of ['/tmp', '/dev/shm']) {
      const m = s.mounts.find((x) => x.destination === dst);
      expect(m?.type).toBe('tmpfs');
      expect(m?.options).toEqual(expect.arrayContaining(['ro', 'nosuid', 'nodev', 'noexec']));
      expect(m?.options).not.toContain('rw');
    }
  });

  it('REQ-FAC-004 OCI 规格不含 oomScoreAdj', () => {
    expect(JSON.stringify(spec())).not.toContain('oomScoreAdj');
    expect(Object.keys(spec().process)).not.toContain('oomScoreAdj');
  });

  it('REQ-FAC-004 每沙箱资源为 256 MiB、pids 64、CPU 1 核', () => {
    const r = spec().linux.resources;
    expect(r.memory).toEqual({ limit: 268435456, swap: 268435456 });
    expect(r.pids).toEqual({ limit: 64 });
    expect(r.cpu).toEqual({ quota: 100000, period: 100000 });
    expect(EXPECTED_SANDBOX_CGROUP).toEqual({ 'memory.max': '268435456', 'memory.swap.max': '0', 'pids.max': '64', 'cpu.max': '100000 100000' });
  });

  it('NFR-SEC-001 runsc 参数固定', () => {
    const flags = ['--root=/run/plugin/runsc', '--platform=systrap', '--network=none', '--directfs=false', '--overlay2=none', '--host-uds=none', '--host-fifo=none', '--file-access=exclusive', '--net-raw=false', '--nvproxy=false', '--tpuproxy=false', '--debug=false', '--strace=false', '--systemd-cgroup=false', '--ignore-cgroups=false'];
    expect(runscGlobalFlags('/run/plugin/runsc')).toEqual(flags);
    expect(runCommand('/run/plugin/runsc', `/run/plugin/calls/${ID}`, ID)).toEqual({ file: CHOOM_PATH, args: ['-n', '1000', '--', RUNSC_PATH, ...flags, 'run', `--bundle=/run/plugin/calls/${ID}`, ID] });
    expect(killArgs('/run/plugin/runsc', ID)).toEqual([...flags, 'kill', ID, 'KILL']);
    expect(deleteArgs('/run/plugin/runsc', ID)).toEqual([...flags, 'delete', '--force', ID]);
    expect(listArgs('/run/plugin/runsc')).toEqual([...flags, 'list', '-quiet']);
    expect(() => runCommand('/r', '/b', 'x; rm -rf /')).toThrow();
  });
});
