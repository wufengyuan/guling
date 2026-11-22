// Spec 023 AC9 (security review H2 / M3): reveal request rates, distinct-handle budgets (persisted first, rebuilt at
// start), bounded key maps that never evict, whole-request refusal, and the anomaly signals. Fake clock and store.
import { describe, expect, it } from 'vitest';
import { REVEAL_LIMITS, RevealLimiter, type RevealBudgetStore } from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';
const M = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const N = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** A distinct, well-formed synthetic handle per index. */
const h = (n: number) => {
  let s = '';
  for (let i = 0; i < 20; i++, n = Math.floor(n / 32)) s = B32[n % 32] + s;
  return `h_${s}`;
};
const hs = (from: number, n: number) => Array.from({ length: n }, (_, i) => h(from + i));

class Store implements RevealBudgetStore {
  rows: { tenantId: string; memberId: string; handle: string; countedAt: number }[] = [];
  fail = false;
  private readonly clock: { t: number };
  constructor(clock: { t: number }) {
    this.clock = clock;
  }
  async record(tenantId: string, memberId: string, handles: readonly string[]) {
    if (this.fail) throw new Error('db down');
    for (const handle of handles) {
      this.rows = this.rows.filter((r) => !(r.tenantId === tenantId && r.memberId === memberId && r.handle === handle));
      this.rows.push({ tenantId, memberId, handle, countedAt: this.clock.t });
    }
  }
  async snapshot(tenantId: string) {
    return this.rows.filter((r) => r.tenantId === tenantId && r.countedAt > this.clock.t - 86_400_000).map(({ memberId, handle, countedAt }) => ({ memberId, handle, countedAt }));
  }
  async purge(tenantId: string) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => r.tenantId !== tenantId || r.countedAt > this.clock.t - 86_400_000);
    return before - this.rows.length;
  }
}

function setup(o: { maxPrecheckBuckets?: number; maxBucketsPerTenant?: number } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const store = new Store(clock);
  const limiter = new RevealLimiter({ store, clock: { now: () => new Date(clock.t) }, ...o });
  return { clock, store, limiter, advance: (s: number) => void (clock.t += s * 1000) };
}

