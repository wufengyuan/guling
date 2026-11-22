// Spec 027 AC4 / AC5: the declarative view catalog — category floors, view rules, filter and order columns, grids,
// derived `_meta.guling` and expected grants. Synthetic catalog only.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { IDENTIFYING_PARAM_WORDS, toolMetaProblem } from '@guling/core';
import { checkCatalog, expectedGrants, IDENTIFYING_WORDS, toolMeta } from '../src/catalog.ts';

const raw = () => JSON.parse(readFileSync(new URL('../catalog/synthetic.json', import.meta.url), 'utf8'));
const mutate = (fn: (c: any) => void) => {
  const c = raw();
  fn(c);
  return () => checkCatalog(c);
};

describe('REQ-DP-007 合成目录（规格 027 设计"合成目录"）', () => {
  it('the synthetic catalog passes and is frozen', () => {
    const c = checkCatalog(raw());
    expect(Object.keys(c.templates).toSorted()).toEqual(['admission_stats', 'discharge_notes', 'encounter_list', 'icd_lookup', 'los_stats']);
    expect(Object.isFrozen(c.views.encounters!.columns.name)).toBe(true);
  });

  it('the identifying word list equals core\'s (the connector may not import core)', () => {
    expect([...IDENTIFYING_WORDS]).toEqual([...IDENTIFYING_PARAM_WORDS]);
  });

  it('derives _meta.guling the bus accepts (grid, field levels, identifiers, handle parameters, revision)', () => {
    const c = checkCatalog(raw());
    expect(toolMeta(c, 'admission_stats')).toEqual({
      kind: 'read', level: 'L1', revision: 'syn-1',
      aggregate: { cells: 'cells', count: 'n', grid: [{ key: 'ward', values: ['C3', 'R2', 'E5'], collapsedBy: 'ward' }, { key: 'month', months: ['from', 'to'] }], totals: ['total'], minCell: 10, base: 5 },
    });
    expect(toolMeta(c, 'los_stats').aggregate).toMatchObject({ grid: [{ key: 'dxGroup', values: expect.any(Array) }, { key: 'ageBand', values: ['18-39', '40-59', '60-79', '80+'] }], metrics: ['avgLos'] });
    expect(toolMeta(c, 'encounter_list')).toMatchObject({
      level: 'L3',
      identifiers: { 'rows[].patient': 'patient', 'rows[].encounter': 'encounter' },
      fieldLevels: { 'rows[].name': 'L3', 'rows[].ward': 'L2', 'rows[].dxCode': 'L2', truncated: 'L2' },
    });
    expect(toolMeta(c, 'discharge_notes')).toMatchObject({ level: 'L3', identifiers: { 'rows[].encounter': 'encounter' }, handleParams: { patient: 'patient' }, fieldLevels: { 'rows[].note': 'L3', 'rows[].dischargedOn': 'L2' } });
    expect(toolMeta(c, 'icd_lookup')).toEqual({ kind: 'read', level: 'L0', revision: 'syn-1', fieldLevels: { 'rows[].code': 'L0', 'rows[].title': 'L0', truncated: 'L0' } });
    const params: Record<string, string[]> = { admission_stats: ['from', 'to', 'ward', 'dx_group'], los_stats: ['from', 'to', 'sex'], encounter_list: ['ward', 'from', 'to', 'dx_group'], discharge_notes: ['patient'], icd_lookup: ['prefix'] };
    for (const name of Object.keys(c.templates)) expect(toolMetaProblem(toolMeta(c, name), params[name]), name).toBeUndefined();
  });

  it('expected grants: Ln reads columns ≤ Ln; L2 / L3 also read the identifier columns', () => {
    const c = checkCatalog(raw());
    const e = expectedGrants(c.views.encounters!);
    expect(e.L1).toEqual([]);
    expect(e.L2.toSorted()).toEqual(['admitted_on', 'age_band', 'care_team', 'dx_code', 'dx_group', 'encounter_key', 'los_days', 'patient_key', 'sex', 'ward']);
    expect(e.L3).toHaveLength(12);
    expect(expectedGrants(c.views.deid_encounters!).L1).toHaveLength(7);
    expect(expectedGrants(c.views.discharge_notes!).L2.toSorted()).toEqual(['care_team', 'discharged_on', 'encounter_key', 'patient_key']);
  });
});

