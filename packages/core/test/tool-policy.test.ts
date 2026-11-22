import { describe, expect, it } from 'vitest';
import { rulePdp as decide, forbiddenTool, redact, statisticalIntakeProblem, toolMetaProblem, type PolicyInput, type ToolDescriptor } from '../src/index.ts';

const tool = (over: Partial<ToolDescriptor> = {}): ToolDescriptor => ({ name: 'his_lab_query', connector: 'his', tool: 'lab_query', title: '检验查询', kind: 'read', level: 'L2', ...over });
const input = (over: Partial<PolicyInput> = {}): PolicyInput => ({
  tool: tool(),
  roles: ['member', 'doctor'],
  toolAllowlist: { doctor: ['his_lab_query', 'his_order_draft'] },
  purpose: 'clinical',
  executor: null,
  identifyingArgs: false,
  scope: { space: 'own', breakGlass: false, breakGlassElapsedSeconds: 0, breakGlassMinutes: 0, breakGlassCap: 0, regularMember: true, viaGrant: false },
  ...over,
});

describe('REQ-DP-002 / REQ-DP-003 规则 PDP（规格 010 AC3）', () => {
  it('built-in ask_user is always allowed', () => {
    expect(decide(input({ tool: tool({ name: 'ask_user', connector: null, tool: 'ask_user', level: 'L0' }), toolAllowlist: {} })).decision).toBe('allow');
  });

  it('a connector tool needs a role in the space whose allowlist names it; no configuration means deny', () => {
    expect(decide(input()).decision).toBe('allow');
    expect(decide(input({ roles: ['member'] }))).toMatchObject({ decision: 'deny', reason: expect.stringContaining('未对你的角色开放') });
    expect(decide(input({ toolAllowlist: {} })).decision).toBe('deny');
  });

  it('platform-forbidden tools are denied even if allowlisted, by bus name or by the connector tool name', () => {
    expect(decide(input({ tool: tool({ name: 'x_bash', connector: 'x', tool: 'bash' }), toolAllowlist: { doctor: ['x_bash'] } })).decision).toBe('deny');
    expect(forbiddenTool('his_run_code')).toBe(true);
    expect(forbiddenTool('his_read')).toBe(true);
    expect(forbiddenTool('his_lab_query')).toBe(false);
    expect(forbiddenTool('emr_read_summary')).toBe(false);
    expect(forbiddenTool('mcp__guling__x_bash')).toBe(true);
    expect(forbiddenTool('mcp__guling__his_lab_query')).toBe(false);
  });

  it('REQ-DP-002 执行者规则：内置、写、工具子集、交出 L3 后的域外连接器、级别上限', () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const ex = (over: Partial<NonNullable<PolicyInput['executor']>> = {}) => ({ inDomain: true, tools: null, l3Served: false, connectorInDomain: true, ...over });
    expect(decide(input({ executor: ex(), tool: tool({ name: 'ask_user', connector: null, tool: 'ask_user', level: 'L0' }) })).decision).toBe('deny');
    expect(decide(input({ executor: ex(), tool: tool({ name: 'his_order_draft', tool: 'order_draft', kind: 'write' }) })).reason).toBe('执行者会话只能读取');
    expect(decide(input({ executor: ex({ tools: ['his_other'] }) })).reason).toBe('不在本次委派的工具范围内');
    expect(decide(input({ executor: ex({ tools: ['his_lab_query'] }) })).decision).toBe('allow');
    expect(decide(input({ executor: ex({ l3Served: true, connectorInDomain: false }) })).reason).toBe('执行者已看过高敏数据，不能调用域外连接器');
    expect(decide(input({ executor: ex({ l3Served: true }) })).decision).toBe('allow');
    // Allowlist still applies to executors.
    expect(decide(input({ executor: ex(), roles: ['member'] })).reason).toContain('未对你的角色开放');
    expect(decide(input({ executor: ex(), tool: tool({ level: 'L3' }) }))).toMatchObject({ decision: 'allow', allowedLevel: 'L3' });
    expect(decide(input({ executor: ex({ inDomain: false }), tool: tool({ level: 'L3' }) }))).toMatchObject({ decision: 'deny', allowedLevel: 'L2' });
  });

  it('purpose × level: research up to L1, clinical and qc_audit up to L2, L3 never in this step', () => {
    expect(decide(input({ purpose: 'research' })).decision).toBe('deny');
    expect(decide(input({ purpose: 'qc_audit' })).decision).toBe('allow');
    expect(decide(input({ tool: tool({ level: 'L3' }) })).decision).toBe('deny');
    expect(decide(input({ purpose: 'research', tool: tool({ level: 'L1' }) })).decision).toBe('allow');
  });

  it('a tool above the allowed level is redacted when some declared field is allowed, otherwise denied', () => {
    const t = tool({ level: 'L3', fieldLevels: { 'patients[].name': 'L3', 'patients[].ward': 'L1' } });
    expect(decide(input({ tool: t }))).toMatchObject({ decision: 'redact', allowedLevel: 'L2' });
    expect(decide(input({ tool: tool({ level: 'L3', fieldLevels: { 'patients[].name': 'L3' } }) })).decision).toBe('deny');
  });

  it('write tools need approval (after every deny rule)', () => {
    expect(decide(input({ tool: tool({ name: 'his_order_draft', tool: 'order_draft', kind: 'write' }) })).decision).toBe('needs_approval');
    expect(decide(input({ tool: tool({ name: 'his_order_draft', tool: 'order_draft', kind: 'write' }), roles: ['member'] })).decision).toBe('deny');
  });
});

