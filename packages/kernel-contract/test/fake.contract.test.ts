import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { executorModelRouting, KernelProfile, missingCapabilities, withInstanceSecrets } from '@guling/kernel-port';
import { launchLocal, relaunchLocal } from '@guling/runtime-launcher';
import { startSimModel } from '@guling/sim-model';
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

// Spec 024 AC18: a fake kernel declaring `perSessionModel: false` still starts (the capability is no longer required) and
// runs executors in the "全域内" form (the pool instance's default model).
describe('REQ-KER-003 退化能力：perSessionModel 为假的假内核', () => {
  it('REQ-KER-003 perSessionModel 为假的假内核可以启动且 executorModelRouting 为 shared', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'guling-fake-shared-'));
    const adapter = new FakeKernelAdapter({ perSessionModel: false });
    expect(missingCapabilities(adapter.capabilities)).toEqual([]);
    expect(executorModelRouting(adapter.capabilities)).toBe('shared');
    const sim = await startSimModel({ models: ['sim-executor'] });
    try {
      const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-executor' }], defaultModel: 'sim-executor' } });
      const plan = withInstanceSecrets(adapter.plan({ instanceId: 'fake-shared-1', profile }), { GULING_MODEL_KEY: 'glm_fake-shared-1.k' });
      const driver = await adapter.connect(launchLocal(plan, { rootDir, secrets: {}, ...policy(plan) }), profile);
      const s = await driver.openSession({ workingDirectory: rootDir, toolMounts: [] });
      expect((await driver.prompt(s.sessionId, '[[say:shared-ok]]')).stopReason).toBe('end_turn');
      expect(new Set(sim.requests.map((r) => r.body.model))).toEqual(new Set(['sim-executor']));
      await driver.shutdown();
    } finally {
      await sim.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
