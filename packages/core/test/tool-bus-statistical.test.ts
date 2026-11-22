// Spec 027 AC6 / AC8 / AC10 / AC17: the PEP's checks of statistical connectors (aggregate review, source role, token
// level, audit fields, instance-class allow list). The design names tool-bus.test.ts; kept separate so the statistical
// fixture (fast path, context source) does not touch the slow-path fixture there.
import { describe, expect, it } from 'vitest';
import { REASON, type ConnectorResult } from '../src/index.ts';
import { admissionCells, calledAudits, losCells, statisticalBus } from './statistical-fixture.ts';

const AGG_REASON = '聚合结果未满足最小格要求';
const months = { from: '2026-01', to: '2026-02', ward: 'C3' };
const answer = (structured: unknown, extra: Partial<ConnectorResult> = {}): ConnectorResult => ({ structured, text: JSON.stringify(structured), sourceRole: 'L1', ...extra });

describe('NFR-SEC-003 聚合结果格数、键名或计数不合规即拒绝', () => {
  const cases: [string, unknown, Record<string, unknown>?][] = [
    ['n: 9', admissionCells((c, i) => (i === 0 ? { ...c, n: 9 } : c))],
    ['n: 11 (not a multiple of the base)', admissionCells((c, i) => (i === 0 ? { ...c, n: 11 } : c))],
    ["n: '10'", admissionCells((c, i) => (i === 0 ? { ...c, n: '10' } : c))],
    ['n missing', admissionCells((c, i) => (i === 0 ? { ward: c.ward, month: c.month } : c))],
    ['total: 7', { ...admissionCells(), total: 7 }],
    ['one cell too few', { cells: [{ ward: 'C3', month: '2026-01', n: 15 }], total: null }],
    ['one cell too many', { cells: [...(admissionCells().cells as unknown[]), { ward: 'C3', month: '2026-02', n: 10 }], total: null }],
    ['a repeated combination', { cells: [{ ward: 'C3', month: '2026-01', n: 15 }, { ward: 'C3', month: '2026-01', n: 10 }], total: null }],
    ['a collapsed dimension with another value', admissionCells((c, i) => (i === 0 ? { ...c, ward: 'R2' } : c))],
    ['a month outside the range', admissionCells((c, i) => (i === 1 ? { ...c, month: '2026-03' } : c))],
    ['an extra key (pid)', admissionCells((c, i) => (i === 0 ? { ...c, pid: 17 } : c))],
    ['an extra key (note)', admissionCells((c, i) => (i === 0 ? { ...c, note: '测试' } : c))],
    ['cells not an array', { cells: { a: 1 }, total: null }],
    ['from not a month', admissionCells(), { from: '2026-1', to: '2026-02', ward: 'C3' }],
    ['a range above 12 months', admissionCells(), { from: '2025-01', to: '2026-02', ward: 'C3' }],
  ];
  for (const [name, structured, args] of cases) {
    it(`admission_stats: ${name} → deny`, async () => {
      const f = await statisticalBus({ connector: () => answer(structured) });
      expect(await f.call('lake_admission_stats', args ?? months)).toEqual({ isError: true, text: AGG_REASON });
      expect(calledAudits(f.audits).at(-1)).toMatchObject({ decision: 'deny', reason: AGG_REASON, aggregate: { violation: true } });
      expect(f.logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'pep.aggregate-violation', connector: 'lake', tool: 'lake_admission_stats' }));
    });
  }

  it('los_stats: n null while a metric is a number, or a metric that is not a finite number → deny', async () => {
    for (const bad of [{ n: null, avgLos: 3.2 }, { avgLos: 'x' }, { avgLos: Number.POSITIVE_INFINITY }]) {
      const cells = losCells();
      cells[0] = { ...cells[0], ...bad };
      const f = await statisticalBus({ connector: () => answer({ cells, total: 80 }) });
      expect(await f.call('lake_los_stats', {})).toEqual({ isError: true, text: AGG_REASON });
    }
  });

  it('a compliant result keeps the decision; the audit counts the cells and the suppressed ones', async () => {
    const f = await statisticalBus({ connector: () => answer(admissionCells()) });
    const r = await f.call('lake_admission_stats', months);
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toEqual(admissionCells());
    expect(calledAudits(f.audits).at(-1)).toMatchObject({ decision: 'allow', aggregate: { cells: 2, nullCells: 1 } });
    // Not collapsed: all three wards.
    const g = await statisticalBus({ connector: () => answer({ cells: ['C3', 'R2', 'E5'].map((ward) => ({ ward, month: '2026-01', n: null })), total: null }) });
    expect((await g.call('lake_admission_stats', { from: '2026-01', to: '2026-01' })).isError).toBe(false);
    const h = await statisticalBus({ connector: () => answer({ cells: losCells(), total: 80 }) });
    expect((await h.call('lake_los_stats', {})).isError).toBe(false);
  });

  it('an error result carries no grid to review; its text is the bus\'s fixed text for the code (security M1)', async () => {
    const f = await statisticalBus({ connector: () => ({ text: '任意连接器文本', isError: true, errorCode: 'lake-narrow' }) });
    expect(await f.call('lake_admission_stats', months)).toEqual({ isError: true, text: '查询范围过窄，结果不予返回' });
  });
});

