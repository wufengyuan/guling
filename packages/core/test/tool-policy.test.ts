import { describe, expect, it } from 'vitest';
import { decide, forbiddenTool, redact, toolMetaProblem, type PolicyInput, type ToolDescriptor } from '../src/index.ts';

const tool = (over: Partial<ToolDescriptor> = {}): ToolDescriptor => ({ name: 'his_lab_query', connector: 'his', tool: 'lab_query', title: '检验查询', kind: 'read', level: 'L2', ...over });
const input = (over: Partial<PolicyInput> = {}): PolicyInput => ({
  tool: tool(),
  spaceRoles: ['member', 'doctor'],
  toolAllowlist: { doctor: ['his_lab_query', 'his_order_draft'] },
  purpose: 'clinical',
  executor: false,
  ...over,
});

describe('REQ-DP-002 / REQ-DP-003 规则 PDP（规格 010 AC3）', () => {
  it('built-in ask_user is always allowed', () => {
    expect(decide(input({ tool: tool({ name: 'ask_user', connector: null, tool: 'ask_user', level: 'L0' }), toolAllowlist: {} })).decision).toBe('allow');
  });

  it('a connector tool needs a role in the space whose allowlist names it; no configuration means deny', () => {
    expect(decide(input()).decision).toBe('allow');
    expect(decide(input({ spaceRoles: ['member'] }))).toMatchObject({ decision: 'deny', reason: expect.stringContaining('未对你的角色开放') });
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

  it('executor sessions may not call connector tools yet (step 4.10)', () => {
    expect(decide(input({ executor: true })).decision).toBe('deny');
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
    expect(decide(input({ tool: tool({ name: 'his_order_draft', tool: 'order_draft', kind: 'write' }), spaceRoles: ['member'] })).decision).toBe('deny');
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
