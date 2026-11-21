// Spec 041 T007: the launcher's intake jobs (HOST_CLASS=intake) and approved builds (personal hosts). Privileged
// operations and sandboxes are faked by the launcher fixture; OCI specs, mounts, job directories and shapes are real.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LauncherError, parseLauncherRequest } from '../src/launcher-protocol.ts';
import { checkBuildExec, type PrepShape } from '../src/launcher/launcher.ts';
import { ENTRY, launcherRig, params, SHAPE, T, type Rig } from './launcher-fixture.ts';

const BUILD_SHAPE: PrepShape = { ...SHAPE, build: { entry: '/usr/local/bin/pm', command: 'rebuild', allowFlag: '--allow=' } };
const rigs: Rig[] = [];
const intakeRig = (o: { vulndb?: boolean } = {}) => {
  const vulndb = mkdtempSync(join(tmpdir(), 'guling-vulndb-'));
  mkdirSync(join(vulndb, 'db'));
  writeFileSync(join(vulndb, 'db', 'trivy.db'), 'synthetic');
  const r = launcherRig({ hostClass: 'intake', ...(o.vulndb === false ? {} : { vulndbDir: vulndb }), prep: BUILD_SHAPE });
  rigs.push(r);
  return r;
};
const personalRig = () => {
  const r = launcherRig({ prep: BUILD_SHAPE });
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
const code = async (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof LauncherError ? `${e.code}${e.code === 'intake-failed' ? `:${e.message}` : ''}` : String(e)));
const KEY = Buffer.alloc(32, 7);
const mounts = (spec: Record<string, unknown>) => (spec.mounts as { destination: string; source: string; options?: string[] }[]).filter((m) => !['/proc', '/dev', '/sys', '/tmp'].includes(m.destination)).map((m) => `${m.destination}:${m.options?.includes('ro') ? 'ro' : 'rw'}`);
const args = (spec: Record<string, unknown>) => (spec.process as { args: string[] }).args;
const env = (spec: Record<string, unknown>) => (spec.process as { env: string[] }).env;

