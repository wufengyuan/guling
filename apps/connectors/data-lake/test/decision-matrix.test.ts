// Spec 027 AC11 / AC13 / AC17: "判定正确" — purpose × instance class × template × scope × row scope, against the expected
// table in decision-matrix.expected.ts (written separately; changes need a security review). Real bus pieces, real
// lake connector, fake lake driver. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ToolContext } from '@guling/core';
import { AUTHORING_IDENTIFIER_TEXT, INSTANCE_CLASSES, NONPROD, RESEARCH_NOTES_WITHOUT_PATIENT, ROOT, ROW_SCOPE, SCOPE, type Expected, type Purpose, type Template } from './decision-matrix.expected.ts';
import { LAKE_TOOLS, lakeBus, T, type LakeBus } from './lake-bus.ts';

const ARGS: Record<Template, Record<string, unknown>> = {
  lake_icd_lookup: { prefix: 'I5' },
  lake_admission_stats: { from: '2026-01', to: '2026-03' },
  lake_los_stats: { from: '2026-01', to: '2026-06' },
  lake_encounter_list: { ward: 'C3', from: '2026-01', to: '2026-06' },
  lake_discharge_notes: { patient: '' }, // filled with a handle from encounter_list
};
const CONFIG = { toolAllowlist: { member: LAKE_TOOLS }, defaultScope: 'space', authoringToolAllowlist: LAKE_TOOLS.map((t) => ({ entryId: 'lake', tool: t.slice(5) })) };
const CLASS_CTX: Record<keyof typeof INSTANCE_CLASSES, Partial<ToolContext>> = {
  personal: { instanceClass: 'personal', turnActive: true, domainOnly: true },
  'space (production)': { instanceClass: 'space' },
  authoring: { instanceClass: 'authoring', sessionKind: 'authoring', turnActive: true },
  'trial pool': { instanceClass: 'trial', instanceTrial: true, presetKind: 'draft', presetAuthor: true },
  evaluation: { instanceClass: 'space', evaluation: true },
  'class missing': { instanceClass: undefined },
};
const BASE: Partial<ToolContext> = { purpose: 'clinical', instanceClass: 'space', evaluation: false, instanceTrial: false, regularMember: true, presetKind: null, presetAuthor: false, sessionKind: 'standard', turnActive: false, domainOnly: false, grantId: null, breakGlassId: null };

let b: LakeBus;
let patientHandle = '';
beforeAll(async () => {
  b = await lakeBus();
  Object.assign(b.ctx, BASE, { config: CONFIG });
  patientHandle = JSON.parse((await b.call('lake_encounter_list', ARGS.lake_encounter_list)).text).rows[0].patient;
});
afterAll(async () => b.close());

function setCtx(over: Partial<ToolContext>): void {
  for (const k of Object.keys(b.ctx)) delete (b.ctx as Record<string, unknown>)[k];
  Object.assign(b.ctx, BASE, { config: CONFIG }, over);
}

async function check(name: string, tool: Template, args: Record<string, unknown>, e: Expected, listed: string[]): Promise<void> {
  const before = b.driver.calls.length;
  const r = await b.call(tool, args);
  expect(listed.includes(tool), `${name}: tools/list`).toBe(e.listed);
  expect(b.driver.calls.length > before, `${name}: connector called`).toBe(e.called);
  if (e.decision === 'deny') {
    expect(r, name).toEqual({ isError: true, text: e.text });
    return;
  }
  expect(r.isError, `${name}: ${r.text}`).toBe(false);
  const audit = b.audits.filter((a) => a.type === 'tool.called').at(-1)!.after as Record<string, unknown>;
  expect(audit, name).toMatchObject({ decision: e.decision, level: e.level, sourceRole: e.sourceRole, revision: 'syn-1' });
  const call = b.driver.calls.at(-1)!;
  expect(call.role, `${name}: data source role`).toBe(e.sourceRole);
  const out = JSON.parse(r.text);
  if (out.rows !== undefined && out.rows.length > 0) {
    const row = out.rows[0] as Record<string, unknown>;
    for (const f of e.redactedFields ?? []) expect(row[f], `${name}: ${f} redacted`).toBe('[已裁剪：L3]');
    for (const f of e.handleFields ?? []) expect(String(row[f]), `${name}: ${f} handle`).toMatch(/^h_[a-z2-7]{20}$/);
    expect(r.text, `${name}: no record number or synthetic name`).not.toMatch(/SY[NE]\d{8}|测试[甲乙丙丁戊己庚辛壬癸]/);
  }
  if (out.cells !== undefined) expect(audit.aggregate, name).toMatchObject({ cells: out.cells.length });
}

