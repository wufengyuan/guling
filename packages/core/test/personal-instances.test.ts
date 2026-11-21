// Spec 039 AC1 / AC6 / AC7 / AC10 (core): route key, composition, patient-data table, domain-only, executor modes,
// host choice, idle rule and LRU eviction. Synthetic identifiers only.
import { describe, expect, it } from 'vitest';
import type { KernelProfile } from '@guling/kernel-port';
import {
  allowedExecutorReturnModes, chooseHosts, compositionHash, domainOnlyRequired, evictionCandidate, involvesPatientData, isIdle, NoThirdPartyContent,
  personalLevelCap, personalRouteKey, staleFlagBlocks, type CompositionInput, type PatientDataInput, type PersonalHostState,
} from '../src/personal-instances.ts';
import { SessionService } from '../src/sessions.ts';
import type { Principal } from '../src/authz.ts';

const T = '11111111-1111-4111-8111-111111111111';
const M1 = '22222222-2222-4222-8222-222222222222';
const M2 = '33333333-3333-4333-8333-333333333333';
const S = '44444444-4444-4444-8444-444444444444';
const profile = { modelGateway: { baseUrl: 'http://127.0.0.1:18080/v1', apiKeyEnv: 'GULING_MODEL_KEY', model: 'guling-default' } } as unknown as KernelProfile;
const comp = (o: Partial<CompositionInput> = {}): CompositionInput => ({ kernelVersion: '0.2.2-rc.1', profile, capabilityPolicy: 'baseline', plugins: [], domainOnly: false, executableContent: false, ...o });

describe('personal key and composition (spec 039 AC1, AC7)', () => {
  it('REQ-SES-010 路由键只含租户成员空间用途', () => {
    const a = personalRouteKey({ tenantId: T, memberId: M1, spaceId: S, purpose: 'clinical' });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(personalRouteKey({ tenantId: T, memberId: M2, spaceId: S, purpose: 'clinical' })).not.toBe(a);
    expect(personalRouteKey({ tenantId: T, memberId: M1, spaceId: S, purpose: 'research' })).not.toBe(a);
    expect(personalRouteKey({ tenantId: T, memberId: M1, spaceId: S, purpose: 'clinical' })).toBe(a);
  });

  it('REQ-SES-010 组合哈希随内核版本、profile、只限域内标志变化', () => {
    const base = compositionHash(comp());
    expect(base).toHaveLength(32);
    expect(compositionHash(comp())).toEqual(base);
    expect(compositionHash(comp({ kernelVersion: '0.2.2-rc.2' }))).not.toEqual(base);
    expect(compositionHash(comp({ profile: { ...profile, extra: 1 } as unknown as KernelProfile }))).not.toEqual(base);
  });

  it('REQ-EGR-005 只限域内标志计入组合哈希', () => {
    expect(compositionHash(comp({ domainOnly: true }))).not.toEqual(compositionHash(comp()));
    expect(compositionHash(comp({ executableContent: true }))).not.toEqual(compositionHash(comp()));
  });
});