describe('NFR-SEC-010 入库宿主（规格 041 AC5）', () => {
  it('REQ-PLG-004 入库宿主拒绝实例操作，个人宿主拒绝入库操作', async () => {
    const r = intakeRig();
    expect((await r.launcher.handle({ rid: 1, op: 'create', params: params() })).ok).toBe(false);
    expect(await r.launcher.handle({ rid: 1, op: 'pin', tenantId: T })).toMatchObject({ ok: false, code: 'intake-host' });
    expect(await r.launcher.handle({ rid: 1, op: 'health' })).toMatchObject({ ok: true });
    const p = personalRig();
    expect(await p.launcher.handle({ rid: 1, op: 'intake-done', job: 'job-00000001' })).toMatchObject({ ok: false, code: 'not-found' });
  });

  it('REQ-PLG-004 scan 沙箱只挂载本任务的输入目录，无网络与套接字，失败只返回原因码', async () => {
    const r = intakeRig();
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from('{"format":1}'), timedOut: false });
    const out = await r.launcher.intakeScan('job-00000001', Buffer.from('synthetic archive'), [{ name: 'mrn', pattern: 'ZY\\d{8}' }], KEY);
    expect(out).toEqual({ report: { format: 1 } });
    const spec = r.aux.specs.at(-1)!.spec;
    expect(r.aux.specs.at(-1)!.id).toBe('job-00000001-is');
    expect(mounts(spec)).toEqual(['/in:ro']);
    expect(args(spec)).toEqual(['/usr/local/bin/node', '/opt/guling/intake.ts']);
    expect(env(spec)).toEqual(expect.arrayContaining(['GULING_INTAKE_DIR=/in', 'GULING_CORE_DIR=/opt/guling/core']));
    expect((spec.linux as { namespaces: { type: string }[] }).namespaces.map((n) => n.type)).toContain('network');
    expect(JSON.stringify(spec)).not.toContain('.sock');
    const job = join(r.root, 'i', 'job-00000001');
    expect(readdirSync(join(job, 'in')).toSorted()).toEqual(['archive', 'formats.json', 'path-hmac.key']);
    // Failures: a reason code line passes, anything else is `intake-crash`; timeouts and overflow have their own codes.
    r.aux.run = async () => ({ code: 2, stdout: Buffer.from('unsafe-json-key\n'), timedOut: false });
    expect(await code(r.launcher.intakeScan('job-00000002', Buffer.from('a'), [], KEY))).toBe('intake-failed:unsafe-json-key');
    r.launcher.intakeDone('job-00000002');
    r.aux.run = async () => ({ code: 1, stdout: Buffer.from('Error: secret /in/archive line 3\n    at x'), timedOut: false });
    expect(await code(r.launcher.intakeScan('job-00000003', Buffer.from('a'), [], KEY))).toBe('intake-failed:intake-crash');
    r.launcher.intakeDone('job-00000003');
    r.aux.run = async () => ({ code: null, stdout: Buffer.alloc(0), timedOut: true });
    expect(await code(r.launcher.intakeScan('job-00000004', Buffer.from('a'), [], KEY))).toBe('intake-failed:intake-timeout');
    r.launcher.intakeDone('job-00000004');
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from('{"x'), timedOut: false, overflow: true });
    expect(await code(r.launcher.intakeScan('job-00000005', Buffer.from('a'), [], KEY))).toBe('intake-failed:intake-report-invalid');
  });

  it('REQ-PLG-004 入库任务目录在任务结束后删除，同时最多两个任务', async () => {
    const r = intakeRig();
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from('{}'), timedOut: false });
    await r.launcher.intakeScan('job-0000000a', Buffer.from('a'), [], KEY);
    await r.launcher.intakeScan('job-0000000b', Buffer.from('b'), [], KEY);
    expect(await code(r.launcher.intakeScan('job-0000000c', Buffer.from('c'), [], KEY))).toBe('intake-busy');
    r.launcher.intakeDone('job-0000000a');
    expect(existsSync(join(r.root, 'i', 'job-0000000a'))).toBe(false);
    await r.launcher.intakeScan('job-0000000c', Buffer.from('c'), [], KEY);
    // A restart of the host clears every job directory.
    mkdirSync(join(r.root, 'i', 'stale-job-1'), { recursive: true });
    r.launcher.clearIntakeJobs();
    expect(readdirSync(join(r.root, 'i'))).toEqual([]);
  });

  it('NFR-SEC-010 vuln 沙箱只见 SBOM 与只读漏洞库，看不到归档', async () => {
    const r = intakeRig();
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from('{}'), timedOut: false });
    await r.launcher.intakeScan('job-0000000d', Buffer.from('a'), [], KEY);
    // The digest run (node in the same no-network sandbox kind over the read-only database), then Trivy.
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from(args(r.aux.specs.at(-1)!.spec)[1] === '-e' ? 'a'.repeat(64) : '{"Results":[]}'), timedOut: false });
    expect(await r.launcher.intakeVuln('job-0000000d', { bomFormat: 'CycloneDX' })).toEqual({ result: { Results: [] }, vulndbSha256: 'a'.repeat(64) });
    const digestSpec = r.aux.specs.at(-2)!.spec;
    expect(mounts(digestSpec)).toEqual(['/vulndb:ro']);
    // Cached by size and mtime: a second scan does not hash again.
    const before = r.aux.specs.length;
    await r.launcher.intakeVuln('job-0000000d', { bomFormat: 'CycloneDX' }).catch(() => undefined);
    expect(r.aux.specs.length - before).toBe(1);
    const spec = r.aux.specs.at(-1)!.spec;
    expect(mounts(spec)).toEqual(['/in:ro', '/vulndb:ro']);
    expect((spec.mounts as { destination: string; source: string }[]).find((m) => m.destination === '/in')!.source.endsWith('/job-0000000d/vin')).toBe(true);
    expect(args(spec)).toEqual(['/opt/trivy/trivy', 'sbom', '--offline-scan', '--skip-db-update', '--cache-dir', '/vulndb', '--format', 'json', '--quiet', '/in/sbom.json']);
    const noDb = intakeRig({ vulndb: false });
    noDb.aux.run = async () => ({ code: 0, stdout: Buffer.from('{}'), timedOut: false });
    await noDb.launcher.intakeScan('job-0000000e', Buffer.from('a'), [], KEY);
    expect(await code(noDb.launcher.intakeVuln('job-0000000e', {}))).toBe('intake-failed:vulndb-unavailable');
  });

  it('REQ-PLG-004 参考准备只经沙箱内回环视图库安装，核对沙箱只读挂载 profile 条目', async () => {
    const r = intakeRig();
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from('{}'), timedOut: false });
    await r.launcher.intakeScan('job-0000000f', Buffer.from('a'), [], KEY);
    r.aux.run = async (id) => {
      if (id.endsWith('-ir') && r.aux.specs.filter((s) => s.id.endsWith('-ir')).length === 1) {
        const pd = join(r.root, 'i', 'job-0000000f', 'prep', 'dsh-home', 'profiles', 'acp');
        mkdirSync(pd, { recursive: true });
        writeFileSync(join(pd, 'package.json'), '{}');
        return { code: 0, stdout: Buffer.from(JSON.stringify({ report: [{ run: 0, code: 0, tail: 'ok' }] })), timedOut: false };
      }
      return { code: 0, stdout: Buffer.from('rows'), timedOut: false };
    };
    const add = { entry: ENTRY, args: ['plugin', '--profile', 'acp', 'add', '@acme/root@1.0.0', '--registry=http://127.0.0.1:18082/', '--ignore-scripts'] };
    const verify = { policy: 'personal', exec: { entry: ENTRY, args: ['--profile', 'acp', '--patch', '${INSTANCE_ROOT}/profile/p.yml', '--dump-config'] }, profileFiles: [{ name: 'p.yml', content: '[]' }], profile: { generation: 1, profileDir: 'profiles/acp', entries: SHAPE.entries, present: [], homePatch: 'cordis.patch.yml' } };
    const out = await r.launcher.intakeReference('job-0000000f', [{ entry: ENTRY, args: ['--profile', 'acp', '--dump-config'] }, add], { HOME: '${INSTANCE_ROOT}/home' }, [verify]);
    expect(out).toEqual({ code: 0, tail: 'ok', verify: [{ policy: 'personal', code: 0, stdout: 'rows' }], served: [] });
    // Security review L3: the reference sandbox's input holds only the archive (no path HMAC key, no formats).
    const refIn = (r.aux.specs.filter((s) => s.id.endsWith('-ir'))[0]!.spec.mounts as { destination: string; source: string }[]).find((m) => m.destination === '/in')!.source;
    expect(readdirSync(refIn)).toEqual(['archive']);
    const [prep, ver] = r.aux.specs.filter((s) => s.id.endsWith('-ir')).map((s) => s.spec);
    expect(mounts(prep!)).toEqual(['/inst/dsh-home:rw', '/inst/home:rw', '/inst/agents-home:rw', '/in:ro']);
    expect(env(prep!)).toEqual(expect.arrayContaining(['GULING_VIEW_REGISTRY=/opt/guling/view-registry.ts']));
    expect(JSON.stringify(prep)).not.toContain('/run/up');
    expect(mounts(ver!).filter((m) => m.startsWith('/inst/dsh-home/profiles/acp/'))).toEqual(SHAPE.entries.map((e) => `/inst/dsh-home/profiles/acp/${e.name}:ro`));
    expect(mounts(ver!)).not.toContain('/in:ro');
    // A run outside the fixed shape is refused before any sandbox.
    expect(await code(r.launcher.intakeReference('job-0000000f', [{ entry: ENTRY, args: ['plugin', '--profile', 'acp', 'add', 'x@1.0.0', '--registry=https://registry.npmjs.org/', '--ignore-scripts'] }], {}, [verify]))).toBe('launch-invalid');
  });

  it('REQ-KER-011 参考准备的取得集经启动器校验形状、上限并只保留候选归档的包（规格 050）', async () => {
    const r = intakeRig();
    const pkgs = [{ name: '@acme/root', version: '1.0.0' }, { name: 'dep-a', version: '2.0.0' }];
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from(JSON.stringify({ packages: pkgs })), timedOut: false });
    await r.launcher.intakeScan('job-00000020', Buffer.from('a'), [], KEY);
    let served: unknown = [];
    r.aux.run = async (id) => (id.endsWith('-ir') ? { code: 0, stdout: Buffer.from(JSON.stringify({ report: [{ run: 0, code: 0, tail: 'ok' }], served })), timedOut: false } : { code: 0, stdout: Buffer.from('rows'), timedOut: false });
    const run = async () => (await r.launcher.intakeReference('job-00000020', [{ entry: ENTRY, args: ['--profile', 'acp', '--dump-config'] }], { HOME: '${INSTANCE_ROOT}/home' }, [])).served;
    served = [{ name: '@acme/root', version: '1.0.0' }, { name: '@acme/root', version: '1.0.0' }, { name: 'stray', version: '1.0.0' }, { name: 'dep-a', version: '9.9.9' }];
    expect(await run()).toEqual([{ name: '@acme/root', version: '1.0.0' }]);
    // Malformed entries or more than 2,000 entries (the package limit): none at all (own-package rows then count as restricted).
    served = [{ name: '@acme/root', version: '1.0.0' }, { name: 1 }];
    expect(await run()).toEqual([]);
    served = Array.from({ length: 2_001 }, () => ({ name: '@acme/root', version: '1.0.0' }));
    expect(await run()).toEqual([]);
    served = Array.from({ length: 2_000 }, () => ({ name: '@acme/root', version: '1.0.0' }));
    expect(await run()).toEqual([{ name: '@acme/root', version: '1.0.0' }]);
    served = 'x';
    expect(await run()).toEqual([]);
    served = Array.from({ length: 2_001 }, () => ({ name: '@acme/root', version: '1.0.0' }));
    expect(await run()).toEqual([]);
    served = 'x';
    expect(await run()).toEqual([]);
  });

  it('REQ-PLG-004 读取文件的任务用后即删除', async () => {
    const r = intakeRig();
    r.aux.run = async () => ({ code: 0, stdout: Buffer.from(Buffer.from('x').toString('base64')), timedOut: false });
    expect(await r.launcher.intakeReadFile('job-00000010', Buffer.from('a'), { name: '@acme/root', version: '1.0.0' }, 'index.js')).toEqual({ base64: 'eA==' });
    expect(existsSync(join(r.root, 'i', 'job-00000010'))).toBe(false);
    expect(mounts(r.aux.specs.at(-1)!.spec)).toEqual(['/in:ro']);
  });

  it('REQ-PLG-004 入库请求的形状核对：多余字段与越界值被拒', () => {
    expect(() => parseLauncherRequest({ rid: 1, op: 'intake-scan', job: 'job-00000001', archiveBase64: 'YQ==', formats: [], pathHmacKeyBase64: KEY.toString('base64'), extra: 1 })).toThrow(LauncherError);
    expect(() => parseLauncherRequest({ rid: 1, op: 'intake-scan', job: '../etc', archiveBase64: 'YQ==', formats: [], pathHmacKeyBase64: KEY.toString('base64') })).toThrow(LauncherError);
    expect(() => parseLauncherRequest({ rid: 1, op: 'intake-scan', job: 'job-00000001', archiveBase64: 'YQ==', formats: [], pathHmacKeyBase64: 'c2hvcnQ=' })).toThrow(LauncherError);
    expect(parseLauncherRequest({ rid: 1, op: 'intake-done', job: 'job-00000001' })).toEqual({ rid: 1, op: 'intake-done', job: 'job-00000001' });
  });
});

