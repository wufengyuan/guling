// Local runtime launcher for server isolation tests: the fake kernel's placeholder processes run on this
// machine; in-place restarts keep the plan's state dirs (spec 009) like runtime-host does.
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PersonalHostError, type PersonalHosts, type PersonalLaunchSpec, type RuntimeLauncher, type SupervisorClient, type Verdict } from '@guling/core';
import type { CompositionPolicy, KernelRow } from '@guling/kernel-port';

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
/**
 * Spec 024 AC21 / AC33: a stand-in for runtime-dsh-exec and its supervisor — tenant-pinned like the nonprod stand-in,
 * with the executor working directories under `root` (the fixed AGENTS.md and the root marker only).
 */
export function localExecutor(launcher: RuntimeLauncher, opts: { root: string; host?: string }) {
  const host = opts.host ?? 'local-exec';
  let instance = 1;
  const supervisor: SupervisorClient = {
    verify: async (): Promise<Verdict> => ({ clean: true, processCount: 1, residualCgroups: 0, callsDirEmpty: true, runscStateEmpty: true, limitsMatch: true, runnerInstance: String(instance), observedAt: new Date().toISOString() }),
  };
  const previous = launcher.recycle;
  launcher.recycle = async (h) => {
    if (h !== host) {
      if (previous === undefined) throw new Error('recycle is only for pinned hosts');
      return previous(h);
    }
    if ((await launcher.list(h)).length > 0) throw new Error('409 instances-running');
    instance++;
  };
  const written: { tenantId: string; executorId: string; instructions: string }[] = [];
  launcher.executorWork = {
    async prepare(h, tenantId, executorId, input) {
      if (h !== host) throw new Error('executor work only on the executor host');
      const dir = join(opts.root, tenantId, executorId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, input.rootMarker), '');
      writeFileSync(join(dir, 'AGENTS.md'), input.instructions);
      written.push({ tenantId, executorId, instructions: input.instructions });
      return dir;
    },
    async remove(_h, tenantId, executorId) {
      rmSync(join(opts.root, tenantId, executorId), { recursive: true, force: true });
    },
    async purge() {
      return 0;
    },
  };
  return { hosts: { '1.0.0': host }, hostSecret: 'e'.repeat(16), supervisor, written };
}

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
  instanceId: spec.instanceId, command: spec.exec.entry, args: spec.exec.args.filter((x, i, all) => !x.startsWith('${INSTANCE_ROOT}') && !(x === '--patch' && all[i + 1]?.startsWith('${INSTANCE_ROOT}'))).concat(spec.profile !== undefined || spec.exec.args.includes('--patch') ? ['fake-personal'] : []), env: {}, files: [], launchDir: 'launch',
  secretEnv: Object.keys(spec.instanceSecrets), instanceSecrets: spec.instanceSecrets, dirs: ['home', 'state'], stateDirs: ['state'],
} as unknown as LaunchPlan);

/**
 * Spec 039: a stand-in for personal runtime hosts and their supervisors (no sandbox in the test runner): pins once per
 * host start, refuses to pin or recycle a non-empty host, keeps data on `remove(keepData)` and launches the fake
 * kernel's placeholder process locally from the typed launch parameters.
 */
/**
 * Spec 040: the stand-in's preparation behaviour. `add` runs are "installed" into the generation (served = the package
 * itself); verify answers the fake kernel's base rows plus `fx-<package>` per installed package (override `verifyRows`).
 */
export interface StandInPreparation {
  baseRows: (policy: CompositionPolicy) => KernelRow[];
  verifyRows?: (instanceId: string, generation: number, installed: string[]) => KernelRow[] | undefined;
  prepareExit?: (instanceId: string, generation: number) => number;
  /** `index-skills` result per instance. */
  skills?: (instanceId: string) => { name: string; description: string; source: 'workspace' | 'personal' }[];
  /** Records of every workspace op (instance, op, cwd). */
  ops: string[];
  /** Spec 042: the `read-skill` answer per instance (throw to fail like the host). */
  readSkill?: (instanceId: string, cwd: string, name: string) => unknown;
  /** Spec 044: further rows a package contributes (its MCP client rows), reported like the reference preparation. */
  packageRows?: (packageName: string) => KernelRow[];
}
/** Spec 042: the member-disabled rows the fake kernel wrote into its policy patch (verify reports them disabled). */
const disabledOf = (files: { name: string; content: string }[]): Set<string> => {
  for (const f of files) {
    try {
      const v = JSON.parse(f.content) as { memberDisabledRows?: string[]; dataDisabledRows?: string[] };
      // Spec 044: data rows are disabled in the same last layer.
      if (Array.isArray(v.memberDisabledRows) || Array.isArray(v.dataDisabledRows)) return new Set([...(v.memberDisabledRows ?? []), ...(v.dataDisabledRows ?? [])]);
    } catch {
      // not a JSON patch
    }
  }
  return new Set();
};

