// Spec 027 AC9: daily caps of statistical connectors, counted in the database before the connector is called.
import { describe, expect, it } from 'vitest';
import { DAILY_LIMITS, MemoryConnectorUsageStore, REASON, type ConnectorUsageStore } from '../src/index.ts';
import { admissionCells, calledAudits, MEMBER, statisticalBus, T } from './statistical-fixture.ts';

const months = { from: '2026-01', to: '2026-02', ward: 'C3' };
const ok = () => ({ structured: admissionCells(), text: '{}', sourceRole: 'L1' });
const okRows = () => ({ structured: { rows: [] }, text: '{}', sourceRole: 'L1' });

describe('REQ-TEN-005 统计型连接器的每日上限（规格 027 AC9）', () => {
  it('counts the member and the tenant once per call, before the connector', async () => {
    const f = await statisticalBus({ connector: okRows });
    await f.call('lake_icd_lookup', {});
    await f.call('lake_icd_lookup', {});
    expect(f.usage.get(T, 'lake', `member:${MEMBER}`)).toMatchObject({ calls: 2, narrow: 0 });
    expect(f.usage.get(T, 'lake', 'tenant')).toMatchObject({ calls: 2 });
    // Non-statistical connectors are not counted.
    await f.call('his_ward_list', {});
    expect(f.usage.get(T, 'lake', 'tenant')).toMatchObject({ calls: 2 });
  });

  it('the member cap (300) and the tenant cap (5000) deny without calling the connector', async () => {
    const f = await statisticalBus({ connector: okRows });
    f.usage.set(T, 'lake', `member:${MEMBER}`, { calls: DAILY_LIMITS.memberCalls, narrow: 0 });
    expect(await f.call('lake_icd_lookup', {})).toEqual({ isError: true, text: '今日数据湖查询已达上限' });
    expect(f.calls).toEqual([]);
    const g = await statisticalBus({ connector: okRows });
    g.usage.set(T, 'lake', 'tenant', { calls: DAILY_LIMITS.tenantCalls, narrow: 0 });
    expect(await g.call('lake_icd_lookup', {})).toEqual({ isError: true, text: '今日数据湖查询已达上限' });
    expect(calledAudits(g.audits).at(-1)).toMatchObject({ decision: 'deny', reason: '今日数据湖查询已达上限' });
    expect(g.observed.at(-1)).toMatchObject({ connector: 'lake', tool: 'lake_icd_lookup', outcome: 'budget-daily' });
  });

  it('REQ-TEN-005 过窄暂停只作用于聚合工具', async () => {
    const f = await statisticalBus({ connector: (tool) => (tool === 'admission_stats' ? ok() : okRows()) });
    f.usage.set(T, 'lake', `member:${MEMBER}`, { calls: 0, narrow: DAILY_LIMITS.memberNarrow });
    expect(await f.call('lake_admission_stats', months)).toEqual({ isError: true, text: '今日过窄查询次数过多，统计查询已暂停' });
    expect((await f.call('lake_icd_lookup', {})).isError).toBe(false);
  });

  it('a `<connector>-narrow` answer counts one narrow query for the member', async () => {
    const f = await statisticalBus({ connector: () => ({ text: '查询范围过窄，结果不予返回', isError: true, errorCode: 'lake-narrow' }) });
    await f.call('lake_admission_stats', months);
    await f.call('lake_admission_stats', months);
    expect(f.usage.get(T, 'lake', `member:${MEMBER}`)).toMatchObject({ calls: 2, narrow: 2 });
    // Another connector's code does not count.
    const g = await statisticalBus({ connector: () => ({ text: 'x', isError: true, errorCode: 'other-narrow' }) });
    await g.call('lake_admission_stats', months);
    expect(g.usage.get(T, 'lake', `member:${MEMBER}`)).toMatchObject({ narrow: 0 });
  });

  it('NFR-SEC-003 每日计数失败即拒绝', async () => {
    const broken: ConnectorUsageStore = { count: async () => Promise.reject(new Error('db down')), narrow: async () => undefined };
    const f = await statisticalBus({ usage: broken, connector: okRows });
    expect(await f.call('lake_icd_lookup', {})).toEqual({ isError: true, text: REASON.unavailable });
    expect(f.calls).toEqual([]);
    // No store wired at all: the same (fail closed).
    const g = await statisticalBus({ usage: null, connector: okRows });
    expect(await g.call('lake_icd_lookup', {})).toEqual({ isError: true, text: REASON.unavailable });
    expect(g.calls).toEqual([]);
  });

  it('the in-memory store mirrors the SQL statement (both rows +1, narrow untouched)', async () => {
    const s = new MemoryConnectorUsageStore();
    expect(await s.count(T, 'lake', MEMBER)).toEqual({ memberCalls: 1, memberNarrow: 0, tenantCalls: 1 });
    await s.narrow(T, 'lake', MEMBER);
    expect(await s.count(T, 'lake', MEMBER)).toEqual({ memberCalls: 2, memberNarrow: 1, tenantCalls: 2 });
  });

  it('REQ-DP-007 过窄计数写入失败时当日聚合暂停不被绕过', async () => {
    let failing = true;
    const store = new MemoryConnectorUsageStore();
    const flaky: ConnectorUsageStore = { count: (t, c, m) => store.count(t, c, m), narrow: async (t, c, m) => (failing ? Promise.reject(new Error('db down')) : store.narrow(t, c, m)) };
    let narrowNext = true;
    const f = await statisticalBus({ usage: flaky, connector: (tool) => (tool === 'admission_stats' && narrowNext ? { text: 'x', isError: true, errorCode: 'lake-narrow' } : tool === 'admission_stats' ? ok() : okRows()) });
    await f.call('lake_admission_stats', months);
    narrowNext = false;
    // The narrow count was lost: the member's next aggregate call is refused until a count succeeds.
    expect(await f.call('lake_admission_stats', months)).toEqual({ isError: true, text: '今日过窄查询次数过多，统计查询已暂停' });
    expect((await f.call('lake_icd_lookup', {})).isError).toBe(false);
    failing = false;
    expect((await f.call('lake_admission_stats', months)).isError).toBe(false);
    expect(store.get(T, 'lake', `member:${MEMBER}`)).toMatchObject({ narrow: 1 });
  });

  it('REQ-DP-007 暂停集合满时聚合一律拒绝', async () => {
    const store = new MemoryConnectorUsageStore();
    let failing = true;
    const flaky: ConnectorUsageStore = { count: (t, c, m) => store.count(t, c, m), narrow: async (t, c, m) => (failing ? Promise.reject(new Error('db down')) : store.narrow(t, c, m)) };
    let narrowNext = true;
    const answerFor = (tool: string) => (tool === 'admission_stats' && narrowNext ? { text: 'x', isError: true, errorCode: 'lake-narrow' } : tool === 'admission_stats' ? ok() : okRows());
    // Capacity 1: member A's lost count fills the set — every member's aggregates refuse (nobody is evicted to make room).
    const f = await statisticalBus({ usage: flaky, lostNarrowCap: 1, connector: answerFor });
    await f.call('lake_admission_stats', months);
    narrowNext = false;
    expect(f.logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'pep.narrow-pause-full' }));
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    f.ctx.ctx = { tenantId: T, memberId: other, spaceId: '33333333-3333-4333-8333-333333333333', sessionId: '55555555-5555-4555-8555-555555555555', instanceId: 'g1111-inst-1', parentSessionId: null };
    expect(await f.call('lake_admission_stats', months)).toEqual({ isError: true, text: '今日过窄查询次数过多，统计查询已暂停' });
    expect(await f.call('lake_los_stats', {})).toEqual({ isError: true, text: '今日过窄查询次数过多，统计查询已暂停' });
    expect((await f.call('lake_icd_lookup', {})).isError).toBe(false);
    // Member A's count is written once the store is back: the set drains and aggregates resume.
    failing = false;
    delete f.ctx.ctx;
    expect((await f.call('lake_admission_stats', months)).isError).toBe(false);
  });
});
