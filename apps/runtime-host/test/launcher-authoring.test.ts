// Spec 043 AC2 / AC7 / AC9 / AC13 (T007): the launcher on a non-production personal host — the instance class bound to the
// host class and the policy, `authoring-pack` (fixed shape, the workspace ro,nosuid,nodev,noexec, only the author-view
// socket directory, no credential, PACK_SHAPE only, time limit, one per instance, shared workspace slots), `index-plugins`
// (only the workspace, read-only, no kernel homes), builds refused for authoring instances, and the registry variable.
// Privileged operations and sandboxes are faked (synthetic data).
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LauncherError, parseLauncherRequest } from '../src/launcher-protocol.ts';
import { ENTRY, launcherRig, params, T, type Rig } from './launcher-fixture.ts';

const PACK_SHAPE = JSON.stringify({ bundleKey: ['dsh', 'bundle'] });
const rigs: Rig[] = [];
const rig = (hostClass: 'personal' | 'personal-nonprod' = 'personal-nonprod') => {
  const r = launcherRig({ hostClass, packShape: PACK_SHAPE, authoringEnv: ['pnpm_config_registry'], policy: { allowedCommands: ['node'], allowedEntries: [ENTRY], allowedFlags: ['--profile', '--patch'], allowedEnv: ['HOME', 'TMPDIR', 'LANG', 'TZ', 'KERNEL_HOME', 'KERNEL_QUIET', 'pnpm_config_registry'], allowedInstanceSecrets: ['GULING_MODEL_KEY'] } });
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
const authoring = (o = {}) => params({ id: 'pa-abc123', instanceClass: 'authoring', capabilityPolicy: 'authoring', purpose: 'authoring', stateDirs: ['dsh-home', 'home', 'agents-home'], exec: { entry: 'node', args: [ENTRY, '--profile', 'acp', '--patch', '${INSTANCE_ROOT}/profile/patch-1.yml'], env: { HOME: '${INSTANCE_ROOT}/home', pnpm_config_registry: 'http://127.0.0.1:18082/' } }, ...o });
type Mount = { destination: string; source: string; type?: string; options?: string[] };
const mountsOf = (spec: Record<string, unknown>) => spec.mounts as Mount[];
const envOf = (spec: Record<string, unknown>) => (spec.process as { env: string[] }).env;

describe('规格 043 AC2 宿主类别与实例类别', () => {
  it('REQ-SES-010 创作实例只能落在非生产个人宿主上，类别与策略不一致即拒绝（launch-invalid）', async () => {
    const pn = rig();
    expect(await code(pn.launcher.create(authoring()))).toBe('ok');
    // a personal instance on a personal-nonprod host
    expect(await code(pn.launcher.create(params({ id: 'pi-other1' })))).toBe('launch-invalid');
    // an authoring instance on a personal host
    const p = rig('personal');
    expect(await code(p.launcher.create(authoring({ id: 'pa-other1' })))).toBe('launch-invalid');
    // the protocol ties class, policy and the workspace segment together
    const base = { rid: 1, op: 'create', params: { ...authoring(), id: 'pa-x12345' } };
    expect(() => parseLauncherRequest({ ...base, params: { ...base.params, capabilityPolicy: 'personal' } })).toThrow(LauncherError);
    expect(() => parseLauncherRequest({ ...base, params: { ...base.params, purpose: 'clinical' } })).toThrow(LauncherError);
    expect(() => parseLauncherRequest({ ...base, params: { ...base.params, instanceClass: 'personal' } })).toThrow(LauncherError);
    const { instanceClass: _c, ...noClass } = base.params;
    expect(() => parseLauncherRequest({ ...base, params: noClass })).toThrow(LauncherError);
    expect(parseLauncherRequest(base)).toMatchObject({ op: 'create', params: { instanceClass: 'authoring', capabilityPolicy: 'authoring' } });
  });

  it('REQ-EGR-005 创作实例环境只含允许清单中的注册表指向变量且只能指向回环中继；创作实例的 build 被拒', async () => {
    const r = rig();
    expect(await code(r.launcher.create(authoring({ exec: { entry: 'node', args: [ENTRY, '--profile', 'acp', '--patch', '${INSTANCE_ROOT}/profile/patch-1.yml'], env: { HOME: '${INSTANCE_ROOT}/home', pnpm_config_registry: 'https://registry.npmjs.org/' } } })))).toBe('launch-invalid');
    expect(await code(r.launcher.create(authoring()))).toBe('ok');
    // the packing relay directory exists next to up/ (host-owned)
    expect(existsSync(join(r.root, 'pa-abc123', 'upk'))).toBe(true);
    expect(await code(r.launcher.build('pa-abc123', 1, { entry: '/usr/local/bin/pnpm', args: ['rebuild'] }, [{ name: 'x', version: '1.0.0', integrity: 'sha512-x' }]))).toBe('instance-class');
  });
});

describe('规格 043 AC12 创作实例的删除', () => {
  it('REQ-PLG-005 停止且不保留数据时创作实例目录（含打包中继目录 upk）整个删除', async () => {
    const r = rig();
    expect(await code(r.launcher.create(authoring()))).toBe('ok');
    // a socket file the packing relay left behind
    writeFileSync(join(r.root, 'pa-abc123', 'upk', 'pkg.sock'), '');
    await r.launcher.stop('pa-abc123', false);
    expect(existsSync(join(r.root, 'pa-abc123'))).toBe(false);
  });
});

describe('规格 043 AC7 打包沙箱', () => {
  it('REQ-PLG-005 打包沙箱以 ro、nosuid、nodev、noexec 挂载工作区，只有作者视图上游且没有凭据', async () => {
    const r = rig();
    await r.launcher.create(authoring());
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from('ARCHIVE'), timedOut: false });
    const out = await r.launcher.authoringPack('pa-abc123', 'plugins/echo', { files: 5000, bytes: 1024 });
    expect(out).toEqual({ archiveBase64: Buffer.from('ARCHIVE').toString('base64') });
    const { id, spec } = r.aux.specs.at(-1)!;
    expect(id).toBe('pa-abc123-pk');
    const m = mountsOf(spec);
    const ws = m.find((x) => x.destination === '/ws')!;
    expect(ws.source).toBe(join(r.root, 'pa-abc123', 'data', 'ws'));
    expect(ws.options).toEqual(['rbind', 'ro', 'nosuid', 'nodev', 'noexec']);
    expect(m.find((x) => x.destination === '/run/up')?.source).toBe(join(r.root, 'pa-abc123', 'upk'));
    // nothing else of the instance: no kernel home, home, agents home, presets, launch dir, instance up/
    const binds = m.filter((x) => x.type === 'bind' || x.options?.includes('rbind')).map((x) => x.source);
    for (const s of binds) expect(s === ws.source || s === join(r.root, 'pa-abc123', 'upk'), s).toBe(true);
    // environment: PACK_SHAPE and the core directory only (no secret, no registry credential)
    expect(envOf(spec).filter((e) => !e.startsWith('PATH=')).toSorted()).toEqual(['GULING_CORE_DIR=/opt/guling/core', `PACK_SHAPE=${PACK_SHAPE}`]);
    expect((spec.process as { args: string[] }).args.slice(1)).toEqual(['/opt/guling/pack-draft.ts', 'plugins/echo', '5000', '1024']);
    // limits of the packing kind
    expect((spec.linux as { resources: { memory: { limit: number }; pids: { limit: number } } }).resources).toMatchObject({ memory: { limit: 768 * 1024 * 1024 }, pids: { limit: 128 } });
  });

  it('REQ-PLG-005 打包的失败只有原因码与清单；时限；名额；只对创作实例', async () => {
    const r = rig();
    await r.launcher.create(authoring());
    r.aux.run = async () => ({ code: 2, stdout: Buffer.from(`${JSON.stringify({ code: 'pack-forbidden-file', items: ['a.csv'] })}\n`), timedOut: false });
    expect(await r.launcher.authoringPack('pa-abc123', 'p', { files: 1, bytes: 1 })).toEqual({ failure: { code: 'pack-forbidden-file', items: ['a.csv'] } });
    r.aux.run = async () => ({ code: 2, stdout: Buffer.from('{"code":"evil code","items":[1,"x"]}'), timedOut: false });
    expect(await r.launcher.authoringPack('pa-abc123', 'p', { files: 1, bytes: 1 })).toEqual({ failure: { code: 'pack-failed', items: ['x'] } });
    r.aux.run = async () => ({ code: null, stdout: Buffer.alloc(0), timedOut: true });
    expect(await r.launcher.authoringPack('pa-abc123', 'p', { files: 1, bytes: 1 })).toEqual({ failure: { code: 'pack-timeout', items: [] } });
    r.aux.run = async () => ({ code: 0, stdout: Buffer.alloc(10), timedOut: false, overflow: true });
    expect(await r.launcher.authoringPack('pa-abc123', 'p', { files: 1, bytes: 1 })).toEqual({ failure: { code: 'pack-failed', items: [] } });
    // one per instance at a time
    // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this test
    let release: () => void = () => undefined;
    r.aux.run = () => new Promise((done) => (release = () => done({ code: 0, stdout: Buffer.from('A'), timedOut: false })));
    const first = r.launcher.authoringPack('pa-abc123', 'p', { files: 1, bytes: 1 });
    await new Promise((x) => setTimeout(x, 20));
    expect(await code(r.launcher.authoringPack('pa-abc123', 'p', { files: 1, bytes: 1 }))).toBe('workspace-ops-busy');
    release();
    await first;
    // a request shape off the protocol is refused before anything runs
    for (const dir of ['../x', 'a/../b', '/abs', 'a‮b', '']) expect(() => parseLauncherRequest({ rid: 1, op: 'authoring-pack', id: 'pa-abc123', dir, limits: { files: 1, bytes: 1 } }), dir).toThrow(LauncherError);
    expect(() => parseLauncherRequest({ rid: 1, op: 'authoring-pack', id: 'pa-abc123', dir: 'x', limits: { files: 1, bytes: 1 }, env: {} })).toThrow(LauncherError);
    // a personal host packs nothing
    const p = rig('personal');
    await p.launcher.create(params());
    expect(await code(p.launcher.authoringPack('pi-abc123', 'p', { files: 1, bytes: 1 }))).toBe('instance-class');
  });
});

