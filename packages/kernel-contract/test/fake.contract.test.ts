import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchLocal } from '@guling/runtime-launcher';
import { FakeKernelAdapter, runContractSuite } from '../src/index.ts';

runContractSuite('fake', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-fake-instances-'));
  return {
    adapter: new FakeKernelAdapter(),
    launch: (plan, secrets) => launchLocal(plan, { rootDir, secrets, allowedEntries: [plan.args[0]!], allowedEnv: ['HOME'] }),
    forbiddenToolNames: ['bash', 'read', 'write'],
  };
});