describe('patient data and domain-only (spec 039 AC7)', () => {
  const none: PatientDataInput = { boundDataSources: [], purposeMaxLevels: ['L0'], tools: [{ level: 'L0' }] };
  const table: [string, PatientDataInput, string][] = [
    ['绑定了数据源', { ...none, boundDataSources: ['synth'] }, 'data-source'],
    ['某用途允许的级别高于 L0', { ...none, purposeMaxLevels: ['L0', 'L2'] }, 'purpose-level'],
    ['可达工具级别高于 L0', { ...none, tools: [{ level: 'L1' }] }, 'tool-level'],
    ['可达工具声明 identifiers', { ...none, tools: [{ level: 'L0', identifiers: ['mrn'] }] }, 'tool-identifiers'],
    ['可达工具声明 handleParams', { ...none, tools: [{ level: 'L0', handleParams: ['patient'] }] }, 'tool-handle-params'],
    ['信息不可得', { ...none, tools: undefined }, 'unavailable'],
  ];
  it('REQ-EGR-005 涉及患者数据且含可执行内容时只限域内', () => {
    for (const [name, input, reason] of table) {
      const r = involvesPatientData(input);
      expect(r.involved, name).toBe(true);
      expect(r.reasons, name).toContain(reason);
      expect(domainOnlyRequired(r.involved, true), name).toBe(true);
      expect(domainOnlyRequired(r.involved, false), name).toBe(false);
    }
    const r = involvesPatientData(none);
    expect(r).toEqual({ involved: false, reasons: [] });
    expect(domainOnlyRequired(r.involved, true)).toBe(false);
    expect(domainOnlyRequired(r.involved, false)).toBe(false);
  });

  it('REQ-EGR-005 9.1 没有可执行内容来源', async () => {
    expect(await new NoThirdPartyContent().executable()).toBe(false);
  });

  it('NFR-SEC-008 egress-flag-stale 只拦高级别与带标识的工具', () => {
    expect(staleFlagBlocks({ level: 'L2' })).toBe(true);
    expect(staleFlagBlocks({ level: 'L3' })).toBe(true);
    expect(staleFlagBlocks({ level: 'L1', identifiers: ['x'] })).toBe(true);
    expect(staleFlagBlocks({ level: 'L0', handleParams: ['p'] })).toBe(true);
    expect(staleFlagBlocks({ level: 'L1' })).toBe(false);
  });
});

describe('executor placement policy (spec 039 AC6)', () => {
  it('NFR-SEC-008 个人实例父会话的执行者结果只用结构化结果，标志打开也不返回自由文本', () => {
    for (const handedL3 of [false, true]) for (const parentRouteDomainOnly of [false, true]) for (const flag of [false, true]) {
      expect(allowedExecutorReturnModes('personal', { handedL3, parentRouteDomainOnly, l3FreeTextToEgressParent: flag })).toEqual(['C']);
      expect(allowedExecutorReturnModes('authoring', { handedL3, parentRouteDomainOnly, l3FreeTextToEgressParent: flag })).toEqual(['C']);
    }
    // Other classes keep ADR-0029.
    expect(allowedExecutorReturnModes('space', { handedL3: false, parentRouteDomainOnly: false, l3FreeTextToEgressParent: false })).toEqual(['A', 'C']);
    expect(allowedExecutorReturnModes('space', { handedL3: true, parentRouteDomainOnly: true, l3FreeTextToEgressParent: false })).toEqual(['B', 'C']);
    expect(allowedExecutorReturnModes('space', { handedL3: true, parentRouteDomainOnly: false, l3FreeTextToEgressParent: true })).toEqual(['B2', 'C']);
    expect(allowedExecutorReturnModes('space', { handedL3: true, parentRouteDomainOnly: false, l3FreeTextToEgressParent: false })).toEqual(['C']);
  });

  it('NFR-SEC-008 个人实例会话级别上限为 L2', () => {
    expect(personalLevelCap('L3', 'personal')).toBe('L2');
    expect(personalLevelCap('L1', 'personal')).toBe('L1');
    expect(personalLevelCap('L3', 'space')).toBe('L3');
  });
});

const h = (hostId: string, o: Partial<PersonalHostState>): PersonalHostState => ({ hostId, usable: true, pinnedTenant: null, running: 0, retained: 0, capacity: 4, ...o });