describe('REQ-DP-002 字段裁剪（规格 010 AC3）', () => {
  const t = tool({ level: 'L3', fieldLevels: { 'patients[].ward': 'L1', 'patients[].labs': 'L2', 'patients[].labs[].note': 'L3', 'department.name': 'L1' } });

  it('replaces fields above the allowed level by path; uncovered leaves count at the tool level; same-named keys do not cover each other', () => {
    const out = redact(
      { department: { name: '心内科' }, patients: [{ name: '张某', ward: '3 病区', labs: [{ item: 'K', value: 3.5, note: '复查' }] }] },
      t,
      'L2',
    );
    expect(out.value).toEqual({
      department: { name: '心内科' },
      patients: [{ name: '[已裁剪：L3]', ward: '3 病区', labs: [{ item: 'K', value: 3.5, note: '[已裁剪：L3]' }] }],
    });
    expect(out.redacted).toBe(2);
  });

  it('a path on an object node covers its whole subtree; a more specific path may only raise the level', () => {
    const out = redact({ patients: [{ labs: [{ item: 'Na', note: 'x' }] }] }, t, 'L1');
    expect(out.value).toEqual({ patients: [{ labs: [{ item: '[已裁剪：L2]', note: '[已裁剪：L3]' }] }] });
  });

  it('keys named like Object.prototype members never borrow a level (top level, nested, in arrays)', () => {
    const leaky = JSON.parse('{"constructor":"甲","toString":{"x":"乙"},"__proto__":{"y":"丙"},"valueOf":["丁"],"department":{"hasOwnProperty":"戊"},"patients":[{"constructor":"己"}]}');
    const out = redact(leaky, t, 'L2');
    for (const secret of ['甲', '乙', '丙', '丁', '戊', '己']) expect(JSON.stringify(out.value)).not.toContain(secret);
    expect(out.redacted).toBe(6);
  });

  it('a literal key spelled like a declared path does not borrow its level', () => {
    const out = redact({ 'department.name': '张某', 'patients[].ward': '李某', department: { 'name.x': '王某' } }, t, 'L2');
    expect(out.value).toEqual({ 'department.name': '[已裁剪：L3]', 'patients[].ward': '[已裁剪：L3]', department: { 'name.x': '[已裁剪：L3]' } });
  });

  it('an invalid level in the declaration is ignored (the tool level applies)', () => {
    const out = redact({ a: '张某' }, tool({ level: 'L3', fieldLevels: { a: 'L9' as never } }), 'L2');
    expect(out.value).toEqual({ a: '[已裁剪：L3]' });
  });

  it('nothing to redact when the tool level is allowed', () => {
    expect(redact({ a: 1 }, tool({ level: 'L1' }), 'L2')).toEqual({ value: { a: 1 }, redacted: 0 });
  });
});

