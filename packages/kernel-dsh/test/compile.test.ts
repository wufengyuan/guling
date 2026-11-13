import { describe, expect, it } from 'vitest';
import { KernelProfile } from '@guling/kernel-port';
import { DshAdapter, compilePatches, dialectFor } from '../src/index.ts';

const profile = KernelProfile.parse({
  modelGateway: { baseUrl: 'http://model-gateway:8080/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'orch', contextWindow: 131072 }, { id: 'exec' }], defaultModel: 'orch' },
});
const dialect = dialectFor('0.2.2-rc.1')!;

describe('REQ-KER-005 DSH profile 编译', () => {
  it('puts the security layer last and disables every unsafe row there', () => {
    const files = compilePatches(dialect, profile, [[{ id: 'tool-bash', disabled: false }]]);
    expect(files.map((f) => f.name)).toEqual(['patches/00-provider.json', 'patches/01-preset.json', 'patches/02-security.json']);
    const security = JSON.parse(files.at(-1)!.content) as { id: string; disabled?: boolean }[];
    for (const row of ['tool-bash', 'tool-fs', 'tool-web', 'web-fetch-http', 'tool-skill', 'skill-filesystem', 'tool-subagent', 'tool-workflow', 'tool-plugin-manager', 'session-log-deepseek']) {
      expect(security).toContainEqual({ id: row, disabled: true });
    }
  });

  it('merges instruction row defaults (patches replace whole row configs) and bounds the chain with the marker', () => {
    const security = JSON.parse(compilePatches(dialect, profile).at(-1)!.content) as { id: string; config?: Record<string, unknown> }[];
    expect(security.find((e) => e.id === 'agent-instructions')?.config).toEqual({
      maxBytes: 65536,
      projectRootMarkers: ['.guling-root'],
      instructionFileCandidates: ['AGENTS.md'],
      localInstructionFileCandidates: [],
    });
  });

  it('routes every model through the Guling gateway without embedding the key', () => {
    const provider = compilePatches(dialect, profile)[0]!.content;
    expect(JSON.parse(provider)).toEqual([
      {
        id: 'llm-pi-ai',
        config: { providers: { guling: { displayName: '古灵模型网关', apiKeyEnv: 'GULING_MODEL_KEY', api: 'openai-completions', baseURL: 'http://model-gateway:8080/v1', models: [{ id: 'orch', contextWindow: 131072 }, { id: 'exec' }] } } },
      },
      { id: 'acp', config: { provider: 'guling', model: 'orch' } },
    ]);
  });
});

describe('REQ-KER-008 DSH 启动计划', () => {
  it('isolates HOME, agents home and telemetry, starts in an empty launch dir, and asks the host for the gateway key', () => {
    const plan = new DshAdapter({ version: '0.2.2-rc.1' }).plan({ instanceId: 'space-a-1', profile });
    expect(plan.env).toEqual({
      HOME: '${INSTANCE_ROOT}/home',
      DSH_HOME: '${INSTANCE_ROOT}/dsh-home',
      DSH_AGENTS_HOME: '${INSTANCE_ROOT}/agents-home',
      DSH_TELEMETRY_DISABLED: '1',
      NARB_DISABLE_NATIVE_CACHE: '1',
    });
    expect(plan.launchDir).toBe('launch');
    expect(plan.secretEnv).toEqual(['GULING_MODEL_KEY']);
    expect(plan.args.slice(0, 3)).toEqual(['/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js', '--profile', 'acp']);
    expect(plan.args.at(-1)).toMatch(/^\$\{INSTANCE_ROOT\}\/patches\/\d{2}-security\.json$/);
  });

  it('refuses unsupported DSH versions', () => {
    expect(() => new DshAdapter({ version: '9.9.9' })).toThrowError('不支持的内核版本');
  });
});
