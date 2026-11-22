// Spec 027 AC7 / design "统计披露控制表": complete grid, query set and complement, suppression, rounding, totals, top-coding.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkCatalog } from '../src/catalog.ts';
import { disclose, expandGrid, roundTo } from '../src/sdc.ts';

const catalog = checkCatalog(JSON.parse(readFileSync(new URL('../catalog/synthetic.json', import.meta.url), 'utf8')));
const args = { from: '2026-01', to: '2026-02', ward: 'C3' };
const row = (month: string, n: number) => ({ d0: 'C3', d1: month, n });
const run = (rows: Record<string, unknown>[], population: number, universe = 2000, a: Record<string, unknown> = args) => disclose(catalog, 'admission_stats', a, { rows, population, universe });

describe('REQ-TEN-005 完整格表中 0 人格与不足最小格的格结果相同', () => {
  it('a combination without rows appears as null; 0, 4 and 9 give the identical result', () => {
    const empty = run([row('2026-01', 50)], 50);
    expect(empty.cells).toEqual([{ ward: 'C3', month: '2026-01', n: 50 }, { ward: 'C3', month: '2026-02', n: null }]);
    const outs = [0, 4, 9].map((n) => JSON.stringify(run([row('2026-01', 50), ...(n > 0 ? [row('2026-02', n)] : [])], 50 + n).cells));
    expect(new Set(outs).size).toBe(1);
  });

  it('rounding: 10 / 12 → 10, 13 → 15; minCell % base keeps rounded counts ≥ minCell', () => {
    expect([10, 12, 13, 17, 18].map((n) => roundTo(n, 5))).toEqual([10, 10, 15, 15, 20]);
    expect(run([row('2026-01', 12), row('2026-02', 13)], 25).cells.map((c) => c.n)).toEqual([10, 15]);
  });

  it('a suppressed cell nulls the total; otherwise the total is rounded; all suppressed is a full null table, not an error', () => {
    expect(run([row('2026-01', 12), row('2026-02', 3)], 15).total).toBeNull();
    expect(run([row('2026-01', 12), row('2026-02', 13)], 23).total).toBe(25);
    const all = disclose(catalog, 'admission_stats', { from: '2026-01', to: '2026-03' }, { rows: [], population: 20, universe: 2000 });
    expect(all.cells).toHaveLength(9);
    expect(all.cells.every((c) => c.n === null)).toBe(true);
    expect(all.total).toBeNull();
  });

  it('an eq-filtered dimension collapses to its value; months follow the range', () => {
    expect(expandGrid(catalog, 'admission_stats', args)).toEqual([['C3', '2026-01'], ['C3', '2026-02']]);
    expect(expandGrid(catalog, 'admission_stats', { from: '2026-11', to: '2027-01' })).toHaveLength(9);
    expect(expandGrid(catalog, 'los_stats', { from: '2026-01', to: '2026-01' })).toHaveLength(24);
  });

  it('top-coded averages: only for disclosed cells, one decimal (the outlier is capped in SQL: least(los_days, 30))', () => {
    const rows = [{ d0: '心衰', d1: '60-79', n: 11, m0: (5 * 10 + 30) / 11 }, { d0: '肺炎', d1: '80+', n: 3, m0: 7 }];
    const r = disclose(catalog, 'los_stats', { from: '2026-01', to: '2026-06' }, { rows, population: 100, universe: 2000 });
    expect(r.cells.find((c) => c.dxGroup === '心衰' && c.ageBand === '60-79')).toEqual({ dxGroup: '心衰', ageBand: '60-79', n: 10, avgLos: 7.3 });
    expect(r.cells.find((c) => c.dxGroup === '肺炎' && c.ageBand === '80+')).toEqual({ dxGroup: '肺炎', ageBand: '80+', n: null, avgLos: null });
  });

  it('values outside the domain are counted in the population, never in the grid', () => {
    const r = run([row('2026-01', 20), { d0: 'X9', d1: '2026-01', n: 15 }], 35);
    expect(r.outOfDomain).toBe(1);
    expect(r.cells.map((c) => c.ward)).toEqual(['C3', 'C3']);
  });
});

describe('REQ-TEN-005 查询集或其补集不足最小格即拒绝', () => {
  it('population 9 of 2000 → narrow; population 1995 (complement 5) → narrow; population = universe → not refused', () => {
    expect(() => run([], 9)).toThrow('查询范围过窄，结果不予返回');
    expect(() => run([row('2026-01', 1995)], 1995)).toThrow('查询范围过窄，结果不予返回');
    expect(run([row('2026-01', 2000)], 2000).cells[0]!.n).toBe(2000);
    expect(run([row('2026-01', 1990)], 1990).cells[0]!.n).toBe(1990);
  });
});
