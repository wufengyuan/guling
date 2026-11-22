// Spec 027 AC5 / AC6: the connector's tools over mcp-kit — parameter validation, role choice and projection, fixed
// failures with codes, result metadata.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CallerContext } from '@guling/mcp-kit';
import { callToken, rpc, startTestConnector } from '@guling/mcp-kit/testing';
import { lakeFixture } from './fake-lake.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const ctx = (over: Partial<CallerContext> = {}): CallerContext => ({ tenantId: A, spaceId: 's', memberId: 'm-1', sessionId: 'x', purpose: 'clinical', scope: 'space', level: 'L2', ...over });
const tenants = [{ tenant: A, source: 'synthetic-demo1', rowScope: 'synthetic-team' }, { tenant: B, source: 'synthetic-demo2', rowScope: 'space-only' }];

let fx: ReturnType<typeof lakeFixture>;
let c: Awaited<ReturnType<typeof startTestConnector>>;
beforeAll(async () => {
  fx = lakeFixture({ tenants });
  c = await startTestConnector('lake', fx.tools);
});
afterAll(async () => c.close());

const call = async (tool: string, args: Record<string, unknown>, context: CallerContext = ctx()) => (await rpc(c.url, callToken(c.signer, 'lake', tool, context), 'tools/call', { name: tool, arguments: args })).body.result;

describe('REQ-DP-008 以 mcp-kit 声明的工具参数校验不回显输入', () => {
  it.each([
    ['an injection-shaped ward', 'encounter_list', { ward: "C3' or 1=1 --", from: '2026-01', to: '2026-02' }],
    ['a non-enum value', 'admission_stats', { from: '2026-01', to: '2026-02', ward: 'ZZ9-secret' }],
    ['an over-long prefix', 'icd_lookup', { prefix: `I${'9'.repeat(40)}` }],
    ['a free-text month', 'los_stats', { from: 'last year', to: '2026-02' }],
  ])('%s → refused without the value, no query', async (_n, tool, args) => {
    const before = fx.driver.calls.length;
    const r = await call(tool, args);
    expect(r.isError).toBe(true);
    for (const v of Object.values(args)) if (String(v).length > 3) expect(JSON.stringify(r)).not.toContain(String(v));
    expect(fx.driver.calls.length).toBe(before);
  });
});

describe('REQ-DP-007 未声明的参数不进入查询', () => {
  it('an unknown parameter is dropped by the schema: neither in the SQL nor in its values', async () => {
    const r = await call('icd_lookup', { prefix: 'I', sql: 'select pg_read_file(1)' });
    expect(r.isError).toBeUndefined();
    const last = fx.driver.calls.at(-1)!;
    expect(JSON.stringify(last)).not.toContain('pg_read_file');
  });
});

describe('REQ-DP-002 按允许级别选择数据湖角色并只投影可见列', () => {
  it('encounter_list: L2 → role L2, name null; L3 → role L3 with name; demo2 without L3 → L2', async () => {
    const args = { ward: 'C3', from: '2026-01', to: '2026-06' };
    const l2 = await call('encounter_list', args);
    expect(l2._meta.guling.sourceRole).toBe('L2');
    expect(fx.driver.calls.at(-1)).toMatchObject({ role: 'L2', source: 'synthetic-demo1' });
    expect(l2.structuredContent.rows[0]).toMatchObject({ name: null, patient: expect.stringMatching(/^SYN\d{8}$/), ward: 'C3' });
    const l3 = await call('encounter_list', args, ctx({ level: 'L3' }));
    expect(l3._meta.guling.sourceRole).toBe('L3');
    expect(l3.structuredContent.rows[0].name).toMatch(/^测试/);
    const demo2 = await call('encounter_list', args, ctx({ tenantId: B, level: 'L3' }));
    expect(demo2._meta.guling.sourceRole).toBe('L2');
    expect(demo2.structuredContent.rows[0].name).toBeNull();
    expect(fx.driver.calls.at(-1)).toMatchObject({ role: 'L2', source: 'synthetic-demo2' });
  });

  it('dictionary and aggregates always use L1, whatever the level', async () => {
    for (const level of ['L0', 'L1', 'L2', 'L3'] as const) {
      expect((await call('icd_lookup', { prefix: 'I' }, ctx({ level })))._meta.guling.sourceRole).toBe('L1');
      expect((await call('admission_stats', { from: '2026-01', to: '2026-02' }, ctx({ level })))._meta.guling.sourceRole).toBe('L1');
    }
  });

  it('rows: at most maxRows, truncated flagged; notes cut to 300 characters', async () => {
    const r = await call('icd_lookup', { prefix: 'I' });
    expect(r.structuredContent.rows).toHaveLength(20);
    expect(r.structuredContent.truncated).toBe(true);
    const notes = await call('discharge_notes', { patient: 'SYN10000000' }, ctx({ level: 'L3' }));
    expect(notes.structuredContent.rows[0].note.length).toBeLessThanOrEqual(300);
  });
});

