// Local runtime launcher for server isolation tests: the fake kernel's placeholder processes run on this
// machine; in-place restarts keep the plan's state dirs (spec 009) like runtime-host does.
import { generateKeyPairSync } from 'node:crypto';
import { PersonalHostError, type PersonalHosts, type PersonalLaunchSpec, type RuntimeLauncher, type SupervisorClient, type Verdict } from '@guling/core';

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

const toPlan = (spec: PersonalLaunchSpec): LaunchPlan => ({
  instanceId: spec.instanceId, command: spec.exec.entry, args: spec.exec.args, env: {}, files: [], launchDir: 'launch',
  secretEnv: Object.keys(spec.instanceSecrets), instanceSecrets: spec.instanceSecrets, dirs: ['home', 'state'], stateDirs: ['state'],
} as unknown as LaunchPlan);

/**
 * Spec 039: a stand-in for personal runtime hosts and their supervisors (no sandbox in the test runner): pins once per
 * host start, refuses to pin or recycle a non-empty host, keeps data on `remove(keepData)` and launches the fake
 * kernel's placeholder process locally from the typed launch parameters.
 */
export function localPersonalHosts(rootDir: string, hostIds: readonly string[] = ['ptest-1', 'ptest-2']): PersonalHosts & { calls: string[]; data: Map<string, { host: string; retained: boolean }>; budgetFull: Set<string> } {
  const launcher = localTestLauncher(rootDir);
  const pins = new Map<string, string>();
  const boots = new Map(hostIds.map((h) => [h, 1]));
  const keys = new Map(hostIds.map((h) => [h, generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()]));
  const data = new Map<string, { host: string; retained: boolean }>();
  const calls: string[] = [];
  const budgetFull = new Set<string>();
  const on = (h: string) => [...data.values()].filter((d) => d.host === h).length;
  return {
    calls,
    data,
    budgetFull,
    hosts: () => hostIds.map((hostId) => ({ hostId, kernelVersion: '1.0.0' })),
    health: async (h) => ({ sandbox: 'available', form: 'dev', checks: { userns: false, yama: false, nsdelegate: false }, draining: false, pinnedTenant: pins.get(h) ?? null, stampKeyId: `kid-${h}-${boots.get(h)}`, stampPublicKey: keys.get(h)!, instances: on(h) }),
    pin: async (h, tenantId) => {
      if (pins.has(h)) throw new PersonalHostError('conflict', 'already-pinned', 'already-pinned');
      if (on(h) > 0) throw new PersonalHostError('conflict', 'host-not-empty', 'host-not-empty');
      pins.set(h, tenantId);
      calls.push(`pin ${h}`);
      return { stampKeyId: `kid-${h}-${boots.get(h)}`, stampPublicKey: keys.get(h)! };
    },
    recycle: async (h) => {
      if (on(h) > 0) throw new PersonalHostError('conflict', 'instances-running', 'instances-running');
      pins.delete(h);
      boots.set(h, boots.get(h)! + 1);
      keys.set(h, generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString());
      calls.push(`recycle ${h}`);
    },
    launch: async (h, spec) => {
      if (pins.get(h) !== spec.tenantId) throw new PersonalHostError('conflict', 'host-pinned-elsewhere', 'host-pinned-elsewhere');
      if (budgetFull.has(h) && data.get(spec.instanceId) === undefined) throw new PersonalHostError('budget', 'data-budget-exceeded');
      calls.push(`launch ${spec.instanceId} ${spec.purpose}`);
      const retained = data.get(spec.instanceId)?.retained === true;
      data.set(spec.instanceId, { host: h, retained: false });
      // Retained data: the instance directory still exists (like the host's data tmpfs).
      return retained ? launcher.relaunch(h, spec.instanceId, toPlan(spec)) : launcher.launch(h, toPlan(spec));
    },
    restart: async (h, id, spec) => {
      calls.push(`restart ${id}`);
      const plan = spec === undefined ? undefined : toPlan(spec);
      if (plan === undefined) throw new PersonalHostError('invalid', 'the stand-in needs the launch parameters');
      return launcher.relaunch(h, id, plan);
    },
    remove: async (h, id, keepData) => {
      calls.push(`remove ${id} keep=${keepData}`);
      await launcher.remove(h, id);
      if (keepData && data.has(id)) data.set(id, { host: h, retained: true });
      else data.delete(id);
    },
    removeRetained: async (h, id) => {
      const d = data.get(id);
      if (d !== undefined && !d.retained) throw new PersonalHostError('conflict', '409 instance-running', 'instance-running');
      calls.push(`remove ${id} keep=false`);
      await launcher.remove(h, id);
      data.delete(id);
    },
    instructions: async (_h, id, files) => void calls.push(`instructions ${id} ${files.length}`),
    supervisor: async (h) => ({ instance: String(boots.get(h)), clean: true }),
    list: async (h) => [...data.entries()].filter(([, d]) => d.host === h).map(([instanceId, d]) => ({ instanceId, dataRetained: d.retained, ...(d.retained ? {} : { memoryCurrentBytes: 1234 }), dataUsedBytes: 4096 })),
  };
}