describe('REQ-DP-007 目录拒绝低于类别下限的列', () => {
  it.each([
    ['identity at L2', (c: any) => (c.views.encounters.columns.name.level = 'L2')],
    ['free text at L2', (c: any) => (c.views.discharge_notes.columns.note.level = 'L2')],
    ['demographic at L1 in a person view', (c: any) => (c.views.encounters.columns.sex.level = 'L1')],
    ['special at L2', (c: any) => (c.views.encounters.columns.special_flag.level = 'L2')],
    ['organisation at L0', (c: any) => (c.views.encounters.columns.care_team.level = 'L0')],
  ])('%s', (_n, fn) => expect(mutate(fn)).toThrow(/floor/));

  it.each([
    ['a deidentified view with an L2 column', (c: any) => (c.views.deid_encounters.columns.ward.level = 'L2'), /≤ L1/],
    ['a deidentified view with an identifier', (c: any) => (c.views.deid_encounters.columns.pid = { level: 'L3', category: 'identity', identifier: 'patient' }), /≤ L1/],
    ['a deidentified view without its pseudonym', (c: any) => delete c.views.deid_encounters.columns.pid, /pseudonym/],
    ['a reference view with an L1 encounter column', (c: any) => (c.views.icd_dictionary.columns.chapter = { level: 'L2', category: 'encounter' }), /reference/],
    ['a person view identifier at L2', (c: any) => (c.views.encounters.columns.patient_key = { level: 'L3', category: 'diagnosis', identifier: 'patient' }), /L3 identity/],
    ['an unknown key', (c: any) => (c.views.encounters.extra = 1), /unknown key/],
    ['an unknown category', (c: any) => (c.views.encounters.columns.ward.category = 'x'), /category/],
  ])('view rule: %s', (_n, fn, re) => expect(mutate(fn)).toThrow(re));
});

describe('REQ-DP-007 过滤与排序列不得高于服务级别或为特殊类别', () => {
  it.each([
    ['person rows filtering an L3 column', (c: any) => c.templates.encounter_list.filters.push({ param: 'ward', column: 'special_flag', op: 'eq' }), /.+/],
    ['ordering by free text', (c: any) => (c.templates.discharge_notes.orderBy = ['note']), /free_text/],
    ['ordering by a non-identifier identity column', (c: any) => (c.templates.encounter_list.orderBy = ['name']), /identity/],
    ['filtering an identifier without a handle parameter', (c: any) => {
      c.templates.encounter_list.params.code = { kind: 'enum', values: ['x'], required: false };
      c.templates.encounter_list.filters.push({ param: 'code', column: 'encounter_key', op: 'eq' });
    }, /identifier/],
    ['an aggregate filtering a column above L1', (c: any) => {
      c.views.deid_encounters.columns.extra = { level: 'L2', category: 'diagnosis' };
    }, /≤ L1/],
    ['a reference rows template ordering by an L1 column (tool level L0)', (c: any) => {
      c.views.icd_dictionary.columns.chapter = { level: 'L1', category: 'organisation' };
      c.templates.icd_lookup.orderBy = ['chapter'];
    }, /service level/],
  ])('%s', (_n, fn, re) => expect(mutate(fn)).toThrow(re));
});

