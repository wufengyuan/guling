import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildEnv, checkArgs, launchLocal, resolveInside } from '../src/index.ts';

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
