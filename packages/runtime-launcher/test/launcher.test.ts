import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LaunchPlan } from '@guling/kernel-port';
import { buildEnv, checkArgs, launchLocal, relaunchLocal, resolveInside } from '../src/index.ts';

const ENTRY_DIR = mkdtempSync(join(tmpdir(), 'launcher-entry-'));
const ENTRY = join(ENTRY_DIR, 'entry.mjs');
writeFileSync(
  ENTRY,
  "process.stdout.write(JSON.stringify({cwd:process.cwd(),home:process.env.HOME,key:process.env.GW_KEY,leak:process.env.SHOULD_NOT_LEAK??null,argv:process.argv.slice(2)}))",
);
const policy = { allowedCommands: [process.execPath], allowedEntries: [ENTRY], allowedFlags: ['--patch'] };

const plan = (extra: Record<string, unknown> = {}) => ({
  instanceId: `i-test-${Math.random().toString(36).slice(2, 8)}`,
  command: process.execPath,
  args: [ENTRY, '--patch', '${INSTANCE_ROOT}/patches/0.yml'],
  env: { HOME: '${INSTANCE_ROOT}/home' },
  files: [{ path: 'patches/0.yml', content: '- id: x' }],
  launchDir: 'launch',
  dirs: ['home'],
  secretEnv: ['GW_KEY'],
  ...extra,
});

const withSecrets = (instanceSecrets: Record<string, string>, extra: Record<string, unknown> = {}) => ({ ...plan({ secretEnv: Object.keys(instanceSecrets), ...extra }), instanceSecrets }) as never;

function detailOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { detail?: string }).detail;
  }
  return undefined;
}