describe('规格 043 AC13 index-plugins', () => {
  it('REQ-PLG-005 index-plugins 只读挂载工作区（ro、noexec），不挂载 DSH_HOME 与 agents-home', async () => {
    const r = rig();
    await r.launcher.create(authoring());
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from('{"plugins":[],"skipped":0,"partial":false}'), timedOut: false });
    expect(await r.launcher.workspace('pa-abc123', 'index-plugins')).toEqual({ plugins: [], skipped: 0, partial: false });
    const { spec } = r.aux.specs.at(-1)!;
    const binds = mountsOf(spec).filter((x) => x.options?.includes('rbind'));
    expect(binds.map((x) => [x.destination, x.options])).toEqual([['/ws', ['rbind', 'ro', 'nosuid', 'nodev', 'noexec']]]);
    expect(envOf(spec)).toContain(`PACK_SHAPE=${PACK_SHAPE}`);
    expect((spec.process as { args: string[] }).args.slice(1)).toEqual(['/opt/guling/wsops.ts', 'index-plugins']);
  });
});

describe('规格 053 workspace-seed', () => {
  it('REQ-PLG-005 写入新目录：暂存只读挂载到 /seed、工作区读写挂载到 /ws，不挂载内核目录；暂存在结束后删除；只对创作实例', async () => {
    const r = rig();
    await r.launcher.create(authoring());
    let staged = '';
    r.aux.run = async (_id, spec) => {
      const seed = mountsOf(spec).find((x) => x.destination === '/seed')!;
      staged = (seed as unknown as { source: string }).source;
      expect(existsSync(join(staged, 'payload.json'))).toBe(true);
      return { code: 0, stdout: Buffer.from('{"written":1,"bytes":2}'), timedOut: false };
    };
    expect(await r.launcher.workspaceSeed('pa-abc123', 'p-1.0.1', [{ path: 'package.json', base64: Buffer.from('{}').toString('base64') }])).toEqual({ written: 1, bytes: 2 });
    const { spec } = r.aux.specs.at(-1)!;
    const binds = mountsOf(spec).filter((x) => x.options?.includes('rbind'));
    expect(binds.map((x) => x.destination).toSorted()).toEqual(['/seed', '/ws']);
    expect(binds.find((x) => x.destination === '/seed')!.options).toContain('ro');
    expect(binds.find((x) => x.destination === '/ws')!.options).not.toContain('ro');
    expect((spec.process as { args: string[] }).args.slice(1)).toEqual(['/opt/guling/wsops.ts', 'seed', 'p-1.0.1']);
    expect(existsSync(staged)).toBe(false);
    // a failing sandbox is an error; a personal (production) host seeds nothing
    r.aux.run = async () => ({ code: 3, stdout: Buffer.alloc(0), timedOut: false });
    expect(await code(r.launcher.workspaceSeed('pa-abc123', 'p-x', [{ path: 'a', base64: '' }]))).toBe('workspace-op-failed');
    const p = rig('personal');
    await p.launcher.create(params());
    expect(await code(p.launcher.workspaceSeed('pi-abc123', 'p', [{ path: 'a', base64: '' }]))).toBe('instance-class');
    // the protocol refuses paths that leave the directory
    for (const target of ['../x', 'a/../b', '/abs', '']) expect(() => parseLauncherRequest({ rid: 1, op: 'workspace-seed', id: 'pa-abc123', target, files: [{ path: 'a', base64: '' }] }), target).toThrow(LauncherError);
    for (const path of ['../x', '/abs', 'a//b']) expect(() => parseLauncherRequest({ rid: 1, op: 'workspace-seed', id: 'pa-abc123', target: 'x', files: [{ path, base64: '' }] }), path).toThrow(LauncherError);
    expect(parseLauncherRequest({ rid: 1, op: 'workspace-seed', id: 'pa-abc123', target: 'x', files: [{ path: 'a/b.js', base64: 'eA==' }] })).toMatchObject({ op: 'workspace-seed', target: 'x' });
  });
});