describe('REQ-DP-004 显示限流（规格 023 AC9）', () => {
  it('REQ-DP-004 显示限流：请求频率、1 小时与 24 小时去重预算、租户预算、整请求拒绝不部分扣减、Retry-After、内存上界', async () => {
    const { limiter, store, advance } = setup();
    // Request rate: capacity 20, one back every 3 seconds.
    for (let i = 0; i < 20; i++) expect(limiter.request(T, M).ok).toBe(true);
    const r = limiter.request(T, M);
    expect(r).toEqual({ ok: false, budget: 'request-rate', retryAfter: 3 });
    advance(3);
    expect(limiter.request(T, M).ok).toBe(true);
    expect(limiter.request(T, N).ok).toBe(true); // another member has its own bucket

    // Member hour budget: 100 distinct handles; the same handle counts once.
    expect(await limiter.reveal(T, M, hs(0, 60))).toEqual({ ok: true });
    expect(await limiter.reveal(T, M, hs(0, 60))).toEqual({ ok: true }); // already counted: no new count
    expect(store.rows).toHaveLength(60);
    const over = await limiter.reveal(T, M, hs(50, 50)); // 40 new → 100 would fit… 60 + 40 = 100
    expect(over).toEqual({ ok: true });
    const refused = await limiter.reveal(T, M, [...hs(0, 5), ...hs(200, 1)]); // one new → 101
    expect(refused).toMatchObject({ ok: false, budget: 'member-hour' });
    expect((refused as { retryAfter: number }).retryAfter).toBeGreaterThan(0);
    expect(store.rows).toHaveLength(100); // nothing counted for the refused request (no partial deduction)

    // An hour later the hour window is free, the day window still holds 100.
    advance(3_601);
    expect(await limiter.reveal(T, M, hs(200, 100))).toEqual({ ok: true });
    advance(3_601);
    expect(await limiter.reveal(T, M, hs(300, 100))).toEqual({ ok: true });
    advance(3_601);
    expect(await limiter.reveal(T, M, hs(400, 1))).toMatchObject({ ok: false, budget: 'member-day' });
    // Re-revealing a handle counted more than an hour ago counts in the hour window only.
    expect(await limiter.reveal(T, M, hs(0, 10))).toEqual({ ok: true });
  });

  it('REQ-DP-004 租户预算 2000（成员, 句柄）对 / 60 分钟：整请求拒绝', async () => {
    const { limiter } = setup();
    for (let m = 0; m < 20; m++) expect(await limiter.reveal(T, `m${m}`, hs(m * 100, 100))).toEqual({ ok: true });
    expect(await limiter.reveal(T, 'm-new', hs(5_000, 1))).toMatchObject({ ok: false, budget: 'tenant-hour' });
    expect(await limiter.reveal(U, 'm-new', hs(5_000, 1))).toEqual({ ok: true }); // other tenant unaffected
  });

  it('REQ-DP-004 预算写表失败即抛出（服务据此 unavailable），内存不计入', async () => {
    const { limiter, store } = setup();
    store.fail = true;
    await expect(limiter.reveal(T, M, hs(0, 3))).rejects.toThrow('db down');
    store.fail = false;
    expect(await limiter.reveal(T, M, hs(0, 3))).toEqual({ ok: true });
    expect(store.rows).toHaveLength(3);
  });

  it('REQ-DP-004 限流键只取核实后的身份、每租户桶满即拒绝新键且不淘汰已有桶', () => {
    const { limiter } = setup({ maxBucketsPerTenant: 3, maxPrecheckBuckets: 2 });
    for (const m of ['a', 'b', 'c']) expect(limiter.request(T, m).ok).toBe(true);
    expect(limiter.request(T, 'd')).toEqual({ ok: false, budget: 'bucket-full', retryAfter: 60 });
    expect(limiter.request(T, 'a').ok).toBe(true); // existing buckets kept
    expect(limiter.request(U, 'd').ok).toBe(true); // per tenant
    // Tenant pre-check: capacity 300 at 10/s, bounded key map.
    expect(limiter.precheck(T).ok).toBe(true);
    expect(limiter.precheck(U).ok).toBe(true);
    expect(limiter.precheck('33333333-3333-4333-8333-333333333333')).toEqual({ ok: false, retryAfter: 60 });
    for (let i = 1; i < REVEAL_LIMITS.tenantPrecheck.capacity; i++) limiter.precheck(T);
    expect(limiter.precheck(T)).toEqual({ ok: false, retryAfter: 1 });
  });

  it('REQ-DP-004 预算持久化的镜像：重启后按表重建、超过 24 小时的行被清理', async () => {
    const a = setup();
    expect(await a.limiter.reveal(T, M, hs(0, 100))).toEqual({ ok: true });
    // A restarted process with the same table: the hour budget is still used up.
    const b = new RevealLimiter({ store: a.store, clock: { now: () => new Date(a.clock.t) } });
    await b.rebuildAll([T]);
    expect(await b.reveal(T, M, hs(500, 1))).toMatchObject({ ok: false, budget: 'member-hour' });
    a.advance(86_401);
    expect(await b.purge([T])).toBe(100);
    expect(a.store.rows).toHaveLength(0);
    expect(await b.reveal(T, M, hs(500, 1))).toEqual({ ok: true });
    // A failing snapshot throws (the route then stays unavailable).
    const broken = new RevealLimiter({ store: { record: async () => undefined, purge: async () => 0, snapshot: async () => { throw new Error('db down'); } } satisfies RevealBudgetStore });
    await expect(broken.rebuildAll([T])).rejects.toThrow('db down');
  });

  it('REQ-DP-004 显示异常告警：burst、probing、tenant-volume（200）、no-human-turn 各自触发且每小时至多一次', async () => {
    const { limiter, advance } = setup();
    expect(limiter.observe(T, M, 0)).toEqual([]);
    expect(await limiter.reveal(T, M, hs(0, 50))).toEqual({ ok: true });
    expect(limiter.observe(T, M, 0)).toEqual(['burst']);
    expect(limiter.observe(T, M, 0)).toEqual([]); // once per hour
    expect(limiter.observe(T, N, 9)).toEqual([]);
    expect(limiter.observe(T, N, 1)).toEqual(['probing']);
    for (let m = 0; m < 3; m++) await limiter.reveal(T, `x${m}`, hs(1_000 + m * 60, 50));
    expect(limiter.observe(T, 'x0', 0)).toContain('tenant-volume');
    expect(limiter.observe(T, 'x1', 0)).not.toContain('tenant-volume');
    expect(limiter.shouldAlert('no-human-turn', T, M)).toBe(true);
    expect(limiter.shouldAlert('no-human-turn', T, M)).toBe(false);
    advance(3_601);
    expect(limiter.shouldAlert('no-human-turn', T, M)).toBe(true);
    expect(h(1)).toMatch(/^h_[a-z2-7]{20}$/);
  });
});

