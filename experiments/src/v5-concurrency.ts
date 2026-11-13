#!/usr/bin/env node
// V5: single-instance concurrency baseline (sim model → measures kernel + MCP overhead only).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startSimModel } from '@guling/sim-model';
import { startDsh } from './acp-harness.ts';
import { providerPatch, writeResult } from './common.ts';
import { securityPatch } from './security-patch.ts';
import { IDENTITY_HEADER, startStubMcp } from './stub-mcp.ts';

const root = mkdtempSync(join(resolve(import.meta.dirname, '../../.data'), 'exp-v5-'));
const launch = join(root, 'launch');
mkdirSync(launch, { recursive: true });
const sim = await startSimModel();
const stub = await startStubMcp();
const dsh = await startDsh({
  dshHome: join(root, 'dsh-home'),
  patches: [providerPatch(sim.url), securityPatch()],
  env: { GULING_MODEL_KEY: 'k', HOME: join(root, 'h'), DSH_AGENTS_HOME: join(root, 'ah'), DSH_TELEMETRY_DISABLED: '1' },
  cwd: launch,
});

const rssMb = (): number => Number(execFileSync('ps', ['-o', 'rss=', '-p', String(dsh.child.pid)]).toString().trim()) / 1024;
const levels = [5, 10, 20, 40];
const rows: unknown[] = [];
let userSeq = 0;
try {
  const idle = rssMb();
  for (const n of levels) {
    const callsBefore = stub.calls.length;
    const start = performance.now();
    const outcomes = await Promise.allSettled(
      Array.from({ length: n }, async () => {
        const user = `u${++userSeq}`;
        const cwd = join(root, 'ws', user);
        mkdirSync(cwd, { recursive: true });
        const t0 = performance.now();
        const s = await dsh.connection.newSession({ cwd, mcpServers: [{ type: 'http', name: 'guling', url: stub.url, headers: [{ name: IDENTITY_HEADER, value: `tok-${user}` }] }] });
        await dsh.connection.prompt({ sessionId: s.sessionId, prompt: [{ type: 'text', text: '[[call:*lookup_patient {"handle":"h_1"}]]' }] });
        const ms = performance.now() - t0;
        await dsh.connection.closeSession({ sessionId: s.sessionId });
        return ms;
      }),
    );
    const durations = outcomes.filter((o) => o.status === 'fulfilled').map((o) => (o as PromiseFulfilledResult<number>).value).toSorted((a, b) => a - b);
    const identitiesOk = stub.calls.slice(callsBefore).every((c) => c.identity?.startsWith('tok-u'));
    rows.push({
      concurrentSessions: n,
      failed: outcomes.length - durations.length,
      wallMs: Math.round(performance.now() - start),
      p50Ms: Math.round(durations[Math.floor(durations.length * 0.5)] ?? -1),
      p95Ms: Math.round(durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] ?? -1),
      rssMb: Math.round(rssMb()),
      toolCalls: stub.calls.length - callsBefore,
      identitiesOk,
    });
  }
  writeResult('v5-concurrency', { idleRssMb: Math.round(idle), rows, note: 'sim model, local MCP stub; excludes model latency' });
  console.log(JSON.stringify({ idleRssMb: Math.round(idle), rows }, null, 2));
} finally {
  await dsh.close();
  await sim.close();
  await stub.close();
}
