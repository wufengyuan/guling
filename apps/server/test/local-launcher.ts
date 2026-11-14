// Local runtime launcher for server isolation tests: the fake kernel's placeholder processes run on this
// machine; in-place restarts keep the plan's state dirs (spec 009) like runtime-host does.
import type { RuntimeLauncher } from '@guling/core';
import type { LaunchPlan, StdioChannel } from '@guling/kernel-port';
import { launchLocal, relaunchLocal } from '@guling/runtime-launcher';

export function localTestLauncher(rootDir: string, secrets: Record<string, string> = { K: 'k' }): RuntimeLauncher & { channels: Map<string, StdioChannel> } {
  const channels = new Map<string, StdioChannel>();
  // Like the compose runtime-host: the model credential comes per instance in the plan (spec 013), never from the host.
  const options = (plan: LaunchPlan) => ({ rootDir, secrets, allowedEntries: [plan.args[0]!], allowedEnv: ['HOME'], allowedInstanceSecrets: ['GULING_MODEL_KEY'] });
  return {
    channels,
    async launch(_host, plan) {
      const c = launchLocal(plan, options(plan));
      channels.set(plan.instanceId, c);
      return c;
    },
    async relaunch(_host, instanceId, plan) {
      // Like runtime-host: stop a still-running process first.
      await channels.get(instanceId)?.kill();
      const c = relaunchLocal(plan, options(plan));
      channels.set(instanceId, c);
      return c;
    },
    async remove(_host, instanceId) {
      await channels.get(instanceId)?.kill();
      channels.delete(instanceId);
    },
    async list() {
      return [...channels.keys()];
    },
  };
}
