// Image check (spec 038 design 3 startup step 3, AC5): seccomp-canary gets EPERM only under the custom profile.
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { checkEnv, exec } from './helpers.ts';

const env = checkEnv();

describe('plugin-runner image: seccomp canary', () => {
  it('NFR-SEC-001 seccomp-canary 在定制清单下得到 EPERM，在默认清单下不是 EPERM', () => {
    for (const mode of [[], ['poke']]) {
      const custom = exec(env.runner, ['seccomp-canary', ...mode]);
      expect(custom.stdout.trim()).toBe('EPERM');
      expect(custom.status).toBe(0);
    }
    const status = exec(env.runner, ['grep', '-E', '^(Seccomp|NoNewPrivs|CapEff|CapBnd):', '/proc/1/status']).stdout;
    expect(status).toMatch(/Seccomp:\s+2/);
    // Same image under the moby default profile (no extra capabilities): the request is not refused by seccomp.
    const def = spawnSync('docker', ['run', '--rm', '--name', `${env.runner}-canary`, '--network', 'none', '--cap-drop', 'ALL',
      '--security-opt', `seccomp=${env.mobyProfile}`, env.image, 'seccomp-canary'], { encoding: 'utf8', timeout: 120_000 });
    expect(def.stdout.trim()).not.toBe('EPERM');
  });
});
