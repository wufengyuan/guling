// Spec 043 AC6 contract tests against the real DSH (T001 E1): every `plugin_manager` action of the dialect's version sends a
// native permission request whose frozen raw input is the tool call's arguments, and the dialect's parser classifies the
// install targets (absolute workspace path → local directory; relative → the kernel's start directory; package names, Git
// and tarball addresses → other). Only for versions whose dialect declares `authoringComposition`. Synthetic data only.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, withInstanceSecrets, type KernelDriver, type KernelPermissionRequest } from '@guling/kernel-port';
import { launchLocal } from '@guling/runtime-launcher';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { DshAdapter, dialectFor } from '../src/index.ts';
import { launchPolicyFor, localCreatorSkillsDir, localDshBin, productionVersion } from '../src/testing.ts';
import { removeTempRoots, tempRoot } from './temp-root.ts';

afterAll(removeTempRoots);

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const BIN = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = dialectFor(VERSION)!;
const supported = dialect.capabilities.authoringComposition;
/** T001 E1: the action enum of `plugin_manager` (the dialect's measured list). */
const PLUGIN_MANAGER_ACTIONS = dialect.authoring?.pluginManagerActions ?? [];

let sim: SimModelServer;
let driver: KernelDriver;
let sessionId = '';
let ws = '';
const seen: KernelPermissionRequest[] = [];
beforeAll(async () => {
  sim = await startSimModel();
  if (!supported) return;
  const a = new DshAdapter({ version: VERSION, binPath: BIN, nodeCommand: process.execPath, creatorSkillsDir: localCreatorSkillsDir(BIN) });
  const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
  const rootDir = tempRoot('pm');
  const plan = withInstanceSecrets(a.plan({ instanceId: 'pm-input', profile, composition: { policy: 'authoring', memberDisabledRows: [] } }), { GULING_MODEL_KEY: 'k' });
  driver = await a.connect(launchLocal(plan, { rootDir, secrets: {}, ...launchPolicyFor(VERSION, BIN), allowedInstanceSecrets: ['GULING_MODEL_KEY'] }), profile);
  driver.setPermissionHandler!(async (r) => {
    seen.push(r);
    return 'reject';
  });
  ws = join(rootDir, 'ws', 'u');
  mkdirSync(join(ws, 'draft'), { recursive: true });
  sessionId = (await driver.openSession({ workingDirectory: ws, toolMounts: [] })).sessionId;
});
afterAll(async () => {
  if (supported) await driver.shutdown();
  await sim.close();
});
const call = async (args: Record<string, unknown>) => {
  const from = seen.length;
  const q = sim.requests.length;
  await driver.prompt(sessionId, `[[call:plugin_manager ${JSON.stringify(args)}]]`);
  const tool = (sim.requests.slice(q).at(-1)?.body.messages ?? []).filter((m: { role: string }) => m.role === 'tool').at(-1) as { content?: unknown } | undefined;
  return { asked: seen.slice(from), result: typeof tool?.content === 'string' ? tool.content : JSON.stringify(tool?.content ?? '') };
};

describe.skipIf(!supported)(`DSH ${VERSION} plugin_manager 的参数形状（规格 043 AC6，T001 E1）`, () => {
  it('REQ-PLG-005 plugin_manager 的全部动作参数形状', async () => {
    const schema = (sim.requests.at(-1)?.body.tools ?? []).find((t: { function: { name: string } }) => t.function.name === 'plugin_manager') as { function: { parameters: { properties: { action: { enum: string[] } } } } } | undefined;
    // the action set is the measured one (an upgrade that adds an action fails here and needs a new E1)
    await driver.prompt(sessionId, '[[say:hi]]');
    const tools = sim.requests.at(-1)!.body.tools ?? [];
    const pm = (schema ?? tools.find((t: { function: { name: string } }) => t.function.name === 'plugin_manager')) as { function: { parameters: { properties: { action: { enum: string[] } } } } };
    expect([...pm.function.parameters.properties.action.enum].toSorted()).toEqual([...PLUGIN_MANAGER_ACTIONS].toSorted());
    for (const action of PLUGIN_MANAGER_ACTIONS) {
      const r = await call({ action, target: '/ws/x' });
      expect(r.asked, action).toHaveLength(1);
      expect(r.asked[0]).toMatchObject({ toolName: 'plugin_manager', reportedBy: 'instance' });
      expect(r.asked[0]!.input, action).toEqual({ action, target: '/ws/x' });
      expect(r.result, action).toMatch(/rejected/);
    }
  });

  it('REQ-PLG-005 安装目标的解析：绝对路径为本地目录，相对路径以进程启动目录为基准，包名、Git 与 tarball 为其他', async () => {
    const parse = dialect.authoring!.parseInstallTarget;
    const cases: [string, ReturnType<typeof parse>][] = [
      [join(ws, 'draft'), { kind: 'local-dir', path: join(ws, 'draft'), base: '/' }],
      ['./draft', { kind: 'local-dir', path: './draft', base: 'process-cwd' }],
      ['draft', { kind: 'other', reason: 'not-local-dir' }],
      [`file:${join(ws, 'draft')}`, { kind: 'local-dir', path: join(ws, 'draft'), base: '/' }],
      [`link:${join(ws, 'draft')}`, { kind: 'local-dir', path: join(ws, 'draft'), base: '/' }],
      ['~/draft', { kind: 'local-dir', path: '~/draft', base: 'process-cwd' }],
      ['.draft', { kind: 'local-dir', path: '.draft', base: 'process-cwd' }],
      ['@guling-e2e/authored-echo@1.0.0', { kind: 'other', reason: 'not-local-dir' }],
      ['git+https://example.invalid/x.git', { kind: 'other', reason: 'not-local-dir' }],
      ['https://example.invalid/x.tgz', { kind: 'other', reason: 'not-local-dir' }],
    ];
    for (const [target, expected] of cases) {
      const r = await call({ action: 'install_bundle', target });
      expect(r.asked, target).toHaveLength(1);
      expect(parse(r.asked[0]!.input), target).toEqual(expected);
    }
  });
});