describe('REQ-DP-001 工具声明校验（规格 010 AC1）', () => {
  it('accepts a well-formed declaration', () => {
    expect(toolMetaProblem({ kind: 'read', level: 'L2', fieldLevels: { 'patients[].ward': 'L1', 'a.b': 'L2' } })).toBeUndefined();
  });
  it('rejects unknown kinds and levels, bad paths, and any field level above the tool level', () => {
    expect(toolMetaProblem({ kind: 'delete', level: 'L1' })).toMatch(/kind/);
    expect(toolMetaProblem({ kind: 'read', level: 'L4' })).toMatch(/level/);
    expect(toolMetaProblem({ kind: 'read', level: 'L2', fieldLevels: { 'a..b': 'L1' } })).toMatch(/path/);
    expect(toolMetaProblem({ kind: 'read', level: 'L1', fieldLevels: { name: 'L3' } })).toMatch(/above/);
    expect(toolMetaProblem(undefined)).toMatch(/missing/);
  });
});

const handle = (type: string, raw: string) => `h_${type}_${raw}`; // stand-in: the bus passes a real collector

describe('REQ-DP-004 标识声明与句柄化（规格 012 AC1/AC2）', () => {
  const t = tool({ level: 'L3', fieldLevels: { total: 'L1', 'patients[].bed': 'L2', 'patients[].name': 'L3' }, identifiers: { 'patients[].mrn': 'patient' } });

  it('validates identifiers and handle parameters', () => {
    expect(toolMetaProblem({ kind: 'read', level: 'L3', identifiers: { 'patients[].mrn': 'patient' }, handleParams: { patient: 'patient' } })).toBeUndefined();
    expect(toolMetaProblem({ kind: 'read', level: 'L1', identifiers: { mrn: 'patient' } })).toMatch(/L2/);
    expect(toolMetaProblem({ kind: 'read', level: 'L2', identifiers: { 'a..b': 'patient' } })).toMatch(/path/);
    expect(toolMetaProblem({ kind: 'read', level: 'L2', identifiers: { mrn: 'Patient!' } })).toMatch(/type/);
    expect(toolMetaProblem({ kind: 'read', level: 'L2', handleParams: { 'a.b': 'patient' } })).toMatch(/param/);
    expect(toolMetaProblem({ kind: 'read', level: 'L2', handleParams: [] })).toMatch(/object/);
    const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, 'patient']));
    expect(toolMetaProblem({ kind: 'read', level: 'L2', identifiers: many })).toMatch(/too many/);
    expect(toolMetaProblem({ kind: 'read', level: 'L2', handleParams: many })).toMatch(/too many/);
  });

  it('replaces identifiers with handles (L2) for clinical, whatever covers them; other fields are redacted as before', () => {
    const out = redact({ total: 1, patients: [{ mrn: 'SYN00000001', name: '测试甲01', bed: 'C3-01' }, { mrn: 42, name: 'x', bed: 'C3-02' }] }, t, 'L2', handle);
    expect(out.value).toEqual({ total: 1, patients: [{ mrn: 'h_patient_SYN00000001', name: '[已裁剪：L3]', bed: 'C3-01' }, { mrn: 'h_patient_42', name: '[已裁剪：L3]', bed: 'C3-02' }] });
    const covered = redact({ p: { mrn: 'SYN1' } }, tool({ level: 'L3', fieldLevels: { p: 'L3' }, identifiers: { 'p.mrn': 'patient' } }), 'L2', handle);
    expect(covered.value).toEqual({ p: { mrn: 'h_patient_SYN1' } });
  });

  it('research: handles are redacted at L2; without a handle service identifiers are redacted at L3', () => {
    expect(redact({ patients: [{ mrn: 'SYN1' }] }, t, 'L1', handle).value).toEqual({ patients: [{ mrn: '[已裁剪：L2]' }] });
    expect(redact({ patients: [{ mrn: 'SYN1' }] }, t, 'L2').value).toEqual({ patients: [{ mrn: '[已裁剪：L3]' }] });
  });

  it('empty, over-long and non-scalar identifier values are redacted, never handled', () => {
    const out = redact({ patients: [{ mrn: '' }, { mrn: 'x'.repeat(1025) }, { mrn: { id: 'SYN1' } }, { mrn: ['SYN1'] }, { mrn: true }, { mrn: Number.NaN }] }, t, 'L2', handle);
    expect(JSON.stringify(out.value)).not.toContain('SYN1');
    expect((out.value as { patients: { mrn: string }[] }).patients.every((p) => p.mrn === '[已裁剪：L3]')).toBe(true);
    expect(out.redacted).toBe(6);
  });

  it('a tool declaring identifiers never takes the "level allowed" shortcut', () => {
    const l2 = tool({ level: 'L2', identifiers: { mrn: 'patient' } });
    expect(redact({ mrn: 'SYN1', value: 3 }, l2, 'L2', handle).value).toEqual({ mrn: 'h_patient_SYN1', value: 3 });
  });

  it('identifiers count as allowed L2 fields when deciding between redact and deny', () => {
    const onlyIds = tool({ level: 'L3', identifiers: { mrn: 'patient' } });
    expect(decide(input({ tool: onlyIds })).decision).toBe('redact');
    expect(decide(input({ tool: onlyIds, purpose: 'research' })).decision).toBe('deny');
  });
});