describe('REQ-KER-008 与内核无关的启动器', () => {
  it('refuses paths that escape the root', () => {
    expect(() => resolveInside('/a/b', '../c')).toThrow();
    expect(resolveInside('/a/b', 'c/d')).toBe('/a/b/c/d');
  });

  it('starts from an empty environment plus named host secrets; NODE_OPTIONS is not allowed', () => {
    process.env.SHOULD_NOT_LEAK = 'host-secret';
    const env = buildEnv(plan() as never, '/r', { GW_KEY: 'k1' });
    expect(env).toEqual({ PATH: process.env.PATH, HOME: '/r/home', GW_KEY: 'k1' });
    expect(detailOf(() => buildEnv(plan() as never, '/r', {}))).toBe('missing host secret GW_KEY');
    expect(detailOf(() => buildEnv({ ...plan(), env: { NODE_OPTIONS: '--require x' } } as never, '/r', { GW_KEY: 'k' }))).toBe('env var not allowed: NODE_OPTIONS');
  });

  it('REQ-MOD-001 instance secrets: only names the host allows, never shadowing env or host secrets, no fallback (spec 013 AC2)', () => {
    expect(buildEnv(withSecrets({ GW_KEY: 'glm_i-1.abc' }), '/r', {}, undefined, ['GW_KEY'])).toMatchObject({ GW_KEY: 'glm_i-1.abc' });
    // Not on the host's list: refused (a plan could otherwise set NODE_OPTIONS, LD_PRELOAD…).
    expect(detailOf(() => buildEnv(withSecrets({ NODE_OPTIONS: 'x' }), '/r', {}, undefined, ['GW_KEY']))).toBe('instance secret not allowed: NODE_OPTIONS');
    expect(detailOf(() => buildEnv(withSecrets({ HOME: 'x' }), '/r', {}, undefined, ['HOME']))).toBe('instance secret shadows an environment variable: HOME');
    expect(detailOf(() => buildEnv(withSecrets({ PATH: 'x' }), '/r', {}, undefined, ['PATH']))).toBe('instance secret shadows an environment variable: PATH');
    expect(detailOf(() => buildEnv(withSecrets({ GW_KEY: 'x' }), '/r', { GW_KEY: 'host' }, undefined, ['GW_KEY']))).toBe('instance secret shadows a host secret: GW_KEY');
    // A listed name never falls back to a (stale, shared) host secret.
    expect(detailOf(() => buildEnv(plan() as never, '/r', { GW_KEY: 'shared' }, undefined, ['GW_KEY']))).toBe('missing instance secret GW_KEY');
  });

  it('only allows the configured entry script and flags (no -e, --require, --import, --inspect)', () => {
    expect(() => checkArgs([ENTRY, '--patch', 'x'], policy)).not.toThrow();
    expect(detailOf(() => checkArgs(['-e', 'evil()'], policy))).toBe('entry script not allowed: -e');
    expect(detailOf(() => checkArgs([ENTRY, '--require', 'x'], policy))).toBe('flag not allowed: --require');
    expect(detailOf(() => checkArgs(['--inspect=0.0.0.0', ENTRY], policy))).toBe('entry script not allowed: --inspect=0.0.0.0');
  });

  it('refuses ${INSTANCE_ROOT} values that escape the root or are not prefixes', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'launcher-'));
    expect(detailOf(() => launchLocal(plan({ args: [ENTRY, '--patch', '${INSTANCE_ROOT}/../other/x'] }), { rootDir, secrets: { GW_KEY: 'k' }, ...policy }))).toMatch(/escapes instance root/);
    expect(detailOf(() => launchLocal(plan({ env: { HOME: '/etc/${INSTANCE_ROOT}' } }), { rootDir, secrets: { GW_KEY: 'k' }, ...policy }))).toMatch(/must prefix/);
  });

  it('refuses to reuse an existing instance directory and to write into the launch directory', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'launcher-'));
    const p = plan();
    mkdirSync(join(rootDir, p.instanceId));
    expect(detailOf(() => launchLocal(p, { rootDir, secrets: { GW_KEY: 'k' }, ...policy }))).toMatch(/already exists/);
    expect(detailOf(() => launchLocal(plan({ files: [{ path: 'launch/.env', content: 'X=1' }] }), { rootDir, secrets: { GW_KEY: 'k' }, ...policy }))).toMatch(/launch directory/);
  });

  it('runs the plan: files written privately, cwd is the launch dir, secrets injected, no host env leak', async () => {
    process.env.SHOULD_NOT_LEAK = 'host-secret';
    const rootDir = mkdtempSync(join(tmpdir(), 'launcher-'));
    const p = plan();
    const channel = launchLocal(p, { rootDir, secrets: { GW_KEY: 'k1' }, ...policy });
    const text = await new Response(channel.readable).text();
    await channel.exited;
    const out = JSON.parse(text) as { cwd: string; home: string; key: string; leak: string | null; argv: string[] };
    const root = join(rootDir, p.instanceId);
    expect(out.cwd.endsWith(`/${p.instanceId}/launch`)).toBe(true);
    expect(out.home).toBe(`${root}/home`);
    expect(out.key).toBe('k1');
    expect(out.leak).toBeNull();
    expect(out.argv).toEqual(['--patch', `${root}/patches/0.yml`]);
    expect(readFileSync(join(root, 'patches/0.yml'), 'utf8')).toBe('- id: x');
    expect(statSync(join(root, 'patches/0.yml')).mode & 0o777).toBe(0o600);
  });

  it('refuses commands outside the allowlist', () => {
    expect(detailOf(() => launchLocal(plan({ command: '/bin/sh' }), { rootDir: tmpdir(), secrets: { GW_KEY: 'k' }, ...policy }))).toBe('command not allowed: /bin/sh');
  });
});

const statePlan = () => plan({ dirs: ['home', 'state'], stateDirs: ['state'] });
const bad = (extra: Record<string, unknown>) => () => LaunchPlan.parse(plan(extra));

