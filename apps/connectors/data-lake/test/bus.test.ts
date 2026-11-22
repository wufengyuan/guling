// Spec 027 AC5: the lake connector behind the real catalog intake, invoker and PEP.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LAKE_TOOLS, lakeBus, type LakeBus } from './lake-bus.ts';

let b: LakeBus;
beforeAll(async () => {
  b = await lakeBus();
});
afterAll(async () => b.close());

describe('REQ-DP-001 lake 的全部模板经目录收录，无一被跳过', () => {
  it('all five templates, statistical, with revision; nothing skipped', () => {
    expect(b.catalog.list().map((t) => t.name).filter((n) => n.startsWith('lake_')).toSorted()).toEqual(LAKE_TOOLS.toSorted());
    expect(b.skipped).toEqual([]);
    for (const t of b.catalog.list().filter((x) => x.connector === 'lake')) expect(t).toMatchObject({ statistical: true, revision: 'syn-1' });
    expect(b.catalog.get('lake_admission_stats')!.aggregate).toBeDefined();
  });
});

describe('REQ-DP-007 每个模板经总线后的结果不超过 2000 字', () => {
  it('largest data, longest arguments, clinical (L2) and research (L1)', async () => {
    const calls: [string, Record<string, unknown>][] = [
      ['lake_icd_lookup', { prefix: 'I' }],
      ['lake_admission_stats', { from: '2026-01', to: '2026-12' }],
      ['lake_los_stats', { from: '2026-01', to: '2026-12', sex: '女' }],
      ['lake_encounter_list', { ward: 'C3', from: '2026-01', to: '2026-12', dx_group: '慢阻肺' }],
    ];
    for (const purpose of ['clinical', 'research'] as const) {
      b.ctx.purpose = purpose;
      for (const [tool, args] of calls) {
        const r = await b.call(tool, args);
        if (purpose === 'research' && tool === 'lake_encounter_list') {
          expect(r.isError).toBe(true);
          continue;
        }
        expect(r.isError, `${purpose} ${tool}: ${r.text}`).toBe(false);
        expect(r.text.length, tool).toBeLessThanOrEqual(2000);
        expect(() => JSON.parse(r.text)).not.toThrow();
      }
    }
    b.ctx.purpose = 'clinical';
    const list = JSON.parse((await b.call('lake_encounter_list', { ward: 'C3', from: '2026-01', to: '2026-12' })).text);
    const notes = await b.call('lake_discharge_notes', { patient: list.rows[0].patient });
    expect(notes.isError, notes.text).toBe(false);
    expect(notes.text.length).toBeLessThanOrEqual(2000);
  });
});
