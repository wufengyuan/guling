// Spec 027 design "模板编译": SQL per template and visible level, projection, scope condition, placeholders only.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkCatalog } from '../src/catalog.ts';
import { careTeam, compileAggregate, compileRows, monthsOf } from '../src/compile.ts';

const catalog = checkCatalog(JSON.parse(readFileSync(new URL('../catalog/synthetic.json', import.meta.url), 'utf8')));
const S = 'svc_demo1';
const enc = { ward: 'C3', from: '2026-01', to: '2026-03' };

describe('REQ-DP-007 模板 SQL（快照）', () => {
  it('encounter_list at L1 / L2 / L3: identifiers from L2, name only at L3', () => {
    const at = (visible: 'L1' | 'L2' | 'L3') => compileRows(catalog, 'encounter_list', S, enc, { visible, scope: null }).sql;
    const tail = ` from "svc_demo1"."encounters" where "ward" = $1 and "admitted_on" >= $2::date and "admitted_on" <= $3::date order by "admitted_on", "encounter_key" limit 9`;
    expect(at('L1')).toBe(`select null as "patient", null as "encounter", null as "name", null as "sex", null as "age_band", null as "ward", null as "admitted_on", null as "los_days", null as "dx_code"${tail}`);
    expect(at('L2')).toBe(`select "patient_key" as "patient", "encounter_key" as "encounter", null as "name", "sex" as "sex", "age_band" as "age_band", "ward" as "ward", "admitted_on" as "admitted_on", "los_days" as "los_days", "dx_code" as "dx_code"${tail}`);
    expect(at('L3')).toBe(`select "patient_key" as "patient", "encounter_key" as "encounter", "name" as "name", "sex" as "sex", "age_band" as "age_band", "ward" as "ward", "admitted_on" as "admitted_on", "los_days" as "los_days", "dx_code" as "dx_code"${tail}`);
    expect(compileRows(catalog, 'encounter_list', S, enc, { visible: 'L2', scope: null }).values).toEqual(['C3', '2026-01-01', '2026-03-31']);
  });

  it('discharge_notes: the handle parameter as a value, newest first, note only at L3', () => {
    const r = compileRows(catalog, 'discharge_notes', S, { patient: 'SYN00000001' }, { visible: 'L2', scope: null });
    expect(r).toEqual({ sql: `select "encounter_key" as "encounter", "discharged_on" as "discharged_on", null as "note" from "svc_demo1"."discharge_notes" where "patient_key" = $1 order by "discharged_on" desc limit 4`, values: ['SYN00000001'] });
  });

  it('icd_lookup: prefix as a placeholder; admission_stats and los_stats: cells, query set and universe', () => {
    expect(compileRows(catalog, 'icd_lookup', S, { prefix: 'I5' }, { visible: 'L1', scope: null })).toEqual({ sql: `select "code" as "code", "title" as "title" from "svc_demo1"."icd_dictionary" where "code" like $1 || '%' order by "code" limit 21`, values: ['I5'] });
    const a = compileAggregate(catalog, 'admission_stats', S, { from: '2026-01', to: '2026-02', ward: 'C3' });
    expect(a.cells).toEqual({ sql: `select "ward"::text as "d0", to_char("adm_month", 'YYYY-MM') as "d1", count(distinct "pid")::integer as "n" from "svc_demo1"."deid_encounters" where "adm_month" >= $1::date and "adm_month" <= $2::date and "ward" = $3 group by 1, 2`, values: ['2026-01-01', '2026-02-28', 'C3'] });
    expect(a.population).toEqual({ sql: `select count(distinct "pid")::integer as "n" from "svc_demo1"."deid_encounters" where "adm_month" >= $1::date and "adm_month" <= $2::date and "ward" = $3`, values: ['2026-01-01', '2026-02-28', 'C3'] });
    // Security review L2: the complement universe covers the same month range with no other filter.
    expect(a.universe).toEqual({ sql: `select count(distinct "pid")::integer as "n" from "svc_demo1"."deid_encounters" where "adm_month" >= $1::date and "adm_month" <= $2::date`, values: ['2026-01-01', '2026-02-28'] });
    // Top-coded average: least(los_days, 30), the cap a placeholder too.
    expect(compileAggregate(catalog, 'los_stats', S, { from: '2026-01', to: '2026-06' }).cells).toEqual({
      sql: `select "dx_group"::text as "d0", "age_band"::text as "d1", count(distinct "pid")::integer as "n", avg(least("los_days", $3))::float8 as "m0" from "svc_demo1"."deid_encounters" where "adm_month" >= $1::date and "adm_month" <= $2::date group by 1, 2`,
      values: ['2026-01-01', '2026-06-30', 30],
    });
  });

  it('the own scope adds the care team condition (synthetic-team)', () => {
    const r = compileRows(catalog, 'encounter_list', S, enc, { visible: 'L2', scope: { column: 'care_team', team: 2 } });
    expect(r.sql).toContain(`and "care_team" = $4 order by`);
    expect(r.values.at(-1)).toBe(2);
  });
});

describe('REQ-DP-007 参数值只经占位符进入 SQL', () => {
  it('injection-shaped values never appear in the SQL text', () => {
    const evil = `C3'; drop table x; --`;
    const r = compileRows(catalog, 'encounter_list', S, { ...enc, ward: evil, dx_group: `" or 1=1 --` }, { visible: 'L2', scope: null });
    expect(r.sql).not.toContain('drop');
    expect(r.sql).not.toContain('1=1');
    expect(r.values).toContain(evil);
    expect(() => compileRows(catalog, 'encounter_list', 'svc_x"; --', enc, { visible: 'L2', scope: null })).toThrow(/schema/);
  });

  it('a range above 12 months, a reversed range or a malformed month refuses', () => {
    expect(() => monthsOf(catalog.templates.admission_stats!, { from: '2025-01', to: '2026-01' })).toThrow('结果过大，请缩小时间范围');
    expect(monthsOf(catalog.templates.admission_stats!, { from: '2025-02', to: '2026-01' })).toHaveLength(12);
    expect(() => monthsOf(catalog.templates.admission_stats!, { from: '2026-03', to: '2026-01' })).toThrow('参数不正确');
    expect(() => compileAggregate(catalog, 'admission_stats', S, { from: '2026-13', to: '2026-01' })).toThrow('参数不正确');
  });
});

describe('NFR-CMP-001 原语清单：数据湖诊疗组分配为非密码例外', () => {
  it('careTeam is SHA-256 first byte mod 3 (spec 011 / 021 non-cryptographic exception), stable per member', () => {
    const t = '11111111-1111-4111-8111-111111111111';
    const teams = new Set(Array.from({ length: 30 }, (_, i) => careTeam(t, `m-${i}`)));
    expect([...teams].every((x) => x >= 0 && x <= 2)).toBe(true);
    expect(teams.size).toBe(3);
    expect(careTeam(t, 'm-1')).toBe(careTeam(t, 'm-1'));
  });
});
