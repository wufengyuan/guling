// Spec 044 AC12 / AC2 (design 2.7): the ordered data gateway checks around the unchanged PDP, the result length bounds and
// the executable / patient-data inputs of data mounts.
import { describe, expect, it } from 'vitest';
import { ACCESS_POLICY } from '../src/access-policy.ts';
import { domainOnlyRequired, involvesPatientData } from '../src/personal-instances.ts';
import { rulePdp, type Decision } from '../src/tool-policy.ts';
import { DATA_REFUSAL_TEXT, dataAllowlist, dataPostChecks, dataPreChecks, dataReachableTools, dataResultMaxChars, executableWithDataMounts, toolDescriptorOf, type DataToolDecl } from '../src/data-plugins/index.ts';

const ref = { installId: 'i1', archiveSha256: 'a'.repeat(64), server: 'synth', mountId: 'abcdefghijklmnop', sandboxKey: 'sb-x', runnerId: 'r', observed: { name: 't' } };
const decl = (d: Partial<DataToolDecl> = {}): DataToolDecl => ({ name: 'count_by_ward', kind: 'read', level: 'L1', purposes: ['clinical'], scopeSupport: 'none', resultFormat: 'json-text', ...d });
const toolOf = (d: Partial<DataToolDecl> = {}, accepted = false) => {
  const x = decl(d);
  return toolDescriptorOf(x, { level: x.level, purposes: x.purposes, scopeSupport: x.scopeSupport, ...(accepted ? { claimsAccepted: true } : {}) }, ref);
};
const decision = (scope: 'own' | 'space'): Decision => ({ decision: 'allow', reason: '允许', allowedLevel: 'L2', scope, scopeRaised: false, policy: ACCESS_POLICY.version });

describe('AC12 数据网关的判定', () => {
  it('REQ-DP-010 数据工具按用途、角色、级别、preset 与数据范围逐次判定', () => {
    const t = toolOf();
    expect(dataPreChecks(t, { effectiveRoles: null, callerRoles: ['member'], purpose: 'clinical' })).toBeUndefined();
    expect(dataPreChecks(t, { effectiveRoles: ['doctor'], callerRoles: ['member'], purpose: 'clinical' })).toBe('role-not-allowed');
    expect(dataPreChecks(t, { effectiveRoles: [], callerRoles: ['member'], purpose: 'clinical' })).toBe('role-not-allowed');
    expect(dataPreChecks(t, { effectiveRoles: null, callerRoles: ['member'], purpose: 'research' })).toBe('purpose-not-allowed');
    expect(dataPreChecks(toolOf({ level: 'L3', identifiers: { id: 'patient' } }), { effectiveRoles: null, callerRoles: ['member'], purpose: 'clinical' })).toBe('level-exceeds-personal-instance');
    expect(dataPostChecks(t, decision('space'), null)).toBeUndefined();
    expect(dataPostChecks(t, decision('own'), null)).toBe('scope-unsupported');
    for (const code of ['role-not-allowed', 'purpose-not-allowed', 'level-exceeds-personal-instance', 'preset', 'scope-unsupported'] as const) expect(DATA_REFUSAL_TEXT[code]).toMatch(/\S/);
  });

  it('REQ-DP-010 preset 非空时只允许其中列出的数据工具', () => {
    const t = toolOf();
    expect(dataPostChecks(t, decision('space'), [])).toBeUndefined();
    expect(dataPostChecks(t, decision('space'), ['synth_other'])).toBe('preset');
    expect(dataPostChecks(t, decision('space'), ['dp.abcdefghijklmnop.count_by_ward'])).toBeUndefined();
  });

  it('REQ-DP-009 claims 工具只在显式接受后用于本人范围', () => {
    expect(dataPostChecks(toolOf({ scopeSupport: 'claims' }), decision('own'), null)).toBe('scope-unsupported');
    expect(dataPostChecks(toolOf({ scopeSupport: 'claims' }, true), decision('own'), null)).toBeUndefined();
  });

  it('REQ-DP-010 PDP 输入只加入按角色放行的内部名，PDP 本身不变', () => {
    const t = toolOf();
    const allow = dataAllowlist({ member: ['synth_x'] }, ['member', 'doctor'], t);
    expect(allow).toEqual({ member: ['synth_x', 'dp.abcdefghijklmnop.count_by_ward'], doctor: ['dp.abcdefghijklmnop.count_by_ward'] });
    const d = rulePdp({ tool: t, roles: ['member'], toolAllowlist: allow, purpose: 'clinical', executor: false, identifyingArgs: false, scope: { space: 'space', breakGlass: false, breakGlassElapsedSeconds: 0, breakGlassMinutes: 0, breakGlassCap: 0, regularMember: true, viaGrant: false } });
    expect(d.decision).toBe('allow');
  });

  it('REQ-DP-010 数据挂载的结果长度上限缺省 8000 且配置只能在 2000 到 16000 之间', () => {
    expect(dataResultMaxChars(undefined)).toBe(8000);
    expect(dataResultMaxChars('2000')).toBe(2000);
    expect(dataResultMaxChars('16000')).toBe(16000);
    for (const bad of ['1999', '16001', '8000.5', 'x', '-1']) expect(() => dataResultMaxChars(bad), bad).toThrow(/between 2000 and 16000/);
  });
});

describe('AC2 可执行内容', () => {
  it('REQ-EGR-005 有数据挂载的组合按可执行内容计入只限域内', () => {
    expect(executableWithDataMounts(false, 0)).toBe(false);
    expect(executableWithDataMounts(false, 1)).toBe(true);
    const tools = dataReachableTools([toolOf({ level: 'L2', identifiers: { 'rows[].id': 'patient' } })]);
    const involved = involvesPatientData({ boundDataSources: ['dp-i1'], purposeMaxLevels: ['L0'], tools });
    expect(involved.involved).toBe(true);
    expect(domainOnlyRequired(involved.involved, executableWithDataMounts(false, 1))).toBe(true);
  });
});
