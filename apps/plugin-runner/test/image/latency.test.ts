// E3 (spec 038 design 11, T012): per-call latency of p-bmi through the runner (fresh gVisor sandbox per call,
// residue checks before and after, cleanup) plus the supervisor verify the data plane makes after every call.
// Records p50 / p95 and the host load; the 1.5 s p95 target applies to an idle host only (recorded, not asserted).
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO, callBmi, checkEnv, ensureLoaded, verdict } from './helpers.ts';

const env = checkEnv();
const N = Number(process.env.PLUGIN_LATENCY_CALLS ?? 40);
const pct = (xs: number[], p: number) => xs.toSorted((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)]!;

describe('plugin-runner image: latency (E3)', () => {
  it('REQ-FAC-004 每次调用一个新沙箱的时延（p-bmi，含清场、两次残留核对与监督 verify）', { timeout: 600_000 }, async () => {
    await ensureLoaded(env);
    await callBmi(env, 170, 60); // first call after load
    const times: number[] = [];
    const loadBefore = loadavg()[0]!;
    for (let i = 0; i < N; i++) {
      const t0 = performance.now();
      const res = await callBmi(env, 160 + (i % 30), 50 + (i % 40));
      expect(res.status).toBe(200);
      const v = await verdict(env);
      expect(v.clean).toBe(true);
      times.push(performance.now() - t0);
    }
    const out = { calls: N, p50Ms: Math.round(pct(times, 50)), p95Ms: Math.round(pct(times, 95)), maxMs: Math.round(Math.max(...times)), hostLoad1mBefore: loadBefore, hostLoad1mAfter: loadavg()[0]!, at: new Date().toISOString() };
    mkdirSync(join(REPO, '.tmp/plugin-runner'), { recursive: true });
    writeFileSync(join(REPO, '.tmp/plugin-runner/latency.json'), `${JSON.stringify(out, null, 2)}\n`);
    console.log(`E3 latency: ${JSON.stringify(out)}`);
  });
});