async function prepared(r: Rig) {
  await r.launcher.create(params({ stateDirs: ['dsh-home', 'home', 'agents-home'], exec: { entry: 'node', args: [ENTRY, '--profile', 'acp', '--patch', '${INSTANCE_ROOT}/profile/patch-1.yml'], env: { HOME: '${INSTANCE_ROOT}/home' } } }));
  await r.launcher.prepareSetup('pi-abc123', 1, { fetchRetries: 0 }, { tenantId: T, spaceId: params().spaceId, memberId: params().memberId, purpose: 'clinical', quotaMiB: 2048 } as never);
  r.aux.run = async () => ({ code: 0, stdout: Buffer.from('{"report":[]}'), timedOut: false });
  await r.launcher.prepare('pi-abc123', 1, [{ entry: ENTRY, args: ['--profile', 'acp', '--dump-config'] }], { HOME: '${INSTANCE_ROOT}/home' });
}

describe('NFR-SEC-010 批准构建（规格 041 AC13）', () => {
  const pk = [{ name: 'native', version: '1.0.0', integrity: `sha512-${'A'.repeat(86)}==` }, { name: '@acme/addon', version: '2.0.0', integrity: `sha512-${'B'.repeat(86)}==` }];
  const exec = { entry: '/usr/local/bin/pm', args: ['rebuild', '@acme/addon', 'native', '--allow={"@acme/addon@2.0.0":true,"native@1.0.0":true}'] };
  it('NFR-SEC-010 构建命令只接受固定形状', () => {
    expect(() => checkBuildExec(exec, BUILD_SHAPE, pk)).not.toThrow();
    expect(() => checkBuildExec({ ...exec, args: [...exec.args.slice(0, 1), 'evil', ...exec.args.slice(1)] }, BUILD_SHAPE, pk)).toThrow(LauncherError);
    expect(() => checkBuildExec({ ...exec, args: ['rebuild', 'native', '--allow={"native@1.0.0":true}'] }, BUILD_SHAPE, pk)).toThrow(LauncherError);
    expect(() => checkBuildExec({ ...exec, entry: '/bin/sh' }, BUILD_SHAPE, pk)).toThrow(LauncherError);
    expect(() => checkBuildExec(exec, SHAPE, pk)).toThrow(LauncherError);
  });

  it('REQ-KER-011 个人宿主 build 不挂载 upp/、无凭据、固定形状、300 s，构建后以常量重写自己的文件', async () => {
    const r = personalRig();
    await prepared(r);
    const home = join(r.root, 'pi-abc123', 'data', 'prep', 'g1', 'home');
    // What a build script might leave in the launcher's file: replaced, never read.
    writeFileSync(join(home, '.config', 'pnpm', 'config.yaml'), 'registry: https://evil.invalid/\n', { flag: 'w' });
    let limit = 0;
    r.aux.run = async (_id, spec) => (void (limit = (spec.process as { args: string[] }).args.length), { code: 0, stdout: Buffer.alloc(0), timedOut: false });
    const before = r.calls.fsops.length;
    expect(await r.launcher.build('pi-abc123', 1, exec, pk)).toMatchObject({ ms: expect.any(Number) });
    const spec = r.aux.specs.at(-1)!.spec;
    expect(r.aux.specs.at(-1)!.id).toBe('pi-abc123-bx');
    expect(mounts(spec)).toEqual(['/inst/dsh-home:rw', '/inst/home:rw', '/inst/agents-home:rw']);
    expect(JSON.stringify(spec)).not.toMatch(/upp|\.sock|GULING_MODEL_KEY/);
    expect(args(spec)).toEqual([exec.entry, ...exec.args]);
    expect(limit).toBe(5);
    expect((spec.process as { cwd: string }).cwd).toBe('/inst/dsh-home/profiles/acp');
    expect(r.calls.fsops.slice(before).map((c) => c.op)).toEqual(['safe-rm', 'pnpmrc']);
    expect(readFileSync(join(home, '.config', 'pnpm', 'config.yaml'), 'utf8')).toBe('fetchRetries: 0\nengineStrict: true\n');
  });

  it('REQ-KER-011 批准的构建失败即该代作废，启动器在构建后重写自己的文件', async () => {
    const r = personalRig();
    await prepared(r);
    r.aux.run = async () => ({ code: 1, stdout: Buffer.alloc(0), timedOut: false });
    const before = r.calls.fsops.length;
    expect(await code(r.launcher.build('pi-abc123', 1, exec, pk))).toBe('build-failed');
    // Rewritten from constants even when the build failed (never read).
    expect(r.calls.fsops.slice(before).map((c) => c.op)).toEqual(['safe-rm', 'pnpmrc']);
    // The generation is no longer start-eligible: a second build (or a verify promotion) needs a new preparation.
    expect(await code(r.launcher.build('pi-abc123', 1, exec, pk))).toBe('generation-not-prepared');
  });
});

