// Contract suite against the real DSH kernel (REQ-KER-006, AC9) plus DSH-specific baseline checks (AC5).
// kernel:check runs this file against a candidate DSH via KERNEL_CHECK_* variables.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runContractSuite } from '@guling/kernel-contract';
import { KernelProfile } from '@guling/kernel-port';
import { buildEnv, launchLocal, relaunchLocal } from '@guling/runtime-launcher';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { DIALECTS, DshAdapter, compilePatches, dialectFor } from '../src/index.ts';
import { launchPolicyFor, localDshBin, productionVersion } from '../src/testing.ts';

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const PROBE = process.env.KERNEL_CHECK_DIALECT;
const binPath = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = PROBE ? DIALECTS.find((d) => d.id === PROBE)! : dialectFor(VERSION)!;
const policy = launchPolicyFor(dialect.versionRange[0]!, binPath);
const newAdapter = () => new DshAdapter({ version: VERSION, binPath, nodeCommand: process.execPath, ...(PROBE ? { probeDialect: PROBE } : {}) });

runContractSuite(`dsh-${VERSION}`, async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-dsh-instances-'));
  return {
    adapter: newAdapter(),
    launch: (plan, secrets) => launchLocal(plan, { rootDir, secrets, ...policy }),
    forbiddenToolNames: dialect.forbiddenToolNames,
    crash: (_id, channel) => channel.kill(),
    relaunch: (plan, secrets) => relaunchLocal(plan, { rootDir, secrets, ...policy }),
  };
});

describe(`DSH ${VERSION} 安全基线`, () => {
  let sim: SimModelServer;
  beforeAll(async () => {
    sim = await startSimModel();
  });
  afterAll(async () => {
    await sim.close();
  });

  it('REQ-KER-005 前置层重新开启无效：最终组合中全部禁用行均为禁用，禁止的包不存在或已禁用', () => {
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
    const root = mkdtempSync(join(tmpdir(), 'guling-dsh-dump-'));
    const reEnable = dialect.disabledRows.map((id) => ({ id, disabled: false }));
    const files = compilePatches(dialect, profile, [reEnable]);
    mkdirSync(join(root, 'patches'), { recursive: true });
    mkdirSync(join(root, 'launch'), { recursive: true });
    for (const f of files) writeFileSync(join(root, f.name), f.content);
    const dump = execFileSync(process.execPath, [binPath, '--profile', 'acp', ...files.flatMap((f) => ['--patch', join(root, f.name)]), '--dump-config'], {
      cwd: join(root, 'launch'),
      env: { PATH: process.env.PATH ?? '', HOME: join(root, 'home'), DSH_HOME: join(root, 'dsh-home'), DSH_AGENTS_HOME: join(root, 'agents-home'), DSH_TELEMETRY_DISABLED: '1' },
    }).toString();
    const blocks = dump.split(/\n(?=- id: )/);
    const blockOf = (pred: (b: string) => boolean) => blocks.filter(pred);
    for (const row of dialect.disabledRows) {
      const found = blockOf((b) => b.startsWith(`- id: ${row}\n`));
      // A row absent from the composition cannot run; a present one must be disabled.
      for (const b of found) expect(b, row).toMatch(/\n {2}disabled: true/);
    }
    for (const pkg of dialect.forbiddenPackages) {
      for (const block of blockOf((b) => b.includes(`name: '${pkg}'`))) expect(block, pkg).toMatch(/\n {2}disabled: true/);
    }
    expect(blockOf((b) => b.startsWith('- id: agent-instructions\n'))[0]).toMatch(/projectRootMarkers:\n\s+- '?\.guling-root'?/);
  });

  it('REQ-KER-005 模型请求中没有技能目录（宿主技能不可见）', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'guling-dsh-skills-'));
    const adapter = newAdapter();
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
    const channel = launchLocal(adapter.plan({ instanceId: 'skills-1', profile }), { rootDir, secrets: { GULING_MODEL_KEY: 'k' }, ...policy });
    const driver = await adapter.connect(channel, profile);
    const ws = join(rootDir, 'ws', 'u');
    mkdirSync(ws, { recursive: true });
    const s = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
    await driver.prompt(s.sessionId, '[[say:skills-check]]');
    const payload = JSON.stringify(sim.requests.at(-1)!.body);
    expect(payload).toContain('skills-check');
    expect(payload).not.toContain('<available_skills>');
    await driver.shutdown();
  });

  it('ADR-0017 R16 原地重启保留的 DSH_HOME 上，最终组合中的禁用行仍为禁用', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'guling-dsh-r16-'));
    const adapter = newAdapter();
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
    const plan = adapter.plan({ instanceId: 'r16-1', profile });
    const channel = launchLocal(plan, { rootDir, secrets: { GULING_MODEL_KEY: 'k' }, ...policy });
    const driver = await adapter.connect(channel, profile);
    const ws = join(rootDir, 'ws', 'u');
    mkdirSync(ws, { recursive: true });
    const s = await driver.openSession({ workingDirectory: ws, toolMounts: [] });
    await driver.prompt(s.sessionId, '[[say:r16]]');
    await channel.kill(); // crash: the kernel's own state stays in dsh-home
    // Compose the configuration the restarted kernel would get: the plan's own arguments and environment (from the
    // dialect), with the kept DSH_HOME. Guling only points DSH at the directory; it never reads the files inside.
    // More conservative than a real restart: HOME and DSH_AGENTS_HOME still hold whatever the old process left.
    const root = join(rootDir, 'r16-1');
    const args = plan.args.map((a) => a.split('${INSTANCE_ROOT}').join(root));
    const dump = execFileSync(plan.command, [...args, '--dump-config'], { cwd: join(root, plan.launchDir), env: buildEnv(plan, root, { GULING_MODEL_KEY: 'k' }, policy.allowedEnv) }).toString();
    const blocks = dump.split(/\n(?=- id: )/);
    for (const row of dialect.disabledRows) {
      for (const b of blocks.filter((x) => x.startsWith(`- id: ${row}\n`))) expect(b, row).toMatch(/\n {2}disabled: true/);
    }
  });
});