describe('hosts, idle and eviction (spec 039 AC10)', () => {
  it('REQ-SES-010 回收优先选择没有保留数据的宿主', () => {
    const order = chooseHosts([h('p-retained', { pinnedTenant: 'other', retained: 2 }), h('p-empty', { pinnedTenant: 'other' }), h('p-mine', { pinnedTenant: T, running: 1 }), h('p-busy', { pinnedTenant: 'other', running: 1 }), h('p-full', { pinnedTenant: T, running: 4 }), h('p-down', { usable: false })], T);
    expect(order).toEqual([{ hostId: 'p-mine', recycle: false }, { hostId: 'p-empty', recycle: true }, { hostId: 'p-retained', recycle: true }]);
    expect(chooseHosts([h('p-busy', { pinnedTenant: 'other', running: 1 })], T)).toEqual([]);
    expect(chooseHosts([h('p-empty', {})], T, new Set(['p-empty']))).toEqual([]);
  });

  it('REQ-SES-010 从未有回合的实例按启动时间回收', () => {
    const now = new Date('2026-11-17T12:00:00Z');
    expect(isIdle({ lastTurnEndedAt: null, startedAt: new Date('2026-11-17T11:29:00Z'), anyTurnActive: false }, 30, now)).toBe(true);
    expect(isIdle({ lastTurnEndedAt: null, startedAt: new Date('2026-11-17T11:31:00Z'), anyTurnActive: false }, 30, now)).toBe(false);
    expect(isIdle({ lastTurnEndedAt: new Date('2026-11-17T11:45:00Z'), startedAt: new Date('2026-11-17T10:00:00Z'), anyTurnActive: false }, 30, now)).toBe(false);
  });

  it('REQ-SES-010 有进行中回合的实例不被空闲回收', () => {
    expect(isIdle({ lastTurnEndedAt: null, startedAt: new Date(0), anyTurnActive: true }, 5, new Date())).toBe(false);
  });

  it('REQ-SES-010 宿主数据预算驱逐选同租户最早更新的保留实例', () => {
    const row = (id: string, o: object) => ({ id, tenantId: T, hostId: 'p1', dataRetained: true, status: 'stopped', updatedAt: new Date(0), ...o });
    const rows = [row('a', { updatedAt: new Date(5) }), row('b', { updatedAt: new Date(2) }), row('c', { tenantId: 'other', updatedAt: new Date(1) }), row('d', { status: 'ready', updatedAt: new Date(0) }), row('e', { hostId: 'p2' })];
    expect(evictionCandidate(rows, T, 'p1')?.id).toBe('b');
    expect(evictionCandidate(rows, 'nobody', 'p1')).toBeUndefined();
  });
});

describe('REQ-SES-010 管理员重启个人实例（规格 048 AC9）', () => {
  it('REQ-SES-010 管理员重启个人实例先授权后查找', async () => {
    const lookups: string[] = [];
    const audits: unknown[] = [];
    // Only the members restartPersonal touches before the restart itself; nothing is found for anyone.
    const fake = { pool: { personalLive: (tenantId: string) => (lookups.push(tenantId), []) }, audit: { record: (e: unknown) => void audits.push(e) }, config: {} };
    const restart = (p: Principal, id: string, by: 'admin' | 'member') => SessionService.prototype.restartPersonal.call(fake as unknown as SessionService, p, id, by);
    const platform: Principal = { tenantId: T, memberId: M1, platformAdmin: true, tenantRoles: [], spaceRoles: new Map() };
    const member: Principal = { ...platform, platformAdmin: false };
    for (const who of [platform, member]) {
      for (const id of ['55555555-5555-4555-8555-555555555555', 'not-an-instance']) {
        await expect(restart(who, id, 'admin')).rejects.toMatchObject({ status: 403 });
      }
    }
    expect(lookups).toEqual([]);
    // A tenant admin passes authorisation and then gets the lookup's 404; a member's own restart is not an admin action.
    await expect(restart({ ...member, tenantRoles: ['tenant_admin'] }, 'missing', 'admin')).rejects.toMatchObject({ status: 404 });
    await expect(restart(member, 'missing', 'member')).rejects.toMatchObject({ status: 404 });
    expect(lookups).toEqual([T, T]);
    expect(audits).toEqual([]);
  });
});