describe('REQ-DP-007 模板规则（规格 027 AC5）', () => {
  it.each([
    ['a dimension without a domain', (c: any) => (c.templates.los_stats.dims[0] = { key: 'dxGroup', column: 'los_days' }), /domain/],
    ['a metric without topCode', (c: any) => delete c.templates.los_stats.metrics.avgLos.topCode, /missing topCode/],
    ['minCell not a multiple of base', (c: any) => Object.assign(c.templates.admission_stats, { minCell: 12, base: 5 }), /multiple/],
    ['minCell below 10', (c: any) => Object.assign(c.templates.admission_stats, { minCell: 5, base: 5 }), /minCell/],
    ['a grid above maxCells', (c: any) => (c.templates.admission_stats.maxCells = 30), /maxCells/],
    ['three dimensions', (c: any) => c.templates.los_stats.dims.push({ key: 'sex', column: 'sex' }), /dimensions/],
    ['more than 3 quasi-identifiers', (c: any) => {
      c.templates.admission_stats.params.sex = { kind: 'enum', values: ['男'], required: false };
      c.templates.admission_stats.params.age = { kind: 'enum', values: ['18-39'], required: false };
      c.templates.admission_stats.filters.push({ param: 'sex', column: 'sex', op: 'eq' }, { param: 'age', column: 'age_band', op: 'eq' });
    }, /quasi/],
    ['person rows above 8 rows', (c: any) => (c.templates.encounter_list.maxRows = 9), /maxRows/],
    ['a person output below L2', (c: any) => {
      c.views.encounters.columns.team_name = { level: 'L1', category: 'organisation' };
      c.templates.encounter_list.output.team = { column: 'team_name' };
    }, /≥ L2/],
    ['five quasi-identifiers in the output', (c: any) => {
      c.views.encounters.columns.dx_group.quasi = true;
      c.templates.encounter_list.output.dxGroup = { column: 'dx_group' };
    }, /quasi/],
    ['outputting the scope column', (c: any) => (c.templates.encounter_list.output.team = { column: 'care_team' }), /scope/],
    ['maxChars above 300', (c: any) => (c.templates.discharge_notes.output.note.maxChars = 301), /maxChars/],
    ['a lone month parameter', (c: any) => c.templates.los_stats.filters.splice(1, 1), /month|filters nothing/],
    ['a free-text-looking non-handle parameter name', (c: any) => {
      c.templates.icd_lookup.params.patient_name = { kind: 'codePrefix', required: false };
      c.templates.icd_lookup.filters.push({ param: 'patient_name', column: 'title', op: 'prefix' });
    }, /identifying/],
    ['an unknown parameter kind', (c: any) => (c.templates.icd_lookup.params.prefix.kind = 'text'), /kind/],
    ['an aggregate on a person view', (c: any) => (c.templates.los_stats.view = 'encounters'), /deidentified|unknown/],
    ['a reserved tool name', (c: any) => (c.templates.guling_x = c.templates.icd_lookup), /bad name/],
    ['a bad revision', (c: any) => (c.revision = 'a b'), /revision/],
  ])('%s', (_n, fn, re) => expect(mutate(fn)).toThrow(re));
});

describe('REQ-DP-007 去标识视图中未泛化的个人级列不能作过滤或维度', () => {
  it.each([
    ['a personal column without a domain as a filter', (c: any) => {
      c.views.deid_encounters.columns.dx_code = { level: 'L1', category: 'diagnosis' };
      c.templates.los_stats.params.dx = { kind: 'enum', values: ['I50.0'], required: false };
      c.templates.los_stats.filters.push({ param: 'dx', column: 'dx_code', op: 'eq' });
    }],
    ['a code prefix on a personal column', (c: any) => {
      c.views.deid_encounters.columns.dx_code = { level: 'L1', category: 'diagnosis', values: ['I50.0'] };
      c.templates.los_stats.params.dx = { kind: 'codePrefix', required: false };
      c.templates.los_stats.filters.push({ param: 'dx', column: 'dx_code', op: 'prefix' });
    }],
    ['a personal column without a domain as a dimension', (c: any) => {
      c.views.deid_encounters.columns.los_band = { level: 'L1', category: 'encounter' };
      c.templates.los_stats.dims[1] = { key: 'losBand', column: 'los_band' };
    }],
  ])('%s', (_n, fn) => expect(mutate(fn)).toThrow(/generalised|domain/));

  it('the month column and columns with a domain stay allowed (the synthetic catalog passes)', () => {
    expect(() => checkCatalog(raw())).not.toThrow();
  });
});
