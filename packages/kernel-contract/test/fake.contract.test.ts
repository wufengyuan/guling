import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchLocal, relaunchLocal } from '@guling/runtime-launcher';
import { FakeKernelAdapter, runContractSuite } from '../src/index.ts';

const policy = (plan: { args: string[] }) => ({ allowedEntries: [plan.args[0]!], allowedEnv: ['HOME'], allowedInstanceSecrets: ['GULING_MODEL_KEY'] });

runContractSuite('fake', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-fake-instances-'));
  return {
    adapter: new FakeKernelAdapter(),
    launch: (plan, secrets) => launchLocal(plan, { rootDir, secrets, ...policy(plan) }),
    forbiddenToolNames: ['bash', 'read', 'write'],
    crash: (_id, channel) => channel.kill(), // local kill ends the process and keeps the directory
    relaunch: (plan, secrets) => relaunchLocal(plan, { rootDir, secrets, ...policy(plan) }),
  };
});