describe('REQ-DP-004 并发与重建（规格 023 安全审查 M1、L3）', () => {
  it('REQ-DP-004 并发显示不能超出去重预算（成员 1 小时 / 24 小时与租户 1 小时）', async () => {
    const clock = { t: 1_800_000_000_000 };
    const rows: string[] = [];
    let fail = false;
    const slow: RevealBudgetStore = {
      record: async (_t, _m, handles) => {
        await new Promise((r) => setTimeout(r, 5));
        if (fail) throw new Error('db down');
        rows.push(...handles);
      },
      snapshot: async () => [],
      purge: async () => 0,
    };
    const limiter = new RevealLimiter({ store: slow, clock: { now: () => new Date(clock.t) } });
    // 20 concurrent requests of 10 distinct handles each by one member: at most 100 may pass in the hour.
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => limiter.reveal(T, M, hs(i * 10, 10))));
    expect(results.filter((r) => r.ok)).toHaveLength(10);
    expect(rows).toHaveLength(100);
    // Tenant hour (2000): 25 members × 100 concurrently → 20 members pass.
    const tenant = await Promise.all(Array.from({ length: 25 }, (_, m) => limiter.reveal(U, `m${m}`, hs(10_000 + m * 100, 100))));
    expect(tenant.filter((r) => r.ok)).toHaveLength(20);
    // Member day (300): over three hours, concurrency never exceeds it either.
    clock.t += 3_601_000;
    await Promise.all(Array.from({ length: 20 }, (_, i) => limiter.reveal(T, M, hs(1_000 + i * 10, 10))));
    clock.t += 3_601_000;
    const third = await Promise.all(Array.from({ length: 20 }, (_, i) => limiter.reveal(T, M, hs(2_000 + i * 10, 10))));
    expect(third.filter((r) => r.ok)).toHaveLength(10);
    expect(rows).toHaveLength(300 + 2000);
    // A failed write releases the reservation.
    const other = new RevealLimiter({ store: slow, clock: { now: () => new Date(clock.t) } });
    fail = true;
    await expect(other.reveal(T, N, hs(50_000, 100))).rejects.toThrow('db down');
    fail = false;
    expect(await other.reveal(T, N, hs(60_000, 100))).toEqual({ ok: true });
  });

  it('REQ-DP-004 启动时非 active 的租户首次显示前按表重建', async () => {
    const clock = { t: 1_800_000_000_000 };
    const stored = hs(0, 100).map((handle) => ({ memberId: M, handle, countedAt: clock.t - 60_000 }));
    let snapshots = 0;
    const store: RevealBudgetStore = { record: async () => undefined, snapshot: async (t) => (snapshots++, t === T ? stored : []), purge: async () => 0 };
    const limiter = new RevealLimiter({ store, clock: { now: () => new Date(clock.t) } });
    await limiter.rebuildAll([U]); // T was not active at start
    expect(await limiter.reveal(T, M, hs(500, 1))).toMatchObject({ ok: false, budget: 'member-hour' });
    expect(snapshots).toBe(2);
    await limiter.reveal(T, M, hs(501, 1));
    expect(snapshots).toBe(2); // rebuilt once
  });
});
