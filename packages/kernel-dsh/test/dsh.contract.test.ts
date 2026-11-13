// Contract suite against the real DSH kernel (REQ-KER-006, AC9) plus DSH-specific baseline checks (AC5).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runContractSuite } from '@guling/kernel-contract';
import { KernelProfile } from '@guling/kernel-port';
import { DEFAULT_ALLOWED_ENV, launchLocal } from '@guling/runtime-launcher';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { DshAdapter, compilePatches, dialectFor } from '../src/index.ts';

const VERSION = '0.2.2-rc.1';
const require = createRequire(import.meta.url);
const binPath = require.resolve('@deepseek-ai/dsh/lib/bin.js');
const DSH_ENV = ['DSH_HOME', 'DSH_AGENTS_HOME', 'DSH_TELEMETRY_DISABLED'];
const newAdapter = () => new DshAdapter({ version: VERSION, binPath, nodeCommand: process.execPath });

runContractSuite(`dsh-${VERSION}`, async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'guling-dsh-instances-'));
  return {
    adapter: newAdapter(),
    launch: (plan, secrets) => launchLocal(plan, { rootDir, secrets, allowedCommands: [process.execPath], allowedEnv: [...DEFAULT_ALLOWED_ENV, ...DSH_ENV] }),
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

  it('REQ-KER-005 前置层重新开启 bash / web 无效（以 --dump-config 检查最终组合）', () => {
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
    const root = mkdtempSync(join(tmpdir(), 'guling-dsh-dump-'));
    const files = compilePatches(dialectFor(VERSION)!, profile, [[{ id: 'tool-bash', disabled: false }, { id: 'tool-web', disabled: false }]]);
    for (const f of files) {
      mkdirSync(join(root, 'patches'), { recursive: true });
      writeFileSync(join(root, f.name), f.content);
    }
    mkdirSync(join(root, 'launch'), { recursive: true });
    const dump = execFileSync(process.execPath, [binPath, '--profile', 'acp', ...files.flatMap((f) => ['--patch', join(root, f.name)]), '--dump-config'], {
      cwd: join(root, 'launch'),
      env: { PATH: process.env.PATH ?? '', HOME: join(root, 'home'), DSH_HOME: join(root, 'dsh-home'), DSH_AGENTS_HOME: join(root, 'agents-home'), DSH_TELEMETRY_DISABLED: '1' },
    }).toString();
    const block = (row: string) => {
      const start = dump.indexOf(`- id: ${row}\n`);
      const rest = dump.slice(start + 1);
      const end = rest.search(/\n(- id: |# ==)/);
      return start === -1 ? '' : rest.slice(0, end === -1 ? undefined : end);
    };
    for (const row of ['tool-bash', 'tool-web', 'tool-fs', 'skill-filesystem', 'tool-subagent']) {
      expect(block(row), row).toMatch(/\n {2}disabled: true/);
    }
    expect(block('agent-instructions')).toMatch(/projectRootMarkers:\n\s+- '?\.guling-root'?/);
  });

  it('REQ-KER-005 模型请求中没有技能目录（宿主技能不可见）', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'guling-dsh-skills-'));
    const adapter = newAdapter();
    const profile = KernelProfile.parse({ modelGateway: { baseUrl: sim.url, apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'sim-orchestrator' }], defaultModel: 'sim-orchestrator' } });
    const channel = launchLocal(adapter.plan({ instanceId: 'skills-1', profile }), {
      rootDir,
      secrets: { GULING_MODEL_KEY: 'k' },
      allowedCommands: [process.execPath],
      allowedEnv: [...DEFAULT_ALLOWED_ENV, ...DSH_ENV],
    });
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
});
