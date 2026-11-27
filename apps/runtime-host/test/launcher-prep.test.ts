// Spec 040 AC5 / AC6 / AC8 / AC15: the launcher's preparation, verification, rebuild, workspace and generation rules.
// Privileged operations and sandboxes are faked; paths, shapes, mounts and lstat checks run for real (synthetic data).
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LauncherError, parseLauncherRequest } from '../src/launcher-protocol.ts';
import { checkPrepRun, checkVerifyExec } from '../src/launcher/launcher.ts';
import { ENTRY, launcherRig, params, SHAPE, T, S, M, type Rig } from './launcher-fixture.ts';

const rigs: Rig[] = [];
const rig = () => {
  const r = launcherRig();
  r.launcher.pin(T);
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
const policy = { allowedCommands: ['node'], allowedEntries: [ENTRY], allowedFlags: [], allowedEnv: ['HOME'], allowedInstanceSecrets: [] };
const add = (pkg: string, extra: string[] = []) => ({ entry: ENTRY, args: ['plugin', '--profile', 'acp', 'add', pkg, '--registry=http://127.0.0.1:18082/', '--ignore-scripts', ...extra] });
const profile = (generation: number, present: string[] = ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml']) => ({ generation, profileDir: 'profiles/acp', entries: SHAPE.entries, present, homePatch: 'cordis.patch.yml' });
const personal = (o = {}) => params({ stateDirs: ['dsh-home', 'home', 'agents-home'], exec: { entry: 'node', args: [ENTRY, '--profile', 'acp', '--patch', '${INSTANCE_ROOT}/profile/patch-1.yml'], env: { HOME: '${INSTANCE_ROOT}/home' } }, ...o });

const verifyReq = (args: string[]) => ({ rid: 1, op: 'verify', id: 'pi-abc123', generation: 1, exec: { entry: ENTRY, args }, profileFiles: [{ name: 'patch-1.yml', content: '[]' }], profile: profile(1) });
const alloc = (o: Record<string, unknown> = {}) => {
  const p = personal();
  return { tenantId: p.tenantId, spaceId: p.spaceId, memberId: p.memberId, purpose: p.purpose, quotaMiB: p.quotaMiB, ...o } as never;
};

/** A stopped, mounted instance with a prepared generation `g` (the fake prepare sandbox writes the base entries). */
async function prepared(r: Rig, g = 1, entries: Record<string, 'file' | 'dir'> = { 'package.json': 'file', 'cordis.patch.yml': 'file', 'pnpm-workspace.yaml': 'file' }, verify = true) {
  await r.launcher.create(personal());
  r.aux.run = async (id) => {
    if (id.endsWith('-px')) {
      const pd = join(r.root, 'pi-abc123', 'data', 'prep', `g${g}`, 'dsh-home', 'profiles', 'acp');
      mkdirSync(pd, { recursive: true });
      for (const [n, k] of Object.entries(entries)) {
        if (k === 'dir') mkdirSync(join(pd, n));
        else writeFileSync(join(pd, n), '{}');
      }
    }
    return { code: 0, stdout: Buffer.from('{"report":[]}'), timedOut: false };
  };
  await r.launcher.prepareSetup('pi-abc123', g, { fetchRetries: 0 }, alloc());
  const out = await r.launcher.prepare('pi-abc123', g, [{ entry: ENTRY, args: ['--profile', 'acp', '--dump-config'] }], { HOME: '${INSTANCE_ROOT}/home', npm_config_update_notifier: 'false' });
  // Security review L3: a prepared generation becomes start-eligible through a verify that exits 0.
  if (verify) await verifyGen(r, g, out.present);
  return out;
}
const verifyGen = (r: Rig, g: number, present: string[]) => r.launcher.verify('pi-abc123', g, { entry: ENTRY, args: ['--profile', 'acp', '--dump-config'] }, [], profile(g, present));
const mounts = (spec: Record<string, unknown>) => (spec.mounts as { destination: string; source: string; options?: string[] }[]).map((m) => `${m.destination}<-${m.source.split('/pi-abc123/').pop()}:${m.options?.includes('ro') ? 'ro' : 'rw'}`);

describe('REQ-KER-011 准备与核对（规格 040 AC5）', () => {
  it('REQ-KER-011 准备只在准备沙箱中以固定参数执行 dsh plugin add', () => {
    expect(() => checkPrepRun(add('@guling-fixture/host-tool@1.0.0'), SHAPE, policy)).not.toThrow();
    expect(() => checkPrepRun({ entry: ENTRY, args: ['--profile', 'acp', '--dump-config'] }, SHAPE, policy)).not.toThrow();
    for (const bad of ['@guling-fixture/host-tool', '@guling-fixture/host-tool@^1.0.0', '@guling-fixture/host-tool@latest', 'file:../x', 'git+https://example.invalid/x.git', 'https://example.invalid/x.tgz', '../x', 'host-tool@1.0.0 --foo']) {
      expect(() => checkPrepRun(add(bad), SHAPE, policy), bad).toThrow(LauncherError);
    }
    expect(() => checkPrepRun(add('x@1.0.0', ['--extra']), SHAPE, policy)).toThrow();
    expect(() => checkPrepRun({ entry: ENTRY, args: ['plugin', '--profile', 'acp', 'add', 'x@1.0.0', '--registry=https://registry.npmjs.org/', '--ignore-scripts'] }, SHAPE, policy)).toThrow();
    expect(() => checkPrepRun({ entry: ENTRY, args: ['plugin', '--profile', 'acp', 'add', 'x@1.0.0', '--registry=http://127.0.0.1:18082/'] }, SHAPE, policy)).toThrow();
    expect(() => checkPrepRun({ entry: '/bin/sh', args: ['--profile', 'acp', '--dump-config'] }, SHAPE, policy)).toThrow();
    expect(() => checkVerifyExec({ entry: ENTRY, args: ['--profile', 'acp', '--patch', '${INSTANCE_ROOT}/profile/a.json', '--dump-config'] }, SHAPE, [{ name: 'a.json' }], policy)).not.toThrow();
    expect(() => checkVerifyExec({ entry: ENTRY, args: ['--profile', 'acp', '--patch', '/etc/passwd', '--dump-config'] }, SHAPE, [{ name: 'a.json' }], policy)).toThrow();
    // fixed form: extra fields refused
    expect(() => parseLauncherRequest({ rid: 1, op: 'prepare', id: 'pi-abc123', generation: 1, runs: [add('x@1.0.0')], env: {}, extra: 1 })).toThrow();
    expect(() => parseLauncherRequest({ rid: 1, op: 'prepare-setup', id: 'pi-abc123', generation: 1, pnpmRc: { registry: 1 }, allocation: alloc() })).toThrow();
    expect(() => parseLauncherRequest({ rid: 1, op: 'workspace', id: 'pi-abc123', wsop: 'reset', cwd: '/data/ws/x' })).toThrow();
    expect(() => parseLauncherRequest({ rid: 1, op: 'workspace', id: 'pi-abc123', wsop: 'index-skills', cwd: '/data/ws/../../etc' })).toThrow();
  });

  it('REQ-KER-011 准备沙箱不注入实例密钥，只挂 upp 与新建的家目录，pnpm 配置使失败尽快结束', async () => {
    const r = rig();
    const out = await prepared(r);
    expect(out).toMatchObject({ exit: 0, present: ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml'] });
    const spec = r.aux.specs.find((s) => s.id === 'pi-abc123-px')!.spec as { process: { env: string[]; args: string[] } };
    expect(spec.process.env.join('\n')).not.toContain('GULING_MODEL_KEY');
    expect(spec.process.args).toEqual(['/usr/local/bin/node', '/opt/guling/prep-runner.ts']);
    expect(mounts(spec as never).filter((m) => !m.startsWith('/proc') && !m.startsWith('/dev') && !m.startsWith('/sys') && !m.startsWith('/tmp'))).toEqual([
      '/inst/dsh-home<-data/prep/g1/dsh-home:rw', '/inst/home<-data/prep/g1/home:rw', '/inst/agents-home<-data/prep/g1/agents-home:rw', '/inst/launch<-launch:ro', '/run/up<-upp:ro',
    ]);
    expect(readFileSync(join(r.root, 'pi-abc123', 'data', 'prep', 'g1', 'home', '.config', 'pnpm', 'config.yaml'), 'utf8')).toBe('fetchRetries: 0\nengineStrict: true\n');
  });

  it('REQ-KER-011 准备与删除旧代要求实例已停止且从不删除挂载中的代', async () => {
    const r = rig();
    await prepared(r, 1);
    await r.launcher.create(personal({ profile: profile(1) }));
    await r.launcher.start('pi-abc123', 1);
    expect(await code(r.launcher.prepareSetup('pi-abc123', 2, {}, alloc()))).toBe('instance-running');
    expect(await code(r.launcher.rebuild('pi-abc123'))).toBe('instance-running');
    expect(await code(r.launcher.workspace('pi-abc123', 'quarantine'))).toBe('instance-running');
    expect(await code(r.launcher.workspace('pi-abc123', 'reset'))).toBe('instance-running');
    expect(await code(r.launcher.dropGenerations('pi-abc123', 2))).toBe('generation-mounted');
    await r.launcher.stop('pi-abc123', true);
    expect(await code(r.launcher.prepareSetup('pi-abc123', 1, {}, alloc()))).toBe('generation-mounted');
    mkdirSync(join(r.root, 'pi-abc123', 'data', 'prep', 'g7'));
    await r.launcher.dropGenerations('pi-abc123', 9);
    expect(readdirSync(join(r.root, 'pi-abc123', 'data', 'prep'))).toEqual(['g1']); // the mounted one is never deleted
  });

  it('REQ-KER-011 启动器拒绝未经准备的代的 restart，每代新建目录', async () => {
    const r = rig();
    await prepared(r, 1);
    expect(await code(r.launcher.create(personal({ profile: profile(2) })))).toBe('generation-not-prepared');
    await r.launcher.create(personal({ profile: profile(1) }));
    // a second prepare of a new generation starts from an empty directory
    mkdirSync(join(r.root, 'pi-abc123', 'data', 'prep', 'g2', 'dsh-home', 'stale'), { recursive: true });
    await r.launcher.prepareSetup('pi-abc123', 2, {}, alloc());
    expect(readdirSync(join(r.root, 'pi-abc123', 'data', 'prep', 'g2', 'dsh-home'))).toEqual([]);
  });

  it('REQ-KER-011 空插件集产生基础 profile，缺失条目以只读空占位挂载；挂载点占位只建空文件与空目录且类型不符即重建', async () => {
    const r = rig();
    await prepared(r, 1);
    await r.launcher.create(personal({ profile: profile(1) }));
    const spec = JSON.parse(readFileSync(join(r.bundles, 'pi-abc123', 'config.json'), 'utf8'));
    const m = mounts(spec);
    expect(m).toContain('/inst/dsh-home/profiles/acp/package.json<-data/prep/g1/dsh-home/profiles/acp/package.json:ro');
    expect(m).toContain('/inst/dsh-home/profiles/acp/pnpm-lock.yaml<-fixed/empty-file:ro');
    expect(m).toContain('/inst/dsh-home/profiles/acp/node_modules<-fixed/empty-dir:ro');
    expect(m).toContain('/inst/dsh-home/cordis.patch.yml<-fixed/empty-patch.yml:ro');
    expect(readFileSync(join(r.root, 'pi-abc123', 'fixed', 'empty-patch.yml'), 'utf8')).toBe('[]\n');
    const pd = join(r.root, 'pi-abc123', 'data', 'dsh-home', 'profiles', 'acp');
    expect(readdirSync(pd).toSorted()).toEqual(['cordis.patch.yml', 'node_modules', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']);
    expect(lstatSync(join(pd, 'node_modules')).isDirectory()).toBe(true);
    expect(lstatSync(join(pd, 'package.json')).size).toBe(0);
    // the home patch is a link → mount-type-mismatch
    rmSync(join(r.root, 'pi-abc123', 'data', 'dsh-home', 'cordis.patch.yml'));
    symlinkSync('/etc/passwd', join(r.root, 'pi-abc123', 'data', 'dsh-home', 'cordis.patch.yml'));
    expect(await code(r.launcher.create(personal({ profile: profile(1) })))).toBe('mount-type-mismatch');
    // a profile entry of the generation with the wrong type
    rmSync(join(r.root, 'pi-abc123', 'data', 'dsh-home', 'cordis.patch.yml'));
    const gpd = join(r.root, 'pi-abc123', 'data', 'prep', 'g1', 'dsh-home', 'profiles', 'acp');
    rmSync(join(gpd, 'package.json'));
    symlinkSync('/etc/passwd', join(gpd, 'package.json'));
    expect(await code(r.launcher.create(personal({ profile: profile(1) })))).toBe('mount-type-mismatch');
  });

  it('REQ-KER-011 规格 051 修订：插件包目录经每次启动新建的 overlay 可写，原始代目录只作下层；停止即卸载', async () => {
    const r = rig();
    await prepared(r, 1, { 'package.json': 'file', 'cordis.patch.yml': 'file', 'pnpm-workspace.yaml': 'file', node_modules: 'dir' });
    await r.launcher.create(personal({ profile: profile(1, ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml', 'node_modules']) }));
    const m = mounts(JSON.parse(readFileSync(join(r.bundles, 'pi-abc123', 'config.json'), 'utf8')));
    expect(m.filter((x) => x.includes('node_modules'))).toEqual(['/inst/dsh-home/profiles/acp/node_modules<-pw/e4:rw']);
    // every other profile entry stays read-only
    expect(m).toContain('/inst/dsh-home/profiles/acp/package.json<-data/prep/g1/dsh-home/profiles/acp/package.json:ro');
    const inst = join(r.root, 'pi-abc123');
    expect(r.calls.overlays).toEqual([{ lower: join(inst, 'data/prep/g1/dsh-home/profiles/acp/node_modules'), upper: join(inst, 'data/pkg-rw/e4-u'), work: join(inst, 'data/pkg-rw/e4-w'), target: join(inst, 'pw/e4') }]);
    // a write of the last run is discarded on the next start (the upper layer is emptied before the new mount)
    writeFileSync(join(inst, 'data/pkg-rw/e4-u/stale'), 'x');
    await r.launcher.create(personal({ profile: profile(1, ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml', 'node_modules']) }));
    expect(r.calls.umounts).toContain(join(inst, 'pw/e4'));
    expect(existsSync(join(inst, 'data/pkg-rw/e4-u/stale'))).toBe(false);
    expect(r.calls.overlays).toHaveLength(2);
    // the pristine generation directory is never written by the launcher
    expect(readdirSync(join(inst, 'data/prep/g1/dsh-home/profiles/acp/node_modules'))).toEqual([]);
    await r.launcher.start('pi-abc123', 1);
    const before = r.calls.umounts.length;
    await r.launcher.stop('pi-abc123', true);
    expect(r.calls.umounts.slice(before)).toContain(join(inst, 'pw/e4'));
    // security review L2: a second start without a new create would reuse the last run's upper layer — refused
    await r.launcher.create(personal({ profile: profile(1, ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml', 'node_modules']) }));
    await r.launcher.start('pi-abc123', 2);
    await r.launcher.stop('pi-abc123', true);
    expect(await code(r.launcher.start('pi-abc123', 3))).toBe('generation-not-prepared');
    // the kernel's mode-000 `<work>/work` never blocks a later removal (test server 2026-11-27: `fsops empty failed`)
    expect(await r.launcher.stop('pi-abc123', false)).toEqual({ dataRetained: false });
    expect(existsSync(join(inst, 'data'))).toBe(false);
    // no plugins (no node_modules in the generation): the read-only empty directory, no overlay
    const r2 = rig();
    await prepared(r2, 1);
    await r2.launcher.create(personal({ profile: profile(1) }));
    expect(r2.calls.overlays).toEqual([]);
  });

  it('REQ-KER-011 核对超过 60 秒即杀掉沙箱并按核对失败处理；核对沙箱没有套接字与密钥', async () => {
    const r = rig();
    await prepared(r, 1);
    r.aux.run = async () => ({ code: null, stdout: Buffer.alloc(0), timedOut: true });
    const exec = { entry: ENTRY, args: ['--profile', 'acp', '--patch', '${INSTANCE_ROOT}/profile/p.json', '--dump-config'] };
    expect(await code(r.launcher.verify('pi-abc123', 1, exec, [{ name: 'p.json', content: '[]' }], profile(1)))).toBe('verify-timeout');
    expect(r.calls.runsc).toEqual(expect.arrayContaining(['kill pi-abc123-vx', 'delete pi-abc123-vx']));
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from('# == @x/b\n- id: x\n'), timedOut: false });
    expect(await r.launcher.verify('pi-abc123', 1, exec, [{ name: 'p.json', content: '[]' }], profile(1))).toMatchObject({ code: 0 });
    const spec = r.aux.specs.at(-1)!.spec as { process: { env: string[] } };
    expect(mounts(spec as never).some((m) => m.startsWith('/run/up'))).toBe(false);
    expect(spec.process.env.join('\n')).not.toContain('GULING_MODEL_KEY');
    expect(existsSync(join(r.root, 'pi-abc123', 'data', 'prep', 'g1', 'verify'))).toBe(false);
  });
});

describe('NFR-SEC-008 重建与工作区（规格 040 AC7、AC8、AC12）', () => {
  it('NFR-SEC-008 重建删除三个家目录且不跟随链接', async () => {
    const r = rig();
    await r.launcher.create(personal());
    const data = join(r.root, 'pi-abc123', 'data');
    writeFileSync(join(data, 'home', '.bashrc'), 'x');
    mkdirSync(join(r.dir, 'outside'));
    writeFileSync(join(r.dir, 'outside', 'keep'), 'x');
    symlinkSync(join(r.dir, 'outside'), join(data, 'dsh-home', 'link'));
    await r.launcher.rebuild('pi-abc123');
    expect(readdirSync(join(data, 'home'))).toEqual([]);
    expect(readdirSync(join(data, 'dsh-home'))).toEqual([]);
    expect(existsSync(join(r.dir, 'outside', 'keep'))).toBe(true);
  });

  it('NFR-SEC-008 index-skills 只读挂载 data/dsh-home 与 data/agents-home 根目录，不挂子目录；工作区操作并发上限', async () => {
    const r = rig();
    await r.launcher.create(personal());
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from('{"skills":[],"skipped":0,"partial":false}'), timedOut: false });
    await r.launcher.workspace('pi-abc123', 'index-skills', `/data/ws/${T}/${S}/${M}/clinical`);
    const m = mounts(r.aux.specs.at(-1)!.spec as never).filter((x) => /^\/(ws|presets|roots)/.test(x));
    expect(m).toEqual(['/ws<-data/ws:ro', '/presets<-data/presets:ro', '/roots/dsh-home<-data/dsh-home:ro', '/roots/agents-home<-data/agents-home:ro']);
    await r.launcher.workspace('pi-abc123', 'quarantine');
    expect(mounts(r.aux.specs.at(-1)!.spec as never).filter((x) => /^\/(ws|presets|roots)/.test(x))).toEqual(['/ws<-data/ws:rw', '/presets<-data/presets:rw']);
    let release!: () => void;
    r.aux.run = () => new Promise((res) => (release = () => res({ code: 0, stdout: Buffer.from('{}'), timedOut: false })));
    const first = r.launcher.workspace('pi-abc123', 'index-skills', `/data/ws/${T}/${S}/${M}/clinical`);
    await new Promise((x) => setTimeout(x, 20));
    expect(await code(r.launcher.workspace('pi-abc123', 'index-skills', `/data/ws/${T}/${S}/${M}/clinical`))).toBe('workspace-ops-busy');
    release();
    await first;
  });

  it('REQ-PLG-007 read-skill 只读挂载工作区、不挂个人 skill 根目录，固定形状，最多占一个名额且不占最后一个', async () => {
    expect(() => parseLauncherRequest({ rid: 1, op: 'workspace', id: 'pi-abc123', wsop: 'read-skill', cwd: `/data/ws/${T}/${S}/${M}/clinical` })).toThrow();
    expect(() => parseLauncherRequest({ rid: 1, op: 'workspace', id: 'pi-abc123', wsop: 'read-skill', name: 'x' })).toThrow();
    expect(() => parseLauncherRequest({ rid: 1, op: 'workspace', id: 'pi-abc123', wsop: 'read-skill', cwd: `/data/ws/${T}/${S}/${M}/clinical`, name: '../x' })).toThrow();
    expect(() => parseLauncherRequest({ rid: 1, op: 'workspace', id: 'pi-abc123', wsop: 'index-skills', cwd: `/data/ws/${T}/${S}/${M}/clinical`, name: 'x' })).toThrow();
    expect(parseLauncherRequest({ rid: 1, op: 'workspace', id: 'pi-abc123', wsop: 'read-skill', cwd: `/data/ws/${T}/${S}/${M}/clinical`, name: 'wb-notes' })).toMatchObject({ wsop: 'read-skill', name: 'wb-notes' });
    const r = rig();
    await r.launcher.create(personal());
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from('{"found":false}'), timedOut: false });
    expect(await r.launcher.workspace('pi-abc123', 'read-skill', `/data/ws/${T}/${S}/${M}/clinical`, 'wb-notes')).toEqual({ found: false });
    const spec = r.aux.specs.at(-1)!.spec as { process: { args: string[] } };
    expect(mounts(spec as never).filter((x) => /^\/(ws|presets|roots)/.test(x))).toEqual(['/ws<-data/ws:ro', '/presets<-data/presets:ro']);
    expect(spec.process.args.slice(-3)).toEqual(['read-skill', `/data/ws/${T}/${S}/${M}/clinical`, 'wb-notes']);
    // With two slots, a running export leaves one: read-skill never takes the last free slot.
    let release!: () => void;
    r.aux.run = () => new Promise((res) => (release = () => res({ code: 0, stdout: Buffer.from('{}'), timedOut: false })));
    const exp = r.launcher.workspace('pi-abc123', 'export');
    await new Promise((x) => setTimeout(x, 20));
    const r2 = launcherRig({ workspaceOpsMax: 2 });
    r2.launcher.pin(T);
    rigs.push(r2);
    release();
    await exp;
    await r2.launcher.create(personal());
    let release2!: () => void;
    r2.aux.run = () => new Promise((res) => (release2 = () => res({ code: 0, stdout: Buffer.from('{"skills":[],"skipped":0,"partial":false}'), timedOut: false })));
    const busy = r2.launcher.workspace('pi-abc123', 'index-skills', `/data/ws/${T}/${S}/${M}/clinical`);
    await new Promise((x) => setTimeout(x, 20));
    (r2.launcher as unknown as { workspaceBusy: Set<string> }).workspaceBusy.delete('pi-abc123');
    expect(await code(r2.launcher.workspace('pi-abc123', 'read-skill', `/data/ws/${T}/${S}/${M}/clinical`, 'wb-notes'))).toBe('workspace-ops-busy');
    (r2.launcher as unknown as { workspaceBusy: Set<string> }).workspaceBusy.add('pi-abc123');
    release2();
    await busy;
  });

  it('REQ-SES-010 启动器只为组合中的 preset 写说明并建工作目录挂载', async () => {
    const r = rig();
    const h = '0123456789abcdef0123456789abcdef';
    const other = 'fedcba9876543210fedcba9876543210';
    await r.launcher.create(personal({ presets: [h], files: [{ path: `${T}/${S}/${M}/.guling-presets/clinical-${h}/AGENTS.md`, content: 'preset（合成）' }] }));
    const instr = join(r.root, 'pi-abc123', 'instr', T, S, M, '.guling-presets', `clinical-${h}`);
    expect(readFileSync(join(instr, 'AGENTS.md'), 'utf8')).toBe('preset（合成）');
    expect(existsSync(join(instr, 'work'))).toBe(true);
    const m = mounts(JSON.parse(readFileSync(join(r.bundles, 'pi-abc123', 'config.json'), 'utf8')));
    expect(m).toContain(`/data/ws/${T}/${S}/${M}/.guling-presets/clinical-${h}/work<-data/presets/${h}:rw`);
    expect(await code(r.launcher.create(personal({ presets: [h], files: [{ path: `${T}/${S}/${M}/.guling-presets/clinical-${other}/AGENTS.md`, content: 'x' }] })))).toBe('instruction-path-invalid');
  });

  it('REQ-KER-011 首次启动先准备后创建：准备按创建的规则分配实例数据，身份不能改变，之后创建沿用', async () => {
    const r = rig();
    r.aux.run = async (id) => {
      if (id.endsWith('-px')) {
        const pd = join(r.root, 'pi-abc123', 'data', 'prep', 'g1', 'dsh-home', 'profiles', 'acp');
        mkdirSync(pd, { recursive: true });
        for (const n of ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml']) writeFileSync(join(pd, n), '{}');
      }
      return { code: 0, stdout: Buffer.from('{"report":[]}'), timedOut: false };
    };
    expect(await code(r.launcher.prepareSetup('pi-abc123', 1, {}, alloc({ tenantId: '00000000-0000-4000-8000-0000000000ff' })))).toBe('host-pinned-elsewhere');
    await r.launcher.prepareSetup('pi-abc123', 1, {}, alloc());
    expect(await code(r.launcher.prepareSetup('pi-abc123', 1, {}, alloc({ purpose: 'research' === personal().purpose ? 'clinical' : 'research' })))).toBe('launch-invalid');
    const out = await r.launcher.prepare('pi-abc123', 1, [{ entry: ENTRY, args: ['--profile', 'acp', '--dump-config'] }], { HOME: '${INSTANCE_ROOT}/home', npm_config_update_notifier: 'false' });
    // Not start-eligible before its verify (security review L3).
    expect(await code(r.launcher.create(personal({ profile: profile(1) })))).toBe('generation-not-prepared');
    await verifyGen(r, 1, out.present);
    await r.launcher.create(personal({ profile: profile(1) }));
    // The verify sandbox of the not yet created instance ran with the preparation's environment; create then started from g1.
    expect(existsSync(join(r.root, 'pi-abc123', 'data', 'prep', 'g1'))).toBe(true);
  });

  it('REQ-KER-011 核对请求的参数可以引用实例 profile 文件，其他替换形式被拒', () => {
    expect(() => parseLauncherRequest(verifyReq(['--profile', 'acp', '--patch', '${INSTANCE_ROOT}/profile/patch-1.yml', '--dump-config']))).not.toThrow();
    for (const bad of ['$(id)', '${HOME}/x', '--patch=${INSTANCE_ROOT}/x', 'a b']) expect(() => parseLauncherRequest(verifyReq(['--profile', 'acp', '--patch', bad, '--dump-config'])), bad).toThrow();
  });

  it('REQ-KER-011 准备、核对与工作区沙箱的输出超过上限即按失败处理', async () => {
    const r = rig();
    r.aux.run = async (id) => ({ code: 0, stdout: Buffer.from(id.endsWith('-wx') ? '{"skills":[]}' : '{"report":[]}'), timedOut: false, overflow: true });
    await r.launcher.prepareSetup('pi-abc123', 1, {}, alloc());
    expect((await r.launcher.prepare('pi-abc123', 1, [{ entry: ENTRY, args: ['--profile', 'acp', '--dump-config'] }], { HOME: '${INSTANCE_ROOT}/home', npm_config_update_notifier: 'false' })).exit).not.toBe(0);
    expect(await code(r.launcher.workspace('pi-abc123', 'index-skills', `/data/ws/${T}/${S}/${M}/research`))).toBe('workspace-op-failed');
  });
});