const policyOf = (files: { name: string; content: string }[]) => (files.some((f) => f.content.includes('"policy":"authoring"')) ? 'authoring' : files.some((f) => f.content.includes('fake-local-tools-off')) ? 'personal-no-local-tools' : 'personal') as CompositionPolicy;

export function localPersonalHosts(rootDir: string, hostIds: readonly string[] = ['ptest-1', 'ptest-2'], prep?: StandInPreparation, o: { nonprod?: readonly string[] } = {}): PersonalHosts & { packs: Map<string, Awaited<ReturnType<NonNullable<PersonalHosts['authoringPack']>>>>; pluginDirs: { path: string; name: string; version: string }[]; calls: string[]; data: Map<string, { host: string; retained: boolean }>; budgetFull: Set<string>; generations: Map<string, { generation: number; installed: string[] }[]>; launches: { instanceId: string; presets: string[]; files: string[]; profileGeneration: number | undefined }[]; instructionPaths: string[]; root: string; prepareBudgetFull: Set<string>; forms: Map<string, string> } {
  const launcher = localTestLauncher(rootDir);
  const pins = new Map<string, string>();
  const boots = new Map(hostIds.map((h) => [h, 1]));
  const keys = new Map(hostIds.map((h) => [h, generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()]));
  const data = new Map<string, { host: string; retained: boolean }>();
  const calls: string[] = [];
  const budgetFull = new Set<string>();
  const on = (h: string) => [...data.values()].filter((d) => d.host === h).length;
  const generations = new Map<string, { generation: number; installed: string[] }[]>();
  /** Hosts whose data budget is full for a first preparation until another instance's data is dropped. */
  const prepareBudgetFull = new Set<string>();
  /** Host form override (default `dev`). */
  const forms = new Map<string, string>();
  const launches: { instanceId: string; presets: string[]; files: string[]; profileGeneration: number | undefined }[] = [];
  const packs = new Map<string, Awaited<ReturnType<NonNullable<PersonalHosts['authoringPack']>>>>();
  const pluginDirs: { path: string; name: string; version: string }[] = [];
  const instructionPaths: string[] = [];
  const preparation: Partial<PersonalHosts> = prep === undefined ? {} : {
    prepare: async (h, id, r) => {
      // The first preparation allocates the instance data (spec 040): a full host refuses it like a launch would.
      if (prepareBudgetFull.has(h) && !data.has(id)) throw new PersonalHostError('budget', 'data-budget-exceeded');
      calls.push(`prepare ${id} g${r.generation}`);
      const installed = r.runs.filter((x) => x.args[0] === 'add').map((x) => x.args[1]!);
      const list = generations.get(id) ?? [];
      generations.set(id, [...list.filter((g) => g.generation !== r.generation), { generation: r.generation, installed }]);
      const exit = prep.prepareExit?.(id, r.generation) ?? 0;
      const served = installed.map((spec) => ({ name: spec.slice(0, spec.lastIndexOf('@')), version: spec.slice(spec.lastIndexOf('@') + 1) }));
      return { exit, ms: 3, served, present: ['package.json', 'node_modules'], report: '' };
    },
    verify: async (_h, id, r) => {
      calls.push(`verify ${id} g${r.generation}`);
      const installed = generations.get(id)?.find((g) => g.generation === r.generation)?.installed ?? [];
      const off = disabledOf(r.profileFiles);
      const rows = prep.verifyRows?.(id, r.generation, installed) ?? [...prep.baseRows(policyOf(r.profileFiles)), ...installed.flatMap((spec) => [{ id: `fx-${spec.slice(0, spec.lastIndexOf('@')).split('/').pop()}`, bundle: spec.slice(0, spec.lastIndexOf('@')), enabled: true } as KernelRow, ...(prep.packageRows?.(spec.slice(0, spec.lastIndexOf('@'))) ?? [])])].map((x) => (off.has(x.id) ? { ...x, enabled: false } : x));
      return { code: 0, stdout: JSON.stringify(rows), ms: 2 };
    },
    rebuild: async (_h, id) => void calls.push(`rebuild ${id}`),
    workspaceOp: async (_h, id, op, cwd) => {
      prep.ops.push(`${id} ${op}${cwd === undefined ? '' : ` ${cwd}`}`);
      if (op === 'index-skills') return { skills: prep.skills?.(id) ?? [], partial: false };
      if (op === 'quarantine') return { dir: '.guling-quarantine-test', moved: 1, gitConfigs: 0, removedKeys: 0, fallbackDirs: 0 };
      return {};
    },
    readSkill: async (_h, id, cwd, name) => {
      prep.ops.push(`${id} read-skill ${cwd} ${name}`);
      return prep.readSkill === undefined ? { found: false } : prep.readSkill(id, cwd, name);
    },
    workspaceExport: async (_h, id) => {
      prep.ops.push(`${id} export`);
      return new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(new TextEncoder().encode('synthetic-tar')), c.close()) });
    },
    dropGenerations: async (_h, id, keep) => void calls.push(`drop ${id} keep=g${keep}`),
  };
  return {
    ...preparation,
    root: rootDir,
    prepareBudgetFull,
    forms,
    generations,
    launches,
    instructionPaths,
    calls,
    data,
    budgetFull,
    hosts: () => hostIds.map((hostId) => ({ hostId, kernelVersion: '1.0.0', ...((o.nonprod ?? []).includes(hostId) ? { hostClass: 'personal-nonprod' as const } : {}) })),
    // Spec 043: packing answers per workspace directory (absent: pack-failed); the plugin directory index is shared.
    packs,
    pluginDirs,
    authoringPack: async (h, id, dir) => {
      calls.push(`pack ${h} ${id} ${dir}`);
      return packs.get(dir) ?? { ok: false, code: 'pack-failed', items: [] };
    },
    indexPlugins: async () => ({ dirs: [...pluginDirs], partial: false }),
    health: async (h) => ({ sandbox: 'available', form: (forms.get(h) ?? 'dev') as 'dev', checks: { userns: false, yama: false, nsdelegate: false }, draining: false, pinnedTenant: pins.get(h) ?? null, stampKeyId: `kid-${h}-${boots.get(h)}`, stampPublicKey: keys.get(h)!, instances: on(h) }),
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
      launches.push({ instanceId: spec.instanceId, presets: [...(spec.presets ?? [])], files: spec.files.map((f) => f.path), profileGeneration: spec.profile?.generation });
      for (const f of spec.files) instructionPaths.push(`${spec.instanceId} ${f.path}`);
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
      if (spec !== undefined) {
        launches.push({ instanceId: id, presets: [...(spec.presets ?? [])], files: spec.files.map((f) => f.path), profileGeneration: spec.profile?.generation });
        for (const f of spec.files) instructionPaths.push(`${id} ${f.path}`);
      }
      const plan = spec === undefined ? undefined : toPlan(spec);
      if (plan === undefined) throw new PersonalHostError('invalid', 'the stand-in needs the launch parameters');
      return launcher.relaunch(h, id, plan);
    },
    remove: async (h, id, keepData) => {
      calls.push(`remove ${id} keep=${keepData}`);
      await launcher.remove(h, id);
      if (keepData && data.has(id)) data.set(id, { host: h, retained: true });
      else {
        prepareBudgetFull.delete(h);
        data.delete(id);
      }
    },
    removeRetained: async (h, id) => {
      const d = data.get(id);
      if (d !== undefined && !d.retained) throw new PersonalHostError('conflict', '409 instance-running', 'instance-running');
      calls.push(`remove ${id} keep=false`);
      await launcher.remove(h, id);
      data.delete(id);
    },
    instructions: async (_h, id, files) => {
      calls.push(`instructions ${id} ${files.length}`);
      for (const f of files) instructionPaths.push(`${id} ${f.path}`);
    },
    supervisor: async (h) => ({ instance: String(boots.get(h)), clean: true }),
    list: async (h) => [...data.entries()].filter(([, d]) => d.host === h).map(([instanceId, d]) => ({ instanceId, dataRetained: d.retained, ...(d.retained ? {} : { memoryCurrentBytes: 1234 }), dataUsedBytes: 4096 })),
  };
}
