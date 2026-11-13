import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isKernelError } from '@guling/kernel-port';
import { buildEnv, launchLocal, resolveInside } from '../src/index.ts';

const plan = (extra: Record<string, unknown> = {}) => ({
  instanceId: 'i-test-1',
  command: process.execPath,
  args: ['-e', 'process.stdout.write(JSON.stringify({cwd:process.cwd(),home:process.env.HOME,key:process.env.GW_KEY,leak:process.env.SHOULD_NOT_LEAK??null}))'],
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

  it('starts from an empty environment plus named host secrets', () => {
    process.env.SHOULD_NOT_LEAK = 'host-secret';
    const env = buildEnv({ ...plan(), env: { HOME: '${INSTANCE_ROOT}/home' } } as never, '/r', { GW_KEY: 'k1' });
    expect(env).toEqual({ PATH: process.env.PATH, HOME: '/r/home', GW_KEY: 'k1' });
    expect(detailOf(() => buildEnv(plan() as never, '/r', {}))).toBe('missing host secret GW_KEY');
    expect(detailOf(() => buildEnv({ ...plan(), env: { RUNTIME_HOST_SECRET: 'x' } } as never, '/r', { GW_KEY: 'k' }))).toBe('env var not allowed: RUNTIME_HOST_SECRET');
  });

  it('runs the plan: files written privately, cwd is the launch dir, secrets injected, no host env leak', async () => {
    process.env.SHOULD_NOT_LEAK = 'host-secret';
    const rootDir = mkdtempSync(join(tmpdir(), 'launcher-'));
    const channel = launchLocal(plan(), { rootDir, secrets: { GW_KEY: 'k1' } });
    const text = await new Response(channel.readable).text();
    await channel.exited;
    const out = JSON.parse(text) as Record<string, string | null>;
    const root = join(rootDir, 'i-test-1');
    expect(out.cwd?.endsWith('/i-test-1/launch')).toBe(true);
    expect(out.home).toBe(`${root}/home`);
    expect(out.key).toBe('k1');
    expect(out.leak).toBeNull();
    expect(readFileSync(join(root, 'patches/0.yml'), 'utf8')).toBe('- id: x');
    expect(statSync(join(root, 'patches/0.yml')).mode & 0o777).toBe(0o600);
  });

  it('refuses commands outside the allowlist', () => {
    try {
      launchLocal(plan({ command: '/bin/sh' }), { rootDir: tmpdir(), secrets: { GW_KEY: 'k' } });
      expect.unreachable();
    } catch (error) {
      expect(isKernelError(error, 'launch-failed')).toBe(true);
    }
  });
});
