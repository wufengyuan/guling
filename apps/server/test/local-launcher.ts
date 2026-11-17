// Local runtime launcher for server isolation tests: the fake kernel's placeholder processes run on this
// machine; in-place restarts keep the plan's state dirs (spec 009) like runtime-host does.
import type { RuntimeLauncher, SupervisorClient, Verdict } from '@guling/core';

/**
 * Spec 038 design 8: a stand-in for runtime-dsh-np and its supervisor. `recycle` (POST /host/recycle) is refused while
 * the host has instances; otherwise the supervisor observes a new host instance id with only baseline processes.
 */
export function localNonprod(launcher: RuntimeLauncher, opts: { host?: string; toolBusUrl: string; modelGatewayUrl: string }) {
  const host = opts.host ?? 'local-np';
  let instance = 1;
  const supervisor: SupervisorClient = {
    verify: async (): Promise<Verdict> => ({ clean: true, processCount: 1, residualCgroups: 0, callsDirEmpty: true, runscStateEmpty: true, limitsMatch: true, runnerInstance: String(instance), observedAt: new Date().toISOString() }),
  };
  launcher.recycle = async (h) => {
    if (h !== host) throw new Error('recycle is only for the nonprod host');
    if ((await launcher.list(h)).length > 0) throw new Error('409 instances-running');
    instance++;
  };
  return { hosts: { '1.0.0': host }, hostSecret: 'n'.repeat(16), modelGatewayUrl: opts.modelGatewayUrl, toolBusUrl: opts.toolBusUrl, supervisor };
}
import type { LaunchPlan, StdioChannel } from '@guling/kernel-port';
import { launchLocal, relaunchLocal } from '@guling/runtime-launcher';

export function localTestLauncher(rootDir: string, secrets: Record<string, string> = { K: 'k' }): RuntimeLauncher & { channels: Map<string, StdioChannel> } {
  const channels = new Map<string, StdioChannel>();
  const hostOf = new Map<string, string>();
  // Like the compose runtime-host: the model credential comes per instance in the plan (spec 013), never from the host.
  const options = (plan: LaunchPlan) => ({ rootDir, secrets, allowedEntries: [plan.args[0]!], allowedEnv: ['HOME'], allowedInstanceSecrets: ['GULING_MODEL_KEY'] });
  return {
    channels,
    async launch(host, plan) {
      const c = launchLocal(plan, options(plan));
      channels.set(plan.instanceId, c);
      hostOf.set(plan.instanceId, host);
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
      hostOf.delete(instanceId);
    },
    async list(host) {
      // Instances of the given host only (the nonprod stand-in shares this launcher).
      return [...channels.keys()].filter((id) => (hostOf.get(id) ?? host) === host);
    },
  };
}
