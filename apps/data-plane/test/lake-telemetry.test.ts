// Spec 027 AC16 / T013: the data plane derives the lake metrics and events from the bus's observations (connector
// error code, aggregate review). In-process until 4.7 exports them; Server-Timing durations arrive with 4.7.
import { describe, expect, it } from 'vitest';
import { LakeTelemetry } from '../src/lake-telemetry.ts';

const T = '11111111-1111-4111-8111-111111111111';
const M = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const obs = (outcome: string, extra: Record<string, unknown> = {}) => ({ tenantId: T, memberId: M, connector: 'lake', tool: 'lake_admission_stats', outcome, ...extra });

describe('REQ-OPS-005 数据平面依据错误码与 Server-Timing 生成数据湖指标', () => {
  it('counts queries by tool and outcome (error codes without the lake- prefix) and suppressed cells', () => {
    const t = new LakeTelemetry();
    t.observe(obs('ok', { nullCells: 3 }));
    t.observe(obs('lake-narrow'));
    t.observe(obs('budget-daily'));
    expect(t.snapshot()).toMatchObject({
      guling_lake_queries_total: { 'tool=lake_admission_stats,outcome=ok': 1, 'tool=lake_admission_stats,outcome=narrow': 1, 'tool=lake_admission_stats,outcome=budget-daily': 1 },
      guling_lake_cells_suppressed_total: { 'tool=lake_admission_stats': 3 },
    });
  });

  it('a narrow burst (≥ 5 in 10 minutes) adds one per member per 10 minutes and logs lake.narrow-burst without values', () => {
    let now = 0;
    const logs: Record<string, unknown>[] = [];
    const t = new LakeTelemetry({ log: (e) => void logs.push(e), now: () => now });
    for (let i = 0; i < 9; i++) t.observe(obs('lake-narrow'));
    expect(t.snapshot().guling_lake_narrow_bursts_total).toEqual({ '': 1 });
    expect(logs.filter((l) => l.event === 'lake.narrow-burst')).toEqual([{ level: 'info', event: 'lake.narrow-burst', tenantId: T, memberId: M, count: 5 }]);
    now += 11 * 60_000;
    for (let i = 0; i < 5; i++) t.observe(obs('lake-narrow'));
    expect(t.snapshot().guling_lake_narrow_bursts_total).toEqual({ '': 2 });
  });

  it('source disabled: one alert per tenant per 10 minutes; aggregate violations counted per connector', () => {
    let now = 0;
    const logs: Record<string, unknown>[] = [];
    const t = new LakeTelemetry({ log: (e) => void logs.push(e), now: () => now });
    t.observe(obs('lake-source-disabled'));
    t.observe(obs('lake-source-disabled'));
    now += 11 * 60_000;
    t.observe(obs('lake-source-disabled'));
    expect(logs.filter((l) => l.event === 'lake.source-disabled')).toHaveLength(2);
    expect(logs.find((l) => l.event === 'lake.source-disabled')).toEqual({ level: 'alert', event: 'lake.source-disabled', tenantId: T, tool: 'lake_admission_stats' });
    t.observe(obs('aggregate-violation'));
    expect(t.snapshot().guling_pep_aggregate_violations_total).toEqual({ 'connector=lake': 1 });
  });
});
