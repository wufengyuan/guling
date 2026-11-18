import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchLocal, relaunchLocal } from '@guling/runtime-launcher';
import { FakeKernelAdapter, runContractSuite } from '../src/index.ts';

const policy = (plan: { args: string[] }) => ({ allowedEntries: [plan.args[0]!], allowedFlags: ['--patch'], allowedEnv: ['HOME'], allowedInstanceSecrets: ['GULING_MODEL_KEY'] });

runContractSuite('fake', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-fake-instances-'));
  const done = new Set<string>();
  return {
    adapter: new FakeKernelAdapter({ personal: true, onNativeWrite: (p) => void done.add(p) }),
    launch: (plan, secrets) => launchLocal(plan, { rootDir, secrets, ...policy(plan) }),
    forbiddenToolNames: ['bash', 'read', 'write'],
    crash: (_id, channel) => channel.kill(), // local kill ends the process and keeps the directory
    relaunch: (plan, secrets) => relaunchLocal(plan, { rootDir, secrets, ...policy(plan) }),
    // The fake kernel's native `fake_write` asks first; it took effect when the scripted model saw its result.
    nativePermission: {
      newTarget: () => `/outside/${randomUUID()}`,
      prompt: (target) => `[[call:fake_write ${JSON.stringify({ path: target })}]]`,
      done: (target) => done.has(target),
    },
  };
});