const agg = (over: Record<string, unknown> = {}) => ({
  cells: 'cells',
  count: 'n',
  grid: [{ key: 'ward', values: ['C3', 'R2', 'E5'], collapsedBy: 'ward' }, { key: 'month', months: ['from', 'to'] }],
  totals: ['total'],
  minCell: 10,
  base: 5,
  ...over,
});
const meta = (over: Record<string, unknown> = {}, aggOver: Record<string, unknown> = {}) => ({ kind: 'read', level: 'L1', aggregate: agg(aggOver), ...over });
// Spec 027 AC8 / AC10: the aggregate declaration, the revision and the statistical connector intake.
describe('REQ-DP-002 统计型连接器的声明（规格 027 AC8）', () => {
  const params = ['from', 'to', 'ward', 'dx_group'];

  it('REQ-DP-002 aggregate 声明要求最小格为取整基数的整数倍', () => {
    expect(toolMetaProblem(meta(), params)).toBeUndefined();
    expect(toolMetaProblem(meta({}, { minCell: 12, base: 5 }), params)).toMatch(/multiple/);
    expect(toolMetaProblem(meta({}, { minCell: 9 }), params)).toMatch(/minCell/);
    expect(toolMetaProblem(meta({}, { minCell: 1005, base: 5 }), params)).toMatch(/minCell/);
    expect(toolMetaProblem(meta({}, { base: 4, minCell: 12 }), params)).toMatch(/base/);
    expect(toolMetaProblem(meta({}, { base: 5.5 }), params)).toMatch(/base/);
  });

  it('checks the grid, the key names, the parameter references and the limits', () => {
    expect(toolMetaProblem(meta({}, { grid: [] }), params)).toMatch(/grid/);
    expect(toolMetaProblem(meta({}, { grid: [1, 2, 3, 4].map((i) => ({ key: `d${i}`, values: ['a'] })) }), params)).toMatch(/grid/);
    expect(toolMetaProblem(meta({}, { grid: [{ key: 'ward', values: [] }] }), params)).toMatch(/values/);
    expect(toolMetaProblem(meta({}, { grid: [{ key: 'ward', values: Array.from({ length: 65 }, (_, i) => `v${i}`) }] }), params)).toMatch(/values/);
    expect(toolMetaProblem(meta({}, { grid: [{ key: 'ward', values: ['C3'], collapsedBy: 'nope' }] }), params)).toMatch(/parameter/);
    expect(toolMetaProblem(meta({}, { grid: [{ key: 'month', months: ['from', 'until'] }] }), params)).toMatch(/parameter/);
    expect(toolMetaProblem(meta({}, { grid: [{ key: 'month', values: ['a'], months: ['from', 'to'] }] }), params)).toMatch(/grid/);
    expect(toolMetaProblem(meta({}, { count: 'ward' }), params)).toMatch(/distinct/);
    expect(toolMetaProblem(meta({}, { metrics: ['n'] }), params)).toMatch(/distinct/);
    expect(toolMetaProblem(meta({}, { metrics: Array.from({ length: 9 }, (_, i) => `m${i}`) }), params)).toMatch(/metrics/);
    expect(toolMetaProblem(meta({}, { totals: ['a', 'b', 'c', 'd', 'e'] }), params)).toMatch(/totals/);
    expect(toolMetaProblem(meta({}, { cells: 'a..b' }), params)).toMatch(/cells/);
    expect(toolMetaProblem(meta({}, { extra: 1 }), params)).toMatch(/unknown key/);
    // Without the input schema the references cannot be checked: refused (fail closed).
    expect(toolMetaProblem(meta())).toMatch(/input schema/);
  });

  it('an aggregate tool is a read tool without identifiers or handle parameters', () => {
    expect(toolMetaProblem(meta({ kind: 'write' }), params)).toMatch(/read/);
    expect(toolMetaProblem(meta({ level: 'L2', identifiers: { 'cells[].x': 'patient' } }), params)).toMatch(/identifiers/);
    expect(toolMetaProblem(meta({ handleParams: { ward: 'patient' } }), params)).toMatch(/identifiers/);
  });

  it('REQ-AUD-001 revision 格式', () => {
    expect(toolMetaProblem({ kind: 'read', level: 'L0', revision: 'syn-1' })).toBeUndefined();
    expect(toolMetaProblem({ kind: 'read', level: 'L0', revision: 'a b' })).toMatch(/revision/);
    expect(toolMetaProblem({ kind: 'read', level: 'L0', revision: 'x'.repeat(33) })).toMatch(/revision/);
    expect(toolMetaProblem({ kind: 'read', level: 'L0', revision: 1 })).toMatch(/revision/);
  });

  it('REQ-DP-002 统计型连接器的 L1 工具必须声明 aggregate', () => {
    const reg = { statistical: true, l0Tools: ['icd_lookup'] };
    expect(statisticalIntakeProblem('admission_stats', meta(), reg)).toBeUndefined();
    expect(statisticalIntakeProblem('admission_stats', { kind: 'read', level: 'L1' }, reg)).toBe('statistical-without-aggregate');
    // Row-level tools (L2, L3) are not aggregate tools: the PDP and redaction govern them.
    expect(statisticalIntakeProblem('encounter_list', { kind: 'read', level: 'L3' }, reg)).toBeUndefined();
    // Not statistical: nothing extra.
    expect(statisticalIntakeProblem('admission_stats', { kind: 'read', level: 'L1' }, {})).toBeUndefined();
  });

  it('REQ-DP-002 统计型连接器只收录部署清单中的 L0 工具', () => {
    const reg = { statistical: true, l0Tools: ['icd_lookup'] };
    expect(statisticalIntakeProblem('icd_lookup', { kind: 'read', level: 'L0' }, reg)).toBeUndefined();
    expect(statisticalIntakeProblem('patient_dump', { kind: 'read', level: 'L0' }, reg)).toBe('statistical-l0-not-allowed');
    expect(statisticalIntakeProblem('icd_lookup', { kind: 'read', level: 'L0' }, { statistical: true })).toBe('statistical-l0-not-allowed');
  });
});

describe('REQ-DP-007 统计型连接器不能登记写工具', () => {
  it('any tool of a statistical connector whose kind is not read is refused at intake', () => {
    const reg = { statistical: true, l0Tools: ['icd_lookup'] };
    for (const level of ['L0', 'L1', 'L2', 'L3']) expect(statisticalIntakeProblem('icd_lookup', { kind: 'write', level }, reg), level).toBe('statistical-not-read');
    expect(statisticalIntakeProblem('encounter_list', { kind: 'read', level: 'L3' }, reg)).toBeUndefined();
    expect(statisticalIntakeProblem('order', { kind: 'write', level: 'L2' }, {})).toBeUndefined();
  });
});