describe('REQ-DP-002 聚合结果的顶层多余键即拒绝', () => {
  it('an extra top-level key next to cells and total → deny', async () => {
    const f = await statisticalBus({ connector: () => answer({ ...admissionCells(), rows: [{ name: '测试甲01' }] }) });
    expect(await f.call('lake_admission_stats', months)).toEqual({ isError: true, text: AGG_REASON });
  });

  it('a nested extra key on the cells path → deny; the exact nested shape passes', async () => {
    const cells = [{ sex: '男', n: 20 }, { sex: '女', n: null }];
    const bad = await statisticalBus({ connector: () => answer({ data: { cells, total: null, note: 'x' } }) });
    expect(await bad.call('lake_nested_stats', {})).toEqual({ isError: true, text: AGG_REASON });
    const top = await statisticalBus({ connector: () => answer({ data: { cells, total: null }, extra: 1 }) });
    expect(await top.call('lake_nested_stats', {})).toEqual({ isError: true, text: AGG_REASON });
    const good = await statisticalBus({ connector: () => answer({ data: { cells, total: null } }) });
    expect((await good.call('lake_nested_stats', {})).isError).toBe(false);
  });

  it('a metric with more than one decimal → deny (a channel for hidden values)', async () => {
    const cells = losCells();
    cells[0] = { ...cells[0], avgLos: 4.55 };
    const f = await statisticalBus({ connector: () => answer({ cells, total: 80 }) });
    expect(await f.call('lake_los_stats', {})).toEqual({ isError: true, text: AGG_REASON });
  });
});

describe('REQ-DP-002 统计型连接器的错误文本不进入模型（只按错误码给固定文本）', () => {
  it('known codes → the bus\'s fixed texts; unknown or missing codes → "工具暂不可用"; the connector text never passes', async () => {
    const leak = '测试甲01 SYN10000001 详情';
    for (const [errorCode, text] of [['lake-narrow', '查询范围过窄，结果不予返回'], ['lake-unavailable', '数据湖暂不可用'], ['lake-invented', '工具暂不可用'], [undefined, '工具暂不可用']] as const) {
      const f = await statisticalBus({ connector: () => ({ text: leak, isError: true, ...(errorCode === undefined ? {} : { errorCode }) }) });
      const r = await f.call('lake_icd_lookup', {});
      expect(r, String(errorCode)).toEqual({ isError: true, text });
      expect(JSON.stringify(f.audits)).not.toContain('SYN10000001');
    }
    // A plain connector keeps the spec 011 behaviour (its fixed text shown when the level is visible).
    const plain = await statisticalBus({ connector: () => ({ text: '未找到患者', isError: true }) });
    expect(await plain.call('his_ward_list', {})).toEqual({ isError: true, text: '未找到患者' });
  });
});

describe('REQ-DP-002 越级的 sourceRole 即拒绝', () => {
  it('missing, malformed or above max(L1, level) → deny "服务暂不可用" with an alert', async () => {
    for (const [purpose, sourceRole] of [['research', undefined], ['research', 'L2'], ['research', 'L0'], ['clinical', 'L3'], ['clinical', 'admin']] as const) {
      const f = await statisticalBus({ ctx: { purpose }, connector: () => answer({ rows: [] }, sourceRole === undefined ? { sourceRole: undefined } : { sourceRole }) });
      expect(await f.call('lake_icd_lookup', { prefix: 'I' })).toEqual({ isError: true, text: REASON.unavailable });
      expect(f.logs).toContainEqual(expect.objectContaining({ level: 'alert', event: 'lake.source-role-invalid', connector: 'lake', tool: 'lake_icd_lookup' }));
    }
  });

  it('within the bound → allowed (research L1 at L1; clinical L2 at L2; a non-statistical connector needs none)', async () => {
    expect((await (await statisticalBus({ ctx: { purpose: 'research' }, connector: () => answer({ rows: [] }) })).call('lake_icd_lookup', {})).isError).toBe(false);
    expect((await (await statisticalBus({ connector: () => answer({ rows: [] }, { sourceRole: 'L2' }) })).call('lake_icd_lookup', {})).isError).toBe(false);
    expect((await (await statisticalBus({ connector: () => ({ structured: { wards: [] }, text: '{}' }) })).call('his_ward_list', {})).isError).toBe(false);
  });
});

