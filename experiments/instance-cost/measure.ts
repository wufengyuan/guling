// Experiment (2026-11-17, ADR-0044 / NFR-PERF-006): startup time and idle RSS of one DSH ACP instance (baseline vs. full acp profile). Not product code; scratch only under .tmp/instance-cost/. Run: node experiments/instance-cost/measure.ts
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { startSimModel } from '@guling/sim-model';
import { startDsh } from '../src/acp-harness.ts';
import { providerPatch } from '../src/common.ts';
import { securityPatch } from '../src/security-patch.ts';

const scratch = join(import.meta.dirname, '../../.tmp/instance-cost/runs');
mkdirSync(scratch, { recursive: true });
const rssMb = (pid: number) => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) / 1024;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function once(mode: 'baseline' | 'full', sim: { url: string }) {
  const root = mkdtempSync(join(scratch, `${mode}-`));
  const d = (n: string) => { const p = join(root, n); mkdirSync(p, { recursive: true }); return p; };
  const env = { HOME: d('home'), DSH_AGENTS_HOME: d('agents'), DSH_TELEMETRY_DISABLED: '1', GULING_MODEL_KEY: 'sim-key', XDG_CONFIG_HOME: d('xdg/c'), XDG_CACHE_HOME: d('xdg/k'), XDG_DATA_HOME: d('xdg/d'), XDG_STATE_HOME: d('xdg/s') };
  const patches = mode === 'baseline' ? [providerPatch(sim.url), securityPatch()] : [providerPatch(sim.url)];
  const t0 = performance.now();
  const dsh = await startDsh({ dshHome: d('dsh-home'), cwd: d('launch'), env, patches });
  const tInit = performance.now() - t0;
  const ws = d('ws');
  const s = await dsh.connection.newSession({ cwd: ws, mcpServers: [] });
  const tSession = performance.now() - t0;
  await dsh.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text: 'hello' }] });
  const tFirstTurn = performance.now() - t0;
  const rssHot = rssMb(dsh.child.pid!); await sleep(3000);
  const rss = rssMb(dsh.child.pid!);
  await dsh.close();
  return { mode, tInitMs: Math.round(tInit), tSessionMs: Math.round(tSession), tFirstTurnMs: Math.round(tFirstTurn), idleRssMb: Math.round(rss), postTurnRssMb: Math.round(rssHot) };
}

const sim = await startSimModel();
const out = [];
for (let i = 0; i < 3; i++) for (const m of ['baseline', 'full'] as const) out.push(await once(m, sim));
console.log(JSON.stringify(out, null, 1));
await sim.close();
