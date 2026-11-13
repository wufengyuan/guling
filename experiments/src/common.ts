// Shared setup for kernel experiments: a DSH ACP process wired to the sim model.
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startSimModel, type SimModelServer } from '@guling/sim-model';
import { startDsh, type DshProcess } from './acp-harness.ts';

export const RESULTS_DIR = resolve(import.meta.dirname, '../results');

export function providerPatch(simUrl: string, extra = ''): string {
  return `- id: llm-pi-ai
  config:
    providers:
      guling:
        displayName: 古灵模型网关
        apiKeyEnv: GULING_MODEL_KEY
        api: openai-completions
        baseURL: ${simUrl}
        models:
          - id: sim-orchestrator
            contextWindow: 131072
          - id: sim-executor
            contextWindow: 131072
- id: agent-default-model
  config:
    provider: guling
    model: sim-orchestrator
- id: acp
  config:
    provider: guling
    model: sim-orchestrator
${extra}`;
}

export interface Rig {
  sim: SimModelServer;
  dsh: DshProcess;
  root: string;
  close(): Promise<void>;
}

export async function startRig(extraPatch = '', env: Record<string, string> = {}): Promise<Rig> {
  const root = mkdtempSync(join(resolve(import.meta.dirname, '../../.data'), 'exp-'));
  const sim = await startSimModel();
  const dsh = await startDsh({
    dshHome: join(root, 'dsh-home'),
    patches: [providerPatch(sim.url, extraPatch)],
    env: { GULING_MODEL_KEY: 'sim-key', DSH_TELEMETRY: '0', ...env },
  });
  return {
    sim,
    dsh,
    root,
    async close() {
      await dsh.close();
      await sim.close();
    },
  };
}

export function workdir(root: string, user: string): string {
  const dir = join(root, 'ws', user);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeResult(name: string, result: unknown): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(join(RESULTS_DIR, `${name}.json`), JSON.stringify(result, null, 2));
}
