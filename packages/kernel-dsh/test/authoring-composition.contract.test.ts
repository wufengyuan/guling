// Spec 043 AC3 contract tests against the real DSH (production version unless KERNEL_CHECK_VERSION), locally without gVisor:
// the authoring composition's full row list equals the dialect's base rows (`--dump-config`), the plugin-management row is
// enabled, the four Creator skills appear in `<available_skills>` next to a personal skill, and the dialect's registry variable
// reaches the instance's tools. Only for versions whose dialect declares `authoringComposition`. Synthetic data only.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KernelProfile, withInstanceSecrets, type HarnessEvent } from '@guling/kernel-port';
import { buildEnv, relaunchLocal } from '@guling/runtime-launcher';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { DshAdapter, dialectFor } from '../src/index.ts';
import { launchPolicyFor, localCreatorSkillsDir, localDshBin, productionVersion } from '../src/testing.ts';

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const BIN = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = dialectFor(VERSION)!;
const supported = dialect.capabilities.authoringComposition;
const adapter = supported ? new DshAdapter({ version: VERSION, binPath: BIN, nodeCommand: process.execPath, creatorSkillsDir: localCreatorSkillsDir(BIN) }) : undefined;
const REGISTRY = 'http://127.0.0.1:18082/';
const policy = () => ({ ...launchPolicyFor(VERSION, BIN), allowedEnv: [...launchPolicyFor(VERSION, BIN).allowedEnv, ...(dialect.authoring?.registryEnvNames ?? [])], allowedInstanceSecrets: ['GULING_MODEL_KEY'] });

let sim: SimModelServer;
beforeAll(async () => {
  sim = await startSimModel();
});
afterAll(async () => {
  await sim.close();
});
const profileOf = () => KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });

describe.skipIf(!supported)(`DSH ${VERSION} 创作组合（规格 043 AC3）`, () => {
  it('REQ-PLG-005 创作组合的 --dump-config 行清单与期望一致', () => {
    const a = adapter!;
    const plan = withInstanceSecrets(a.plan({ instanceId: 'authoring-dump', profile: profileOf(), composition: { policy: 'authoring', memberDisabledRows: [] } }), { GULING_MODEL_KEY: 'k' });
    const root = mkdtempSync(join(tmpdir(), 'guling-dsh-adump-'));
    for (const d of [...plan.dirs, plan.launchDir]) mkdirSync(join(root, d), { recursive: true });
    for (const f of plan.files) {
      mkdirSync(dirname(join(root, f.path)), { recursive: true });
      writeFileSync(join(root, f.path), f.content);
    }
    const cmd = a.profilePreparation!.verifyCommand(plan.files.map((f) => `${root}/${f.path}`));
    const p = policy();
    const rows = a.profilePreparation!.parseRowList(execFileSync(plan.command, [BIN, ...cmd.args], { cwd: join(root, plan.launchDir), env: buildEnv(plan, root, {}, p.allowedEnv, p.allowedInstanceSecrets) }).toString());
    expect(rows).toEqual(a.profilePreparation!.baseRows('authoring'));
    expect(rows.find((r) => r.id === 'tool-plugin-manager')).toMatchObject({ enabled: true });
    for (const r of rows.filter((x) => a.profilePreparation!.mandatoryDisabledRow!(x.id))) {
      // Every row of a mandatory-disabled category that is enabled in the base set is a base row of the kernel itself
      // (e.g. the DeepSeek API extension of the LLM layer); the authoring layer never enables network or outbound rows.
      if (r.enabled) expect(a.profilePreparation!.baseRows('personal').find((x) => x.id === r.id)?.enabled, r.id).toBe(true);
    }
  });

  it('REQ-PLG-005 创作组合中四个 Creator 随包 skill 出现在 available_skills 中，个人 skill 照常可用，注册表指向变量到达实例工具', async () => {
    const a = adapter!;
    const rootDir = mkdtempSync(join(tmpdir(), 'guling-dsh-author-'));
    const profile = profileOf();
    const base = withInstanceSecrets(a.plan({ instanceId: 'authoring-skills', profile, composition: { policy: 'authoring', memberDisabledRows: [] } }), { GULING_MODEL_KEY: 'k' });
    const plan = { ...base, env: { ...base.env, ...a.authoringEnv!(REGISTRY) } };
    const inst = join(rootDir, 'authoring-skills');
    mkdirSync(join(inst, 'agents-home', 'skills', 'zz-personal'), { recursive: true });
    writeFileSync(join(inst, 'agents-home', 'skills', 'zz-personal', 'SKILL.md'), '---\nname: zz-personal\ndescription: synthetic personal skill\n---\nbody\n');
    const channel = relaunchLocal(plan, { rootDir, secrets: {}, ...policy() });
    const driver = await a.connect(channel, profile);
    try {
      const ws = join(rootDir, 'ws', 'u');
      mkdirSync(ws, { recursive: true });
      const { sessionId } = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
      const events: HarnessEvent[] = [];
      driver.onEvent((e) => void (e.sessionId === sessionId && events.push(e)));
      const from = sim.requests.length;
      await driver.prompt(sessionId, '[[say:hello]]');
      const text = JSON.stringify(sim.requests.slice(from).map((r) => r.body.messages));
      const catalog = /<available_skills>[\s\S]*?<\/available_skills>/.exec(text)?.[0] ?? '';
      for (const name of dialect.authoring!.creatorSkills) expect(catalog, name).toContain(name);
      expect(catalog).toContain('zz-personal');
      expect((sim.requests.at(-1)!.body.tools ?? []).map((t: { function: { name: string } }) => t.function.name)).toContain('plugin_manager');
      // The registry variable is in the environment the instance's own tools inherit (pnpm reads it, T001 E2).
      const name = dialect.authoring!.registryEnvNames[0]!;
      await driver.prompt(sessionId, `[[call:bash ${JSON.stringify({ command: `printenv ${name}`, description: 'registry variable' })}]]`);
      const out = events.filter((e) => e.type === 'tool.update').map((e) => (e as { output?: string }).output ?? '').join('');
      expect(out).toContain(REGISTRY);
    } finally {
      await driver.shutdown();
    }
  });
});