describe('REQ-DP-007 固定错误与错误码（规格 027 设计"错误码"）', () => {
  it.each([
    ['unbound tenant', 'icd_lookup', { prefix: 'I' }, ctx({ tenantId: C }), 'lake-unbound', '本租户未接入数据湖'],
    ['space-only own', 'encounter_list', { ward: 'C3', from: '2026-01', to: '2026-02' }, ctx({ tenantId: B, scope: 'own' }), 'lake-scope', '数据湖未配置本人负责范围'],
    ['unknown patient', 'discharge_notes', { patient: 'SYN99999999' }, ctx(), 'lake-not-found', '未找到患者'],
    ['range above 12 months', 'admission_stats', { from: '2025-01', to: '2026-02' }, ctx(), 'lake-too-large', '结果过大，请缩小时间范围'],
    ['reversed range', 'admission_stats', { from: '2026-05', to: '2026-02' }, ctx(), 'lake-invalid', '参数不正确'],
  ])('%s → %s', async (_n, tool, args, context, code, text) => {
    expect(await call(tool, args, context)).toMatchObject({ isError: true, content: [{ text }], _meta: { guling: { errorCode: code } } });
  });

  it('synthetic-team own filters by the member\'s care team; space has no condition', async () => {
    await call('encounter_list', { ward: 'C3', from: '2026-01', to: '2026-02' }, ctx({ scope: 'own' }));
    expect(fx.driver.calls.at(-1)!.sql[0]).toContain('"care_team" = $4');
    await call('encounter_list', { ward: 'C3', from: '2026-01', to: '2026-02' }, ctx({ scope: 'space' }));
    expect(fx.driver.calls.at(-1)!.sql[0]).not.toContain('care_team');
  });

  it('a disabled source and a narrow query', async () => {
    const off = lakeFixture({ enabled: false });
    const offC = await startTestConnector('lake', off.tools);
    const r = (await rpc(offC.url, callToken(offC.signer, 'lake', 'icd_lookup', ctx()), 'tools/call', { name: 'icd_lookup', arguments: { prefix: 'I' } })).body.result;
    expect(r).toMatchObject({ isError: true, _meta: { guling: { errorCode: 'lake-source-disabled' } } });
    expect(off.driver.calls).toEqual([]);
    await offC.close();
    fx.driver.population = 7;
    expect(await call('admission_stats', { from: '2026-01', to: '2026-02', ward: 'E5' })).toMatchObject({ isError: true, _meta: { guling: { errorCode: 'lake-narrow' } } });
    fx.driver.population = 500;
  });
});

describe('REQ-TEN-005 同一时间段内互补过窄即拒绝', () => {
  it('the universe is the same month range without other filters (cached per source and range)', async () => {
    const f = lakeFixture({ tenants });
    const conn = await startTestConnector('lake', f.tools);
    try {
      f.driver.universe = 2000;
      f.driver.population = 1995; // everyone in the range but 5 people: the complement would pin them
      const r = (await rpc(conn.url, callToken(conn.signer, 'lake', 'admission_stats', ctx()), 'tools/call', { name: 'admission_stats', arguments: { from: '2026-01', to: '2026-02', ward: 'C3' } })).body.result;
      expect(r).toMatchObject({ isError: true, _meta: { guling: { errorCode: 'lake-narrow' } } });
      const universe = f.driver.calls.at(-1)!.sql.at(-1)!;
      expect(universe).toContain('"adm_month" >= $1::date and "adm_month" <= $2::date');
      expect(universe).not.toContain('"ward"');
      // Another range is a different cache entry: the universe is queried again.
      await rpc(conn.url, callToken(conn.signer, 'lake', 'admission_stats', ctx()), 'tools/call', { name: 'admission_stats', arguments: { from: '2026-03', to: '2026-04' } });
      expect(f.driver.calls.at(-1)!.sql).toHaveLength(3);
      await rpc(conn.url, callToken(conn.signer, 'lake', 'admission_stats', ctx()), 'tools/call', { name: 'admission_stats', arguments: { from: '2026-03', to: '2026-04', dx_group: '心衰' } });
      expect(f.driver.calls.at(-1)!.sql).toHaveLength(2);
    } finally {
      await conn.close();
    }
  });
});
