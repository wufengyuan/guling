// Spec 038 T010: the plugin runner key directory (0700, owned by the caller, files never group / other writable).
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { checkKeyDir, ensurePluginRunnerKeys, keyDirOf, KeyDirError, PLUGIN_RUNNER_IDS, SUPERVISED_IDS } from '../src/plugin-runner-keys.ts';

const ROOT = join(import.meta.dirname, '../../..');
const scratch = mkdtempSync(join(ROOT, '.tmp', 'plugin-keys-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('plugin runner keys (spec 038 T010)', () => {
  it('NFR-SEC-001 密钥目录权限不符即拒绝', () => {
    const composeDir = join(scratch, 'a');
    const keys = ensurePluginRunnerKeys(composeDir);
    expect(Object.keys(keys.control)).toEqual([...PLUGIN_RUNNER_IDS, 'data-runner-t1', 'data-runner-t2']);
    expect(Object.keys(keys.supervisor)).toEqual([...SUPERVISED_IDS]);
    // All keys differ; a second run keeps them.
    expect(new Set([...Object.values(keys.control), ...Object.values(keys.supervisor)]).size).toBe(PLUGIN_RUNNER_IDS.length + 2 + SUPERVISED_IDS.length);
    expect(ensurePluginRunnerKeys(composeDir)).toEqual(keys);
    const dir = keyDirOf(composeDir);
    chmodSync(dir, 0o755);
    expect(() => checkKeyDir(dir)).toThrow(KeyDirError);
    chmodSync(dir, 0o700);
    // Another owner (simulated by expecting a different uid).
    expect(() => checkKeyDir(dir, (process.getuid?.() ?? 0) + 1)).toThrow(/属主/);
    const file = join(dir, 'plugin-runner-t1.key');
    chmodSync(file, 0o666);
    expect(() => checkKeyDir(dir)).toThrow(/可写/);
    chmodSync(file, 0o444);
    rmSync(file);
    symlinkSync(join(dir, 'plugin-runner-t2.key'), file);
    expect(() => checkKeyDir(dir)).toThrow(/普通文件/);
    rmSync(file);
    writeFileSync(file, 'short', { mode: 0o444 });
    expect(() => checkKeyDir(dir)).toThrow(/长度/);
  });

  it('NFR-SEC-001 密钥目录被 .gitignore 忽略', () => {
    const ignored = execFileSync('git', ['check-ignore', '-q', '--no-index', 'deploy/compose/.generated/plugin-runner/plugin-runner-t1.key'], { cwd: ROOT, stdio: 'ignore' });
    expect(ignored).toBeDefined();
  });
});