describe('REQ-SES-002 原地重启（规格 009 AC1，ADR-0017）', () => {

  it('keeps only the state directories, rebuilds everything else and starts the plan again', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'launcher-'));
    const p = statePlan();
    const first = launchLocal(p, { rootDir, secrets: { GW_KEY: 'k1' }, ...policy });
    await first.exited;
    const root = join(rootDir, p.instanceId);
    // What the previous process left behind: kernel state, plus things that must not survive.
    writeFileSync(join(root, 'state', 'session.json'), 'kept');
    writeFileSync(join(root, 'home', 'planted'), 'x');
    writeFileSync(join(root, 'launch', '.env'), 'X=1');
    writeFileSync(join(root, 'patches', '0.yml'), 'tampered');
    writeFileSync(join(root, 'stray'), 'x');
    const again = relaunchLocal(p, { rootDir, secrets: { GW_KEY: 'k2' }, ...policy });
    const out = JSON.parse(await new Response(again.readable).text()) as { key: string };
    await again.exited;
    expect(out.key).toBe('k2');
    expect(readFileSync(join(root, 'state', 'session.json'), 'utf8')).toBe('kept');
    expect(readFileSync(join(root, 'patches', '0.yml'), 'utf8')).toBe('- id: x');
    expect(readdirSync(join(root, 'home'))).toEqual([]);
    expect(readdirSync(join(root, 'launch'))).toEqual([]);
    expect(readdirSync(root).toSorted()).toEqual(['home', 'launch', 'patches', 'state']);
  });

  it('refuses a missing instance root, and a state directory that is a symlink or not a directory', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'launcher-'));
    const opts = { rootDir, secrets: { GW_KEY: 'k' }, ...policy };
    expect(detailOf(() => relaunchLocal(statePlan(), opts))).toMatch(/does not exist/);
    const p = statePlan();
    await launchLocal(p, opts).exited;
    const root = join(rootDir, p.instanceId);
    rmSync(join(root, 'state'), { recursive: true });
    symlinkSync(tmpdir(), join(root, 'state'));
    expect(detailOf(() => relaunchLocal(p, opts))).toMatch(/state directory/);
    unlinkSync(join(root, 'state'));
    writeFileSync(join(root, 'state'), 'file');
    expect(detailOf(() => relaunchLocal(p, opts))).toMatch(/state directory/);
    expect(readFileSync(join(root, 'state'), 'utf8')).toBe('file'); // nothing deleted on refusal
  });

  it('creates a missing state directory empty (the kernel then cannot resume)', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'launcher-'));
    const opts = { rootDir, secrets: { GW_KEY: 'k' }, ...policy };
    const p = statePlan();
    await launchLocal(p, opts).exited;
    rmSync(join(rootDir, p.instanceId, 'state'), { recursive: true });
    await relaunchLocal(p, opts).exited;
    expect(readdirSync(join(rootDir, p.instanceId, 'state'))).toEqual([]);
  });

  it('plans validate state directories: single segment, listed in dirs, apart from launch dir and files', () => {
    expect(bad({ dirs: ['home', 'a/b'], stateDirs: ['a/b'] })).toThrow(/single path segment/);
    expect(bad({ stateDirs: ['state'] })).toThrow(/listed in dirs/);
    expect(bad({ dirs: ['home', 'launch'], stateDirs: ['launch'] })).toThrow(/launch directory/);
    expect(bad({ dirs: ['home', 'patches'], stateDirs: ['patches'] })).toThrow(/plan files/);
    expect(LaunchPlan.parse(statePlan()).stateDirs).toEqual(['state']);
  });
});

describe('REQ-SES-002 状态目录不能被路径写法绕过（规格 009 安全审查 M2）', () => {
  it('plans reject . and empty segments, and dirs nested in a state dir', () => {
    expect(bad({ launchDir: './state/x', dirs: ['home', 'state'], stateDirs: ['state'] })).toThrow(/segments/);
    expect(bad({ files: [{ path: './state/f', content: 'x' }], dirs: ['home', 'state'], stateDirs: ['state'] })).toThrow(/segments/);
    expect(bad({ dirs: ['home', 'state', 'state/sub'], stateDirs: ['state'] })).toThrow(/other plan dirs/);
    expect(bad({ dirs: ['.'], stateDirs: ['.'] })).toThrow(/segments/);
    expect(bad({ launchDir: 'a//b' })).toThrow(/segments/);
  });

  it('relaunch never writes through a symlink planted inside a state dir', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'launcher-'));
    const opts = { rootDir, secrets: { GW_KEY: 'k' }, ...policy };
    const p = plan({ dirs: ['home', 'state'], stateDirs: ['state'] });
    await launchLocal(p, opts).exited;
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    symlinkSync(outside, join(rootDir, p.instanceId, 'state', 'sub'));
    await relaunchLocal(p, opts).exited;
    expect(readdirSync(outside)).toEqual([]); // the host created nothing through the planted link
  });
});
