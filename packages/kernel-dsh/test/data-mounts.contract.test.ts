// Spec 044 T005 contract (real DSH, no gVisor; T001 E2, product form of PX-E8): the synthetic data plugin installed in a
// personal profile; its data row disabled in the last layer and replaced by a same-named session MCP mount next to
// `guling`; the model-visible tool names; whether a disabled stdio row starts a process; what a same-named ENABLED row does
// next to the mount; and what resume does when the mount set changes. Synthetic data only.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, withInstanceSecrets, type ToolMount } from '@guling/kernel-port';
import { relaunchLocal } from '@guling/runtime-launcher';
import { CREDENTIAL_HEADER, startToolServer, type ContractToolServer } from '@guling/kernel-contract';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { DshAdapter } from '../src/index.ts';
import { launchPolicyFor, localDshBin, productionVersion } from '../src/testing.ts';
import { addAll, freshHome, startFixtureRegistry } from './data-plugin-registry.ts';

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const binPath = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const policy = { ...launchPolicyFor(VERSION, binPath), allowedInstanceSecrets: ['GULING_MODEL_KEY'] };
const newAdapter = () => new DshAdapter({ version: VERSION, binPath, nodeCommand: process.execPath });

let sim: SimModelServer;
let guling: ContractToolServer;
let dataStub: ContractToolServer;
beforeAll(async () => {
  sim = await startSimModel();
  guling = await startToolServer();
  dataStub = await startToolServer();
});
afterAll(async () => {
  await Promise.all([sim.close(), guling.close(), dataStub.close()]);
});

const mount = (name: string, server: ContractToolServer): ToolMount => ({ name, url: server.url, headers: { [CREDENTIAL_HEADER]: `cred-${name}` } });
const toolsOf = (from: number) => [...new Set(sim.requests.slice(from).flatMap((r) => (r.body.tools ?? []).map((t: { function: { name: string } }) => t.function.name)))].toSorted();
/** Processes running the sample's stdio server (any process whose command line names it). */
const synthProcesses = () => execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).split('\n').filter((l) => l.includes('synth-data') && l.includes('main.mjs')).length;

/** A personal instance whose DSH_HOME has the sample installed (through the dialect's add command), launched in place. */
async function instance(id: string, dataDisabledRows: string[]) {
  const adapter = newAdapter();
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-dsh-datamount-'));
  const root = join(rootDir, id);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const registry = await startFixtureRegistry(['synth-data']);
  try {
    await addAll(adapter.profilePreparation!, binPath, freshHome(root), registry.url, [{ name: '@guling-sample/synth-data', version: '1.0.0' }]);
  } finally {
    await registry.close();
  }
  const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
  const plan = withInstanceSecrets(adapter.plan({ instanceId: id, profile, composition: { policy: 'personal', memberDisabledRows: [], dataDisabledRows } }), { GULING_MODEL_KEY: 'k' });
  const opts = { rootDir, secrets: {}, ...policy };
  const channel = relaunchLocal(plan, opts);
  const driver = await adapter.connect(channel, profile);
  const ws = join(rootDir, 'ws');
  mkdirSync(ws, { recursive: true });
  return { adapter, profile, plan, opts, channel, driver, ws };
}

