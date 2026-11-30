// Spec 022 AC3 (security review M7): fair per-tenant queue of the supervisor — one tenant flooding cannot starve
// another; share, estimate and global bound refuse at once; expired callers leave the queue.
import { describe, expect, it } from 'vitest';
import { testSuite } from '@guling/crypto';
import { CALIBRATION_SAMPLES, scriptedSupervisorReply, Supervisor, type SupervisorBackend } from '../src/index.ts';

const suite = testSuite();
const SEED = new Uint8Array(32).fill(7);
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

/** Each call takes `ms`; answers like the scripted supervisor. */
const timed = (ms: number, order?: string[]): SupervisorBackend => ({
  async complete(req) {
    order?.push(req.user.includes('租户B') ? 'B' : 'A');
    await new Promise((r) => setTimeout(r, ms));
    return scriptedSupervisorReply(req.user, SEED, (k, d) => suite.hmac(k, d)).text;
  },
});
const units = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag}的第${i}段`.padEnd(1400, '文'));

describe('REQ-EGR-003 公平队列（规格 022 AC3）', () => {
  it('REQ-EGR-003 公平队列：一个租户灌满时另一租户在截止时间内完成', async () => {
    const order: string[] = [];
    const s = new Supervisor({ backend: timed(20, order), canarySeed: SEED, suite, initialServiceMs: 20 });
    const flood = s.review(A, units(8, '租户A'), Date.now() + 10_000);
    await new Promise((r) => setTimeout(r, 5));
    const t0 = Date.now();
    const other = await s.review(B, units(1, '租户B'), Date.now() + 1000);
    expect(other).toHaveLength(1);
    // B was served after at most the in-flight batch plus one round-robin turn of A.
    expect(Date.now() - t0).toBeLessThan(200);
    expect(order.indexOf('B')).toBeLessThanOrEqual(2);
    await flood;
    s.close();
  });

  it('REQ-EGR-003 份额与预估即拒', async () => {
    const s = new Supervisor({ backend: timed(50), canarySeed: SEED, suite, initialServiceMs: 50, globalLimit: 16 });
    // B keeps a batch queued, so two tenants are active: share = max(8, 16 / 2) = 8, and 9 batches for A exceed it.
    const held = s.review(B, units(2, '租户B'), Date.now() + 60_000);
    await expect(s.review(A, units(9, '租户A'), Date.now() + 60_000)).rejects.toMatchObject({ reason: 'share' });
    // Estimate: 3 batches × 50 ms cannot finish in 60 ms.
    await expect(s.review(A, units(3, '租户A'), Date.now() + 60)).rejects.toMatchObject({ reason: 'estimate' });
    await held;
    s.close();
  });

  it('REQ-EGR-003 全局上限即拒（busy）', async () => {
    const s = new Supervisor({ backend: timed(50), canarySeed: SEED, suite, initialServiceMs: 1, globalLimit: 16 });
    const tenants = Array.from({ length: 2 }, (_, i) => `00000000-0000-4000-8000-00000000010${i}`);
    // 1 batch running + 6 queued, then 7 queued: 13 of 16.
    const held = tenants.map((t) => s.review(t, units(7, t), Date.now() + 60_000));
    await expect(s.review(B, units(4, '租户B'), Date.now() + 60_000)).rejects.toMatchObject({ reason: 'busy' });
    await Promise.allSettled(held);
    s.close();
  });

  it('REQ-EGR-003 过期项移除', async () => {
    const s = new Supervisor({ backend: timed(150), canarySeed: SEED, suite, initialServiceMs: 1 });
    const first = s.review(A, units(1, '租户A'), Date.now() + 5000);
    const t0 = Date.now();
    await expect(s.review(B, units(1, '租户B'), Date.now() + 60)).rejects.toMatchObject({ reason: 'deadline' });
    // Removed by the sweep (≤ 100 ms after the deadline), not when the in-flight call ends.
    expect(Date.now() - t0).toBeLessThan(150);
    await first;
    s.close();
  });
});

describe('REQ-EGR-003 文档复核与单元队列（规格 022 安全审查 L4）', () => {
  it('REQ-EGR-003 pr1 不挤占出域复核并发', async () => {
    let inFlight = 0;
    let peak = 0;
    const backend = {
      async complete(req: { user: string }) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 80));
        inFlight--;
        return req.user.includes('preset') ? '{"verdict":"ok","categories":[]}' : scriptedSupervisorReply(req.user, SEED, (k, d) => suite.hmac(k, d)).text;
      },
    };
    const s = new Supervisor({ backend, canarySeed: SEED, suite, concurrency: 2, initialServiceMs: 1, callTimeoutMs: 1000 });
    const doc = s.direct('pr1', 'preset 文本', 64, Date.now() + 5000);
    // A second document review while one runs: refused at once (one low-priority slot).
    await expect(s.direct('pr1', 'preset 文本', 64, Date.now() + 5000)).rejects.toMatchObject({ reason: 'busy' });
    await s.review(A, units(3, '租户A'), Date.now() + 5000);
    await doc;
    // The backend never had more calls in flight than the configured concurrency.
    expect(peak).toBeLessThanOrEqual(2);
    // A very slow answer counts at most callTimeoutMs in the service-time average.
    expect(s.batchServiceMs).toBeLessThanOrEqual(1000);
    s.close();
  });

  it('REQ-EGR-003 启动标定：第一次调用（模型加载）只作预热，不计入批次服务时间', async () => {
    let n = 0;
    const backend: SupervisorBackend = {
      async complete(req) {
        // The first call after a restart is slow (model load); later calls are fast.
        await new Promise((r) => setTimeout(r, n++ === 0 ? 300 : 5));
        return scriptedSupervisorReply(req.user, SEED, (k, d) => suite.hmac(k, d)).text;
      },
    };
    const s = new Supervisor({ backend, canarySeed: SEED, suite, callTimeoutMs: 1000, initialServiceMs: 50 });
    const ms = await s.calibrate();
    expect(n).toBe(1 + CALIBRATION_SAMPLES);
    // Only the warm calls are counted (the 300 ms load would have given ≥ 300).
    expect(ms).toBeLessThan(60);
    s.close();
  });

  it('REQ-EGR-003 启动标定以实测值取代默认估计：冷缓存的多批首轮复核不再被 estimate 拒绝（2026-11-30）', async () => {
    // Default estimate callTimeoutMs / 4 = 1000 ms; a fast backend (sim) answers in ~2 ms.
    const s = new Supervisor({ backend: timed(2), canarySeed: SEED, suite, callTimeoutMs: 4000 });
    expect(s.batchServiceMs).toBe(1000);
    // Before calibration, 8 batches × 1000 ms cannot fit a 5 s deadline: refused (as on the test server after a deploy).
    await expect(s.review(A, units(8, '租户A'), Date.now() + 5000)).rejects.toMatchObject({ reason: 'estimate' });
    const ms = await s.calibrate();
    // The measurement replaces the default (it used to be blended: 0.8 × 1000 + 0.2 × 2 ≈ 801).
    expect(ms).toBeLessThan(100);
    expect(s.batchServiceMs).toBe(ms);
    await expect(s.review(A, units(8, '租户A'), Date.now() + 5000)).resolves.toHaveLength(8);
    s.close();
  });

  it('REQ-EGR-003 标定进行中到达的复核等待标定完成再按实测值准入（以自身截止时间为限）', async () => {
    let n = 0;
    const backend: SupervisorBackend = {
      async complete(req) {
        // Model load on the first call.
        await new Promise((r) => setTimeout(r, n++ === 0 ? 150 : 2));
        return scriptedSupervisorReply(req.user, SEED, (k, d) => suite.hmac(k, d)).text;
      },
    };
    const s = new Supervisor({ backend, canarySeed: SEED, suite, callTimeoutMs: 4000 });
    const calibrated = s.calibrate();
    // Arrives while calibrating: admitted after it, against the measured estimate.
    await expect(s.review(A, units(8, '租户A'), Date.now() + 5000)).resolves.toHaveLength(8);
    await calibrated;
    s.close();
  });

  it('REQ-EGR-003 标定失败保留默认估计，准入仍按默认估计拒绝（失败即拒绝）', async () => {
    const backend: SupervisorBackend = {
      complete: () => Promise.reject(new Error('unreachable')),
    };
    const s = new Supervisor({ backend, canarySeed: SEED, suite, callTimeoutMs: 4000 });
    await expect(s.calibrate()).rejects.toMatchObject({ reason: 'backend' });
    expect(s.batchServiceMs).toBe(1000);
    await expect(s.review(A, units(8, '租户A'), Date.now() + 5000)).rejects.toMatchObject({ reason: 'estimate' });
    s.close();
  });

  it('REQ-EGR-003 标定中途变慢：取最慢一次，偏保守', async () => {
    let n = 0;
    const backend: SupervisorBackend = {
      async complete(req) {
        n++;
        await new Promise((r) => setTimeout(r, n === 3 ? 120 : 2));
        return scriptedSupervisorReply(req.user, SEED, (k, d) => suite.hmac(k, d)).text;
      },
    };
    const s = new Supervisor({ backend, canarySeed: SEED, suite, callTimeoutMs: 4000 });
    expect(await s.calibrate()).toBeGreaterThanOrEqual(110);
    s.close();
  });
});

