// Spec 039 AC2 / AC3 / AC15: the personal host launcher. Privileged operations are faked (they need root and a Linux
// container); paths, links, the typed protocol, the OCI generation, budgets and instruction rules run for real.
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import { hostForm } from '@guling/gvisor';
import { LauncherError, parseLauncherRequest } from '../src/launcher-protocol.ts';
import { checkExec } from '../src/launcher/launcher.ts';
import { ENTRY, launcherRig, M, M2, params, S, T, T2, type Rig } from './launcher-fixture.ts';

const rigs: Rig[] = [];
const rig = (o: Parameters<typeof launcherRig>[0] = {}) => {
  const r = launcherRig(o);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.launcher.shutdownAll();
    rmSync(r.dir, { recursive: true, force: true });
  }
});
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof LauncherError ? e.code : String(e)));
const sockets = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const st = lstatSync(p);
      if (st.isSocket()) out.push(p);
      else if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
};

describe('NFR-SEC-008 个人宿主启动器（规格 039 AC2、AC3）', () => {
  it('NFR-SEC-008 启动器只接受固定形式的类型化请求，自行生成 OCI 规格', async () => {
    const p = params();
    expect(parseLauncherRequest({ rid: 1, op: 'create', params: p })).toEqual({ rid: 1, op: 'create', params: p });
    const refused = [
      { rid: 1, op: 'create', params: { ...p, oci: {} } },
      { rid: 1, op: 'create', params: { ...p, id: '../x' } },
      { rid: 1, op: 'create', params: { ...p, purpose: 'admin' } },
      { rid: 1, op: 'create', params: { ...p, limits: { ...p.limits, memoryMiB: 4096 } } },
      { rid: 1, op: 'create', params: { ...p, exec: { ...p.exec, cwd: '/' } } },
      { rid: 1, op: 'create', params: p, extra: 1 },
      { rid: 1, op: 'exec', cmd: 'sh' },
      { rid: 1, op: 'start', id: 'pi-abc123', bundle: '/tmp' },
      { rid: 1, op: 'stop', id: 'pi-abc123' },
      { rid: 0, op: 'health' },
    ];
    for (const r of refused) expect(() => parseLauncherRequest(r), JSON.stringify(r).slice(0, 60)).toThrow(LauncherError);
    const policy = { allowedCommands: ['node'], allowedEntries: [ENTRY], allowedFlags: ['--profile', '--patch'], allowedEnv: ['HOME', 'KERNEL_HOME', 'KERNEL_QUIET'], allowedInstanceSecrets: ['GULING_MODEL_KEY'] };
    for (const bad of [
      { ...p, exec: { ...p.exec, entry: '/bin/sh' } },
      { ...p, exec: { ...p.exec, args: ['/tmp/evil.js'] } },
      { ...p, exec: { ...p.exec, args: [ENTRY, '--require', 'x'] } },
      { ...p, exec: { ...p.exec, args: [ENTRY, '--patch', '${INSTANCE_ROOT}/../../etc/passwd'] } },
      { ...p, exec: { ...p.exec, env: { NODE_OPTIONS: '--require x' } } },
      { ...p, exec: { ...p.exec, env: { HOME: '${INSTANCE_ROOT}/../x' } } },
      { ...p, instanceSecrets: { RUNTIME_HOST_SECRET: 'x' } },
      { ...p, instanceSecrets: { HOME: 'x' } },
    ]) expect(() => checkExec(bad, { ...policy, allowedInstanceSecrets: [...policy.allowedInstanceSecrets, 'HOME'] })).toThrow(LauncherError);
    const r = rig();
    r.launcher.pin(T);
    await r.launcher.create(p);
    const spec = JSON.parse(readFileSync(join(r.bundles, p.id, 'config.json'), 'utf8')) as { process: { args: string[]; env: string[]; user: { uid: number } }; root: { readonly: boolean }; mounts: { destination: string; source: string }[] };
    expect((statSync(join(r.bundles, p.id, 'config.json')).mode & 0o777).toString(8)).toBe('400');
    expect(spec.process.args).toEqual(['/usr/local/bin/node', '/opt/guling/forwarder.ts']);
    expect(spec.process.user.uid).toBe(65534);
    expect(spec.root.readonly).toBe(true);
    expect(spec.process.env).toContain(`GULING_EXEC=${JSON.stringify({ entry: 'node', args: [ENTRY, '--profile', 'synthetic', '--patch', '/inst/profile/patch-1.yml'] })}`);
    expect(spec.process.env).toContain('HOME=/inst/home');
    const instDir = join(r.root, p.id);
    for (const m of spec.mounts.filter((x) => x.source.startsWith('/') && !['proc', 'tmpfs', 'sysfs'].includes(x.source))) expect(m.source.startsWith(`${instDir}/`), m.source).toBe(true);
    expect(readFileSync(join(instDir, 'profile', 'patch-1.yml'), 'utf8')).toBe('synthetic: true\n');
    expect(existsSync(join(instDir, 'instr', T, S, M, 'clinical'))).toBe(true);
    expect(r.calls.fsops).toEqual([{ op: 'mkdirs', path: join(instDir, 'data'), uid: 65534 }]);
  });

  it('NFR-SEC-008 挂载目标解析不跟随符号链接', async () => {
    const r = rig();
    r.launcher.pin(T);
    const outside = join(r.dir, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(r.root, 'pi-linked1'));
    expect(await code(r.launcher.create(params({ id: 'pi-linked1' })))).toBe('launch-invalid');
    mkdirSync(join(r.root, 'pi-linked2'), { mode: 0o711 });
    symlinkSync(outside, join(r.root, 'pi-linked2', 'data'));
    expect(await code(r.launcher.create(params({ id: 'pi-linked2' })))).toBe('launch-invalid');
    expect(readdirSync(outside)).toEqual([]);
    expect(r.calls.mounts).toEqual([]);
  });

  it('NFR-SEC-008 宿主进程退出时启动器停止全部沙箱、卸载并以非零码退出', async () => {
    const r = rig();
    r.launcher.pin(T);
    for (const id of ['pi-one111', 'pi-two222']) {
      await r.launcher.create(params({ id, memberId: id === 'pi-one111' ? M : M2 }));
      await r.launcher.start(id, 1);
    }
    const exits = [...r.procs.values()].map((p) => new Promise((res) => p.once('exit', res)));
    await r.launcher.shutdownAll();
    await Promise.all(exits);
    expect(r.calls.runsc.filter((c) => c.startsWith('kill')).toSorted()).toEqual(['kill pi-one111', 'kill pi-two222']);
    expect(r.calls.runsc.filter((c) => c.startsWith('delete')).length).toBe(2);
    expect(r.calls.umounts.toSorted()).toEqual([join(r.root, 'pi-one111', 'data'), join(r.root, 'pi-two222', 'data')]);
    expect(r.calls.cgroupsRemoved.toSorted()).toEqual(['pi-one111', 'pi-two222']);
    expect(r.launcher.health().instances).toBe(0);
    const main = readFileSync(join(import.meta.dirname, '../src/launcher/main.ts'), 'utf8');
    expect(main).toMatch(/host\.on\('exit'[^\n]*exitAll/);
    expect(main).toMatch(/await launcher\.shutdownAll\(\);\s*process\.exit\(70\);/);
  });

  it('NFR-SEC-008 启动器不在宿主可写目录内创建、chown、chmod 或递归删除', async () => {
    const r = rig();
    r.launcher.pin(T);
    const outside = join(r.dir, 'outside');
    mkdirSync(join(outside, 'deep'), { recursive: true });
    writeFileSync(join(outside, 'deep', 'keep.txt'), 'outside');
    // up/ planted as a link before create: replaced, the link target untouched.
    mkdirSync(join(r.root, 'pi-up00001'), { mode: 0o711 });
    symlinkSync(outside, join(r.root, 'pi-up00001', 'up'));
    await r.launcher.create(params({ id: 'pi-up00001' }));
    const up = join(r.root, 'pi-up00001', 'up');
    expect(lstatSync(up).isDirectory()).toBe(true);
    expect(r.calls.chown).toEqual([{ path: up, uid: 10010, mode: 0o711 }]);
    expect(readdirSync(outside)).toEqual(['deep']);
    // The host process (untrusted) fills up/ with links and content; deletion goes through fsops as the host uid.
    symlinkSync(outside, join(up, 'link-dir'));
    symlinkSync(join(outside, 'deep', 'keep.txt'), join(up, 'link-file'));
    mkdirSync(join(up, 'nested'));
    writeFileSync(join(up, 'nested', 'x'), 'x');
    // A retained restart does not touch up/ at all.
    await r.launcher.stop('pi-up00001', true);
    await r.launcher.create(params({ id: 'pi-up00001' }));
    expect(r.calls.chown).toHaveLength(1);
    expect(readdirSync(up).toSorted()).toEqual(['link-dir', 'link-file', 'nested']);
    await r.launcher.stop('pi-up00001', false);
    expect(r.calls.fsops.filter((f) => f.path === up)).toEqual([{ op: 'empty', path: up, uid: 10010 }]);
    expect(existsSync(join(r.root, 'pi-up00001'))).toBe(false);
    expect(readFileSync(join(outside, 'deep', 'keep.txt'), 'utf8')).toBe('outside');
    expect(r.calls.chown.every((c) => c.path === up)).toBe(true);
  });

  it('NFR-SEC-008 stdio 以描述符交给宿主进程，文件系统上没有 stdio 路径', async () => {
    const r = rig();
    r.launcher.pin(T);
    await r.launcher.create(params());
    await r.launcher.start('pi-abc123', 7);
    const stdio = r.events.filter((e) => e.event.ev === 'stdio');
    expect(stdio.map((e) => e.event)).toEqual([{ ev: 'stdio', rid: 7, id: 'pi-abc123', which: 'stdin' }, { ev: 'stdio', rid: 7, id: 'pi-abc123', which: 'stdout' }]);
    const stdin = stdio[0]!.handle as Socket;
    const stdout = stdio[1]!.handle as Socket;
    const echoed = new Promise<string>((res) => stdout.once('data', (d: Buffer) => res(d.toString())));
    stdin.write('{"jsonrpc":"2.0"}\n');
    expect(await echoed).toBe('{"jsonrpc":"2.0"}\n');
    expect([...sockets(r.root), ...sockets(r.bundles)]).toEqual([]);
    await r.launcher.stop('pi-abc123', false);
    expect(r.events.some((e) => e.event.ev === 'exited' && e.event.id === 'pi-abc123')).toBe(true);
  });

  it('REQ-SES-010 以新参数重启重新执行 create 的全部核对', async () => {
    const r = rig();
    r.launcher.pin(T);
    await r.launcher.create(params());
    await r.launcher.start('pi-abc123', 1);
    const restart = (p: ReturnType<typeof params>) => r.launcher.handle({ rid: 2, op: 'restart', id: 'pi-abc123', params: p }).then((x) => (x.ok ? 'ok' : x.code));
    expect(await restart(params({ exec: { ...params().exec, args: [ENTRY, '--inspect'] } }))).toBe('launch-invalid');
    expect(await restart(params({ memberId: M2 }))).toBe('launch-invalid');
    expect(await restart(params({ tenantId: T2 }))).toBe('launch-invalid');
    expect(await restart(params({ files: [{ path: `${T}/${S}/${M2}/AGENTS.md`, content: 'x' }] }))).toBe('instruction-path-invalid');
    expect(await restart(params({ files: [{ path: `${T}/${S}/${M}/AGENTS.md`, content: '新说明（合成）' }] }))).toBe('ok');
    expect(readFileSync(join(r.root, 'pi-abc123', 'instr', T, S, M, 'AGENTS.md'), 'utf8')).toBe('新说明（合成）');
    // Data is kept across the restart: no second mount.
    expect(r.calls.mounts).toHaveLength(1);
  });

  it('REQ-TEN-001 一次启动只接受一次固定且只在宿主为空时接受', async () => {
    const r = rig();
    expect(await code(r.launcher.create(params()))).toBe('host-pinned-elsewhere');
    r.launcher.pin(T);
    expect(() => r.launcher.pin(T)).toThrow(expect.objectContaining({ code: 'already-pinned' }));
    expect(() => r.launcher.pin(T2)).toThrow(expect.objectContaining({ code: 'already-pinned' }));
    expect(await code(r.launcher.create(params({ tenantId: T2, files: [] })))).toBe('host-pinned-elsewhere');
    const dirty = rig();
    mkdirSync(join(dirty.root, 'pi-leftover'));
    expect(() => dirty.launcher.pin(T)).toThrow(expect.objectContaining({ code: 'host-not-empty' }));
  });

  it('REQ-SES-010 宿主数据预算超出即拒绝挂载', async () => {
    const r = rig({ budgetMiB: 1024 });
    r.launcher.pin(T);
    await r.launcher.create(params({ id: 'pi-b000001', memberId: M }));
    await r.launcher.create(params({ id: 'pi-b000002', memberId: M2 }));
    expect(r.launcher.health().dataBudget).toEqual({ usedMiB: 1024, totalMiB: 1024 });
    await r.launcher.stop('pi-b000002', true); // retained data still counts
    expect(await code(r.launcher.create(params({ id: 'pi-b000003', purpose: 'research' })))).toBe('data-budget-exceeded');
    await r.launcher.stop('pi-b000002', false);
    expect(await code(r.launcher.create(params({ id: 'pi-b000003', purpose: 'research' })))).toBe('ok');
  });

  it('REQ-SES-010 磁盘用量来自 statfs', async () => {
    const r = rig();
    r.launcher.pin(T);
    await r.launcher.create(params());
    await r.launcher.start('pi-abc123', 1);
    expect(r.launcher.stats()).toEqual([{ id: 'pi-abc123', running: true, dataRetained: false, memoryCurrentBytes: 1234, dataUsedBytes: 12_288 }]);
    expect(r.calls.statfs).toEqual([join(r.root, 'pi-abc123', 'data')]);
  });

  it('REQ-SES-010 说明文件只能写本实例空间与成员的路径', async () => {
    const r = rig();
    r.launcher.pin(T);
    await r.launcher.create(params());
    const write = (path: string, content = 'x') => r.launcher.handle({ rid: 1, op: 'instructions', id: 'pi-abc123', files: [{ path, content }] }).then((x) => (x.ok ? 'ok' : x.code));
    for (const bad of [`${T2}/AGENTS.md`, `${T}/${M}/AGENTS.md`, `${T}/${S}/${M2}/AGENTS.md`, `${T}/${S}/${M}/../AGENTS.md`, `${T}/${S}/${M}/notes.md`, `${T}/${S}/${M}~pXYZ/AGENTS.md`, `${T}/${S}/${M2}~p0123456789abcdef0123456789abcdef/AGENTS.md`, `/${T}/AGENTS.md`, `${T}/${S}/${M}/clinical/AGENTS.md`]) expect(await write(bad), bad).toBe('instruction-path-invalid');
    expect(await write(`${T}/${S}/${M}~p0123456789abcdef0123456789abcdef/AGENTS.md`, 'preset（合成）')).toBe('ok');
    const f = join(r.root, 'pi-abc123', 'instr', T, S, `${M}~p0123456789abcdef0123456789abcdef`, 'AGENTS.md');
    expect(readFileSync(f, 'utf8')).toBe('preset（合成）');
    expect((statSync(f).mode & 0o777).toString(8)).toBe('444');
    expect(await write(`${T}/AGENTS.md`, '')).toBe('ok');
    expect(existsSync(join(r.root, 'pi-abc123', 'instr', T, 'AGENTS.md'))).toBe(false);
    expect(await write(`${T}/${S}/AGENTS.md`, 'x'.repeat(70_000))).toBe('instruction-path-invalid');
  });

  it('NFR-SEC-008 环境变量不能把宿主形态升为 production', async () => {
    const none = { userns: false, yama: false, nsdelegate: false };
    const all = { userns: true, yama: true, nsdelegate: true };
    expect(hostForm(none, 'production')).toBe('dev');
    expect(hostForm(none, undefined)).toBe('dev');
    expect(hostForm(all, 'dev')).toBe('dev');
    expect(hostForm(all, undefined)).toBe('production');
    expect(hostForm({ ...all, yama: false }, 'production')).toBe('dev');
    const r = rig();
    r.launcher.pin(T);
    expect(await r.launcher.create(params({ quotaMiB: 4096 }))).toEqual({ quotaMiB: 512, dataRetained: false });
    expect(r.launcher.health().form).toBe('dev');
  });
  it('REQ-SES-010 启动器只建允许清单中的目录，重启只保留状态目录（内核审查 2、3）', async () => {
    const p = params();
    for (const bad of [{ ...p, dirs: ['home', 'etc'] }, { ...p, dirs: ['home'], stateDirs: ['dsh-home'] }, { ...p, launchDir: 'tmp' }, { ...p, dirs: ['home', 'home'] }]) {
      expect(() => parseLauncherRequest({ rid: 1, op: 'create', params: bad }), JSON.stringify(bad.dirs)).toThrow(LauncherError);
    }
    // Every profile file is referenced by exactly one argument.
    const policy = { allowedCommands: ['node'], allowedEntries: [ENTRY], allowedFlags: ['--profile', '--patch'], allowedEnv: ['HOME', 'KERNEL_HOME', 'KERNEL_QUIET'], allowedInstanceSecrets: ['GULING_MODEL_KEY'] };
    expect(() => checkExec({ ...p, exec: { ...p.exec, args: [ENTRY, '--profile', 'synthetic'] } }, policy)).toThrow(LauncherError);
    expect(() => checkExec({ ...p, exec: { ...p.exec, args: [...p.exec.args, '--patch', '${INSTANCE_ROOT}/profile/patch-1.yml'] } }, policy)).toThrow(LauncherError);
    const r = rig();
    r.launcher.pin(T);
    await r.launcher.create(p);
    await r.launcher.start('pi-abc123', 1);
    const res = await r.launcher.handle({ rid: 2, op: 'restart', id: 'pi-abc123' });
    expect(res.ok).toBe(true);
    const empties = r.calls.fsops.filter((f) => f.op === 'empty').map((f) => f.path.split('/').at(-1));
    expect(empties.toSorted()).toEqual(['agents-home', 'home']);
  });

  it('NFR-SEC-008 沙箱 cgroup 上限与请求不符即停止沙箱并排空（安全审查 M3）', async () => {
    const r = rig();
    r.launcher.pin(T);
    await r.launcher.create(params());
    r.cgroupValues.set('pi-abc123', { 'memory.max': 'max', 'memory.swap.max': '0', 'pids.max': '512', 'cpu.max': '200000 100000' });
    await expect(r.launcher.start('pi-abc123', 1)).rejects.toMatchObject({ code: 'sandbox-unavailable' });
    expect(await r.launcher.cgroupChecks.get('pi-abc123')).toBe(false);
    // NL2: the host process never received the sandbox's stdio.
    expect(r.events.filter((e) => e.event.ev === 'stdio')).toEqual([]);
    expect(r.calls.runsc).toContain('kill pi-abc123');
    expect(r.launcher.health().draining).toBe(true);
    const ok = rig();
    ok.launcher.pin(T);
    await ok.launcher.create(params());
    await ok.launcher.start('pi-abc123', 1);
    expect(await ok.launcher.cgroupChecks.get('pi-abc123')).toBe(true);
    expect(ok.launcher.health().draining).toBe(false);
  });
});