describe(`DSH ${VERSION} 数据行停用与同名会话挂载（规格 044 T001 E2）`, () => {
  it('REQ-DP-009 数据行被停用并以同名会话级挂载替代，模型可见工具名不变', async () => {
    const inst = await instance('dm-disabled', ['synth-mcp']);
    try {
      const s = await inst.driver.openSession({ workingDirectory: inst.ws, toolMounts: [mount('guling', guling), mount('synth', dataStub)] });
      const from = sim.requests.length;
      await inst.driver.prompt(s.sessionId, '[[say:hi]]');
      const tools = toolsOf(from);
      // The mount's tools appear under the server name exactly like a profile row's would (mcp__<server>__<tool>), next to guling.
      expect(tools).toContain(inst.adapter.mountedToolName('synth', 'whoami'));
      expect(tools).toContain(inst.adapter.mountedToolName('guling', 'whoami'));
      expect(tools.filter((t) => t.includes('count_by_ward'))).toEqual([]);
      // Calling it reaches the stub with this session's credential header.
      const before = dataStub.calls.length;
      await inst.driver.prompt(s.sessionId, `[[call:${inst.adapter.mountedToolName('synth', 'whoami')} {}]]`);
      expect(dataStub.calls.slice(before).map((c) => c.credential)).toEqual(['cred-synth']);
      // E2: a disabled stdio row starts no process.
      expect(synthProcesses()).toBe(0);
    } finally {
      await inst.driver.shutdown();
    }
  });

  it('REQ-PLG-001 合成数据插件在单机 DSH 中以同样的工具名运行', async () => {
    const inst = await instance('dm-standalone', []);
    try {
      const s = await inst.driver.openSession({ workingDirectory: inst.ws, toolMounts: [] });
      const want = ['count_by_ward', 'list_ward_patients', 'get_observations', 'export_cohort'].map((t) => inst.adapter.mountedToolName('synth', t));
      // DSH starts profile stdio MCP servers asynchronously: a loaded host can answer the first turn before the row's
      // server has listed its tools (seen on the full stack host), so a few turns are allowed.
      let tools: string[] = [];
      for (let i = 0; i < 10 && !want.every((t) => tools.includes(t)); i++) {
        const from = sim.requests.length;
        await inst.driver.prompt(s.sessionId, '[[say:hi]]');
        tools = toolsOf(from);
        if (!want.every((t) => tools.includes(t))) await new Promise((r) => setTimeout(r, 1000));
      }
      expect(tools).toEqual(expect.arrayContaining(want));
    } finally {
      await inst.driver.shutdown();
    }
  });

  it('REQ-DP-009 组合中另有同名或名称不确定的 MCP 行时数据插件不挂载（契约 E2：同名的启用行与会话挂载并存时两者的工具合并可见，产品因此不挂载）', async () => {
    const inst = await instance('dm-samename', []);
    try {
      const s = await inst.driver.openSession({ workingDirectory: inst.ws, toolMounts: [mount('synth', dataStub)] });
      const from = sim.requests.length;
      await inst.driver.prompt(s.sessionId, '[[say:hi]]');
      const tools = toolsOf(from).filter((t) => t.startsWith(inst.adapter.mountedToolName('synth', '')));
      // Recorded behaviour (kernel-surface "已知行为", design E2): with a same-named enabled profile row, DSH merges the
      // session mount's tools and the row's (no error, no choice). The product refuses to mount instead.
      const fromMount = tools.includes(inst.adapter.mountedToolName('synth', 'whoami'));
      const fromRow = tools.includes(inst.adapter.mountedToolName('synth', 'count_by_ward'));
      expect(fromMount && fromRow).toBe(true);
      process.stdout.write(`E2 same-name: mount=${fromMount} row=${fromRow}\n`);
    } finally {
      await inst.driver.shutdown();
    }
  });

  it('REQ-DP-009 会话恢复时改变挂载集合的内核行为（E2，kernel-surface #13）', async () => {
    const inst = await instance('dm-resume', ['synth-mcp']);
    const s = await inst.driver.openSession({ workingDirectory: inst.ws, toolMounts: [mount('guling', guling)] });
    await inst.driver.prompt(s.sessionId, '[[say:first]]');
    await inst.channel.kill();
    const again = relaunchLocal(inst.plan, inst.opts);
    const d2 = await inst.adapter.connect(again, inst.profile);
    try {
      await d2.resumeSession(s.sessionId, { workingDirectory: inst.ws, toolMounts: [mount('guling', guling), mount('synth', dataStub)] });
      const from = sim.requests.length;
      await d2.prompt(s.sessionId, '[[say:second]]');
      const added = toolsOf(from).includes(inst.adapter.mountedToolName('synth', 'whoami'));
      // Recorded behaviour (design E2): a mount added on resume takes effect — which is why the product resumes with the
      // recorded mounts only, intersected with the running composition (never adds).
      process.stdout.write(`E2 resume-with-new-mount: added=${added}\n`);
      expect(added).toBe(true);
      expect(toolsOf(from)).toContain(inst.adapter.mountedToolName('guling', 'whoami'));
    } finally {
      await d2.shutdown();
    }
  });
});
