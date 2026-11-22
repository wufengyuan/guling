// Spec 027 T011 (with spec 023, AC2): disclosures of the lake connector's handles — a root session's row-level
// encounter list registers each newly minted `lake:` handle it hands over; the discharge notes (a handle as input),
// aggregates and the dictionary register none. Real bus pieces, real lake connector, fake lake driver. Synthetic data.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lakeBus, type LakeBus } from './lake-bus.ts';

let b: LakeBus;
beforeAll(async () => {
  b = await lakeBus();
  Object.assign(b.ctx, { purpose: 'clinical', instanceClass: 'space', evaluation: false, instanceTrial: false, regularMember: true, sessionKind: 'standard', config: { toolAllowlist: { member: ['lake_icd_lookup', 'lake_admission_stats', 'lake_los_stats', 'lake_encounter_list', 'lake_discharge_notes'] }, defaultScope: 'space' } });
});
afterAll(async () => b.close());

describe('REQ-DP-004 lake: 句柄的披露（规格 027 T011）', () => {
  it('REQ-DP-004 encounter_list 根会话为每个新生成并交出的 lake: 句柄登记披露；discharge_notes、聚合与字典不登记', async () => {
    const r = await b.call('lake_encounter_list', { ward: 'C3', from: '2026-01', to: '2026-06' });
    expect(r.isError, r.text).toBe(false);
    const shown = new Set([...r.text.matchAll(/h_[a-z2-7]{20}/g)].map((m) => m[0]));
    expect(shown.size).toBeGreaterThan(0);
    expect(b.disclosures).toHaveLength(1);
    expect(b.disclosures[0]).toMatchObject({ sessionId: 'session-1', connector: 'lake', tool: 'encounter_list', scope: 'space' });
    expect(new Set(b.disclosures[0]!.handles)).toEqual(shown);
    const patient = JSON.parse(r.text).rows[0].patient as string;
    const before = b.disclosures.flatMap((d) => d.handles).length;
    await b.call('lake_discharge_notes', { patient });
    await b.call('lake_admission_stats', { from: '2026-01', to: '2026-03' });
    await b.call('lake_icd_lookup', { prefix: 'I5' });
    expect(b.disclosures.flatMap((d) => d.handles).length).toBe(before);
  });
});