describe('REQ-AUD-001 tool.called 记录 level、sourceRole、revision 与连接器错误码', () => {
  it('a statistical read: level, sourceRole and revision', async () => {
    const f = await statisticalBus({ connector: () => answer({ rows: [] }) });
    await f.call('lake_icd_lookup', { prefix: 'I' });
    expect(calledAudits(f.audits).at(-1)).toMatchObject({ decision: 'allow', level: 'L2', sourceRole: 'L1', revision: 'syn-1' });
  });

  it('a connector error: the code only, never its text', async () => {
    const f = await statisticalBus({ connector: () => ({ text: '数据湖暂不可用', isError: true, errorCode: 'lake-unavailable' }) });
    await f.call('lake_icd_lookup', { prefix: 'I' });
    const after = calledAudits(f.audits).at(-1)!;
    expect(after).toMatchObject({ connectorError: 'lake-unavailable', level: 'L2' });
    expect(JSON.stringify(after)).not.toContain('数据湖暂不可用');
  });

  it('REQ-DP-002 连接器令牌带本次判定的允许级别（个人实例 ≤ L2）', async () => {
    const f = await statisticalBus({ connector: () => answer({ rows: [] }) });
    await f.call('lake_icd_lookup', {});
    expect(f.calls.at(-1)!.claims.level).toBe('L2');
    const r = await statisticalBus({ ctx: { purpose: 'research' }, connector: () => answer({ rows: [] }) });
    await r.call('lake_icd_lookup', {});
    expect(r.calls.at(-1)!.claims.level).toBe('L1');
    const p = await statisticalBus({ ctx: { instanceClass: 'personal', turnActive: true, domainOnly: true }, connector: () => answer({ rows: [] }) });
    await p.call('lake_encounter_list', {});
    expect(p.calls.at(-1)!.claims.level).toBe('L2');
  });
});

describe('REQ-DP-007 统计型连接器只对个人、生产空间与执行者实例可用', () => {
  const statistical = ['lake_admission_stats', 'lake_los_stats', 'lake_icd_lookup', 'lake_encounter_list'];
  it('personal and production space instances see and call them', async () => {
    for (const ctx of [{ instanceClass: 'space' }, { instanceClass: 'personal', turnActive: true, domainOnly: true }]) {
      const f = await statisticalBus({ ctx, connector: () => answer({ rows: [] }) });
      expect(await f.list()).toEqual(expect.arrayContaining(statistical));
      expect((await f.call('lake_icd_lookup', {})).isError).toBe(false);
    }
  });

  it('REQ-DP-007 实例类别缺失即拒绝统计型连接器', async () => {
    for (const instanceClass of [undefined, '', 'future-class']) {
      const f = await statisticalBus({ ctx: { instanceClass } });
      expect(await f.list()).toEqual(['his_ward_list']);
      expect(await f.call('lake_icd_lookup', {})).toEqual({ isError: true, text: '该实例不能访问数据湖' });
      expect(f.calls).toEqual([]);
      expect(f.audits.at(-1)).toMatchObject({ type: 'tool.denied', after: { tool: 'lake_icd_lookup', decision: 'deny', reason: 'statistical-nonprod' } });
      // The plain connector is unaffected.
      expect((await f.call('his_ward_list', {})).isError).toBe(false);
    }
  });

  it('REQ-DP-007 评测实例不能访问统计型连接器', async () => {
    // Unknown evaluation flag counts as an evaluation instance.
    for (const evaluation of [true, undefined]) {
      const f = await statisticalBus({ ctx: { evaluation } });
      expect(await f.list()).toEqual(['his_ward_list']);
      expect(await f.call('lake_admission_stats', months)).toEqual({ isError: true, text: '该实例不能访问数据湖' });
    }
  });

  it('authoring and trial instances never reach them', async () => {
    const authoring = await statisticalBus({ ctx: { instanceClass: 'authoring', sessionKind: 'authoring', turnActive: true, config: { toolAllowlist: { member: ['lake_icd_lookup'] }, defaultScope: 'space', authoringToolAllowlist: [{ entryId: 'lake', tool: 'icd_lookup' }] } } });
    expect(await authoring.list()).toEqual([]);
    expect((await authoring.call('lake_icd_lookup', {})).isError).toBe(true);
    expect(authoring.calls).toEqual([]);
    const trial = await statisticalBus({ ctx: { instanceClass: 'trial', instanceTrial: true, presetKind: 'draft', presetAuthor: true } });
    expect(await trial.list()).not.toContain('lake_icd_lookup');
    expect(await trial.call('lake_icd_lookup', {})).toEqual({ isError: true, text: '该实例不能访问数据湖' });
    expect(trial.calls).toEqual([]);
  });
});

describe('REQ-DP-007 未声明的参数即校验失败', () => {
  it('a statistical tool called with an undeclared argument is refused before the connector', async () => {
    const f = await statisticalBus({ connector: () => answer({ rows: [] }) });
    expect(await f.call('lake_icd_lookup', { prefix: 'I', sql: 'select 1' })).toEqual({ isError: true, text: '参数不正确' });
    expect(f.calls).toEqual([]);
    expect((await f.call('lake_icd_lookup', { prefix: 'I' })).isError).toBe(false);
  });
});