describe('REQ-DP-007 判定正确：实例类别 × 模板 × 范围', () => {
  for (const [cls, kind] of Object.entries(INSTANCE_CLASSES) as [keyof typeof INSTANCE_CLASSES, 'root' | 'nonprod'][]) {
    for (const purpose of ['clinical', 'qc_audit', 'research'] as Purpose[]) {
      it(`${cls} · ${purpose}`, async () => {
        setCtx({ ...CLASS_CTX[cls], purpose });
        const listed = await b.list();
        for (const tool of Object.keys(ROOT[purpose]) as Template[]) {
          const args = tool === 'lake_discharge_notes' ? { patient: patientHandle } : ARGS[tool];
          let e = kind === 'root' ? ROOT[purpose][tool] : NONPROD;
          if (cls === 'authoring' && (tool === 'lake_encounter_list' || tool === 'lake_discharge_notes')) e = { ...NONPROD, text: AUTHORING_IDENTIFIER_TEXT };
          await check(`${cls} · ${purpose} · ${tool}`, tool, args, e, listed);
        }
        if (kind === 'root' && purpose === 'research') await check(`${cls} · research · notes without patient`, 'lake_discharge_notes', {}, RESEARCH_NOTES_WITHOUT_PATIENT, listed);
        // Personal instances: the token level never exceeds L2 and the L3 role is never chosen.
        if (cls === 'personal') expect(b.driver.calls.every((c) => c.role !== 'L3')).toBe(true);
      });
    }
  }
});

describe('REQ-DP-007 实例类别缺失即拒绝统计型连接器', () => {
  it('no instance class (or the slow path) → not listed, denied, never called', async () => {
    setCtx({ instanceClass: undefined });
    expect((await b.list()).filter((t) => t.startsWith('lake_'))).toEqual([]);
    const before = b.driver.calls.length;
    for (const tool of LAKE_TOOLS) expect(await b.call(tool, ARGS.lake_icd_lookup)).toEqual({ isError: true, text: NONPROD.text });
    expect(b.driver.calls.length).toBe(before);
  });
});

describe('REQ-DP-007 评测实例不能访问统计型连接器', () => {
  it('evaluation true or unknown → denied', async () => {
    for (const evaluation of [true, undefined]) {
      setCtx({ instanceClass: 'space', evaluation });
      expect((await b.list()).filter((t) => t.startsWith('lake_'))).toEqual([]);
      expect(await b.call('lake_admission_stats', ARGS.lake_admission_stats)).toEqual({ isError: true, text: NONPROD.text });
    }
  });
});

describe('REQ-DP-007 统计型连接器只对个人、生产空间与执行者实例可用', () => {
  it('personal and production space list all five (clinical); authoring, trial, evaluation list none', async () => {
    for (const [cls, kind] of Object.entries(INSTANCE_CLASSES) as [keyof typeof INSTANCE_CLASSES, string][]) {
      setCtx(CLASS_CTX[cls]);
      expect((await b.list()).filter((t) => t.startsWith('lake_')).toSorted(), cls).toEqual(kind === 'root' ? [...LAKE_TOOLS].toSorted() : []);
    }
  });
});

const runScoped = async (over: Partial<ToolContext>) => {
  setCtx({ instanceClass: 'space', ...over });
  const r = await b.call('lake_encounter_list', ARGS.lake_encounter_list);
  expect(r.isError, r.text).toBe(false);
  return b.driver.calls.at(-1)!.sql[0]!;
};
describe('REQ-TEN-006 / REQ-TEN-007 范围列（encounter_list，synthetic-team）', () => {

  it('own → care team condition; space → none; regular-member break-glass raises; via a grant it does not', async () => {
    expect((await runScoped({ config: { ...CONFIG, defaultScope: 'own' } })).includes('care_team')).toBe(SCOPE.own.careTeamCondition);
    expect((await runScoped({})).includes('care_team')).toBe(SCOPE.space.careTeamCondition);
    const bg = { config: { ...CONFIG, defaultScope: 'own', breakGlassMaxMinutes: 60 }, breakGlassId: 'bg-1', breakGlassMinutes: 30, breakGlassElapsedSeconds: 10 };
    expect((await runScoped({ ...bg, regularMember: true })).includes('care_team')).toBe(SCOPE.breakGlassRegular.careTeamCondition);
    expect((await runScoped({ ...bg, regularMember: true, grantId: 'g-1' })).includes('care_team')).toBe(SCOPE.breakGlassViaGrant.careTeamCondition);
  });
});

describe('REQ-TEN-006 rowScope 列（space-only / none）', () => {
  it('space-only: own refused (text hidden, code audited), space served; none: refused for any scope', async () => {
    for (const [rowScope, entries] of [['space-only', ['own', 'space']], ['none', ['own', 'space']]] as const) {
      const bus = await lakeBus({ tenants: [{ tenant: T, source: 'synthetic-demo1', rowScope }] });
      try {
        Object.assign(bus.ctx, BASE);
        for (const scope of entries) {
          bus.ctx.config = { ...CONFIG, defaultScope: scope };
          const want = ROW_SCOPE[`${rowScope} ${scope}` as keyof typeof ROW_SCOPE];
          const r = await bus.call('lake_encounter_list', ARGS.lake_encounter_list);
          if ('ok' in want) {
            expect(r.isError, r.text).toBe(false);
            continue;
          }
          expect(r).toEqual({ isError: true, text: want.text });
          expect(bus.audits.filter((a) => a.type === 'tool.called').at(-1)!.after).toMatchObject({ connectorError: want.connectorError });
        }
      } finally {
        await bus.close();
      }
    }
  });
});