describe('四种入库沙箱的隔离（AC22）', () => {
  it('NFR-SEC-010 入库沙箱没有网络且只见本归档', async () => {
    const r = intakeRig();
    const job = 'job-000000aa';
    r.aux.run = async (id) => ({ code: 0, stdout: Buffer.from(id.endsWith('-ir') ? JSON.stringify({ report: [{ run: 0, code: 0, tail: 'ok' }] }) : args(r.aux.specs.at(-1)!.spec)[1] === '-e' ? 'b'.repeat(64) : '{}'), timedOut: false });
    await r.launcher.intakeScan(job, Buffer.from('a'), [], KEY);
    await r.launcher.intakeVuln(job, { bomFormat: 'CycloneDX' }).catch(() => undefined);
    await r.launcher.intakeReference(job, [{ entry: ENTRY, args: ['--profile', 'acp', '--dump-config'] }], { HOME: '${INSTANCE_ROOT}/home' }, []).catch(() => undefined);
    await r.launcher.intakeReadFile('job-000000ab', Buffer.from('a'), { name: '@acme/root', version: '1.0.0' }, 'index.js').catch(() => undefined);
    const kinds = new Set(r.aux.specs.map((x) => x.id.slice(x.id.lastIndexOf('-') + 1)));
    expect(kinds.size).toBeGreaterThanOrEqual(4);
    for (const { id, spec } of r.aux.specs) {
      const linux = spec.linux as { namespaces: { type: string; path?: string }[] };
      // A new, empty network namespace (no path to join): no interface besides loopback, no socket mounted.
      expect(linux.namespaces.find((n) => n.type === 'network'), id).toEqual({ type: 'network' });
      expect(JSON.stringify(spec), id).not.toContain('/run/up');
      const ownJob = id.startsWith('job-000000ab') ? 'job-000000ab' : job;
      for (const m of spec.mounts as { source: string }[]) if (m.source.startsWith(r.root)) expect(m.source.startsWith(join(r.root, 'i', ownJob)), `${id} ${m.source}`).toBe(true);
    }
  });
});
