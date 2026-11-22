// Spec 017 AC2–AC6 (REQ-TEN-005, REQ-DP-002, NFR-SEC-003): the declarative access policy, cell by cell.
// The expectation table below is written independently of access-policy.ts; any change to either needs a security
// review (arc42 8.3) and a version bump on both sides.
import { describe, expect, it } from 'vitest';
import * as core from '../src/index.ts';
import { ACCESS_POLICY, checkPolicy, createPdp, createRevealRule, isChecked, ruleReveal, redact, rulePdp, type AccessPolicy, type DataLevel, type PolicyInput, type ToolDescriptor } from '../src/index.ts';

/** Policy version the expectation table describes. */
const EXPECTED_POLICY_VERSION = 3;

/** Spec 023 AC1: the reveal column of policy v2 (written independently of access-policy.ts). */
const EXPECTED_REVEAL = { clinical: 'identifiers', qc_audit: 'none', research: 'none' } as const;

const R = { ALLOW: '允许', REDACT: '超出可见级别的字段已裁剪', APPROVAL: '写操作需要用户确认', LEVEL: '用途不允许访问该级别的数据', WRITE: '该用途不允许写操作' };
type Shape = 'F0' | 'F1' | 'F2' | 'F3';
const SHAPES: Record<Shape, Partial<ToolDescriptor>> = {
  F0: {},
  F1: { fieldLevels: { total: 'L1' } },
  F2: { fieldLevels: { detail: 'L2' } },
  F3: { identifiers: { id: 'patient' } },
};
/** Shapes per tool level: a field level is never above the tool level. */
const DECLARATIONS: [DataLevel, Shape][] = [
  ['L0', 'F0'],
  ['L1', 'F0'], ['L1', 'F1'],
  ['L2', 'F0'], ['L2', 'F1'], ['L2', 'F2'], ['L2', 'F3'],
  ['L3', 'F0'], ['L3', 'F1'], ['L3', 'F2'], ['L3', 'F3'],
];

type Cell = [decision: string, reason: string];
const allow: Cell = ['allow', R.ALLOW];
const redacted: Cell = ['redact', R.REDACT];
const approval: Cell = ['needs_approval', R.APPROVAL];
const level: Cell = ['deny', R.LEVEL];
const noWrite: Cell = ['deny', R.WRITE];

/** clinical and qc_audit share the rules (each tested on its own). key `${level}·${shape}` → [read, write]. */
const L2_PURPOSE: Record<string, [Cell, Cell]> = {
  'L0·F0': [allow, approval],
  'L1·F0': [allow, approval], 'L1·F1': [allow, approval],
  'L2·F0': [allow, approval], 'L2·F1': [allow, approval], 'L2·F2': [allow, approval], 'L2·F3': [allow, approval],
  'L3·F0': [level, level],
  'L3·F1': [redacted, approval], 'L3·F2': [redacted, approval], 'L3·F3': [redacted, approval],
};
const RESEARCH: Record<string, [Cell, Cell]> = {
  'L0·F0': [allow, noWrite],
  'L1·F0': [allow, noWrite], 'L1·F1': [allow, noWrite],
  'L2·F0': [level, level], 'L2·F1': [redacted, noWrite], 'L2·F2': [level, level], 'L2·F3': [level, level],
  'L3·F0': [level, level], 'L3·F1': [redacted, noWrite], 'L3·F2': [level, level], 'L3·F3': [level, level],
};
const EXPECTED: Record<'clinical' | 'qc_audit' | 'research', Record<string, [Cell, Cell]>> = { clinical: L2_PURPOSE, qc_audit: L2_PURPOSE, research: RESEARCH };

const tool = (over: Partial<ToolDescriptor> = {}): ToolDescriptor => ({ name: 'his_q', connector: 'his', tool: 'q', title: 'q', kind: 'read', level: 'L1', ...over });
const scope = (over: Partial<PolicyInput['scope']> = {}): PolicyInput['scope'] => ({ space: 'own', breakGlass: false, breakGlassElapsedSeconds: 0, breakGlassMinutes: 0, breakGlassCap: 0, regularMember: true, viaGrant: false, ...over });
const input = (over: Partial<PolicyInput> = {}): PolicyInput => ({ tool: tool(), roles: ['doctor'], toolAllowlist: { doctor: ['his_q'] }, purpose: 'clinical', executor: null, identifyingArgs: false, scope: scope(), ...over });

/** Spec 024 AC5: an executor's PDP input (in-domain model, no tool subset, nothing served, connector in the domain). */
const exec = (over: Partial<NonNullable<PolicyInput['executor']>> = {}): NonNullable<PolicyInput['executor']> => ({ inDomain: true, tools: null, l3Served: false, connectorInDomain: true, ...over });

describe('REQ-TEN-005 用途 × 级别 × 类别矩阵全覆盖（规格 017 AC2）', () => {
  it('the expectation table describes the current policy version', () => {
    expect(ACCESS_POLICY.version).toBe(EXPECTED_POLICY_VERSION);
  });

  let cells = 0;
  for (const purpose of ['clinical', 'qc_audit', 'research'] as const) {
    for (const [lvl, shape] of DECLARATIONS) {
      for (const kind of ['read', 'write'] as const) {
        const [decision, reason] = EXPECTED[purpose][`${lvl}·${shape}`]![kind === 'read' ? 0 : 1];
        cells++;
        it(`REQ-TEN-005 ${purpose} · ${lvl} · ${shape} · ${kind} → ${decision}`, () => {
          const d = rulePdp(input({ purpose, tool: tool({ level: lvl, kind, ...SHAPES[shape] }) }));
          expect([d.decision, d.reason]).toEqual([decision, reason]);
          expect(d.allowedLevel).toBe(purpose === 'research' ? 'L1' : 'L2');
          expect(d.policy).toBe(EXPECTED_POLICY_VERSION);
        });
      }
    }
  }
  it('enumerates exactly 66 cells', () => expect(cells).toBe(66));

  it('L3 is never open to the kernel: no purpose allows above kernelMaxLevel, which is at most L2', () => {
    expect(ACCESS_POLICY.kernelMaxLevel).toBe('L2');
    for (const rule of Object.values(ACCESS_POLICY.purposes)) expect(['L0', 'L1', 'L2']).toContain(rule.maxLevel);
  });
});

// The identifier column needs the handle callback: without it identifiers are redacted at L3 and the L2 handle rule is untested.
const handle = (type: string, raw: string) => `h_${type}_${raw.length}`;

describe('REQ-TEN-005 字段裁剪表（规格 017 AC3）', () => {
  const t = tool({ level: 'L3', fieldLevels: { a: 'L0', b: 'L1', c: 'L2', d: 'L3' }, identifiers: { e: 'patient' } });
  const value = { a: 'va', b: 'vb', c: 'vc', d: 'vd', e: 'SYN00000001' };
  const table: Record<'clinical' | 'qc_audit' | 'research', Record<string, string>> = {
    clinical: { a: 'va', b: 'vb', c: 'vc', d: '[已裁剪：L3]', e: 'h_patient_11' },
    qc_audit: { a: 'va', b: 'vb', c: 'vc', d: '[已裁剪：L3]', e: 'h_patient_11' },
    research: { a: 'va', b: 'vb', c: '[已裁剪：L2]', d: '[已裁剪：L3]', e: '[已裁剪：L2]' },
  };
  for (const purpose of ['clinical', 'qc_audit', 'research'] as const) {
    it(`REQ-TEN-005 ${purpose}`, () => {
      const allowed = ACCESS_POLICY.purposes[purpose].maxLevel;
      expect(redact(value, t, allowed, handle).value).toEqual(table[purpose]);
    });
  }
});

describe('REQ-TEN-005 矩阵之前的规则与顺序（规格 017 AC4）', () => {
  const builtin = tool({ name: 'ask_user', connector: null, tool: 'ask_user', level: 'L0' });

  it('1. platform built-in tools are allowed for every purpose of a root session, before everything else', () => {
    for (const purpose of ['clinical', 'qc_audit', 'research', 'unknown']) expect(rulePdp(input({ purpose, tool: builtin, toolAllowlist: {}, scope: scope({ space: 'bogus' }) })).decision).toBe('allow');
  });

  it('2. executor sessions are denied built-ins and writes before the forbidden list (spec 024 AC5)', () => {
    expect(rulePdp(input({ executor: exec(), tool: builtin })).reason).toBe('执行者会话不能使用该工具');
    expect(rulePdp(input({ executor: exec(), tool: tool({ kind: 'write', name: 'x_bash', connector: 'x', tool: 'bash' }) })).reason).toBe('执行者会话只能读取');
  });

  it('3. the platform-forbidden list (before the allowlist)', () => {
    expect(rulePdp(input({ tool: tool({ name: 'x_bash', connector: 'x', tool: 'bash' }), toolAllowlist: {} })).reason).toBe('平台禁止开放此工具');
  });

  it('4. effective roles must be on the allowlist (before purpose and scope checks)', () => {
    expect(rulePdp(input({ roles: ['nurse'], purpose: 'unknown' })).reason).toBe('空间未对你的角色开放此工具');
    // Grant roles are part of the effective roles.
    expect(rulePdp(input({ roles: ['member', 'doctor'] })).decision).toBe('allow');
  });

  it('5. unknown purpose or defaultScope → 服务暂不可用 (own keys only)', () => {
    for (const purpose of ['unknown', 'constructor', '__proto__', 'toString']) expect(rulePdp(input({ purpose })).reason).toBe('服务暂不可用');
    for (const space of ['all', '', 'OWN', 'null']) expect(rulePdp(input({ scope: scope({ space }) })).reason).toBe('服务暂不可用');
  });

  it('6. research: identifying arguments are denied before the level rule; clinical and qc_audit are not affected', () => {
    expect(rulePdp(input({ purpose: 'research', identifyingArgs: true, tool: tool({ level: 'L3' }) })).reason).toBe('该用途不能按个体标识查询');
    expect(rulePdp(input({ purpose: 'clinical', identifyingArgs: true })).decision).toBe('allow');
    expect(rulePdp(input({ purpose: 'qc_audit', identifyingArgs: true })).decision).toBe('allow');
  });

  it('identifyingArgsOf: any non-empty value in a declared parameter; null, undefined and empty string are empty', () => {
    const t = tool({ handleParams: { patient: 'patient' } });
    expect(core.identifyingArgsOf(t, { patient: 'SYN1' })).toBe(true);
    expect(core.identifyingArgsOf(t, { patient: 0 })).toBe(true);
    expect(core.identifyingArgsOf(t, { patient: false })).toBe(true);
    expect(core.identifyingArgsOf(t, { patient: null, other: 'SYN1' })).toBe(false);
    expect(core.identifyingArgsOf(t, { patient: '' })).toBe(false);
    expect(core.identifyingArgsOf(t, {})).toBe(false);
    expect(core.identifyingArgsOf(tool(), { patient: 'SYN1' })).toBe(false);
  });
});

describe('REQ-TEN-006 / REQ-TEN-007 数据范围义务表（规格 017 AC5）', () => {
  const bg = (over: Partial<PolicyInput['scope']> = {}) => scope({ breakGlass: true, breakGlassMinutes: 30, breakGlassCap: 60, breakGlassElapsedSeconds: 0, ...over });
  const cases: [string, Partial<PolicyInput>, 'own' | 'space', boolean][] = [
    ['read, default own', {}, 'own', false],
    ['read, default space', { scope: scope({ space: 'space' }) }, 'space', false],
    ['read, break-glass, clinical, regular member', { scope: bg() }, 'space', true],
    ['read, break-glass, default already space', { scope: bg({ space: 'space' }) }, 'space', false],
    ['write, break-glass', { tool: tool({ kind: 'write' }), scope: bg() }, 'own', false],
    ['write, default space', { tool: tool({ kind: 'write' }), scope: scope({ space: 'space' }) }, 'space', false],
    ['read, break-glass, qc_audit', { purpose: 'qc_audit', scope: bg() }, 'own', false],
    ['read, break-glass, research', { purpose: 'research', scope: bg() }, 'own', false],
    ['read, break-glass, not a regular member', { scope: bg({ regularMember: false }) }, 'own', false],
    ['read, break-glass, with a grant', { scope: bg({ viaGrant: true }) }, 'own', false],
    ['read, break-glass, cap 0', { scope: bg({ breakGlassCap: 0 }) }, 'own', false],
    ['read, break-glass, elapsed just below the duration', { scope: bg({ breakGlassElapsedSeconds: 30 * 60 - 0.001 }) }, 'space', true],
    ['read, break-glass, elapsed equals the duration', { scope: bg({ breakGlassElapsedSeconds: 30 * 60 }) }, 'own', false],
    ['read, break-glass, cap lowered below the elapsed time', { scope: bg({ breakGlassCap: 10, breakGlassElapsedSeconds: 10 * 60 }) }, 'own', false],
    ['read, break-glass, cap lowered but not yet reached', { scope: bg({ breakGlassCap: 10, breakGlassElapsedSeconds: 10 * 60 - 1 }) }, 'space', true],
    ['read, break-glass, elapsed not a number', { scope: bg({ breakGlassElapsedSeconds: Number.NaN }) }, 'own', false],
    ['read, no break-glass record', { scope: scope({ breakGlassMinutes: 30, breakGlassCap: 60 }) }, 'own', false],
  ];
  for (const [label, over, expected, raised] of cases) {
    it(`REQ-TEN-007 ${label} → ${expected}${raised ? ' (raised)' : ''}`, () => {
      const d = rulePdp(input(over));
      expect([d.scope, d.scopeRaised]).toEqual([expected, raised]);
    });
  }

  it('an executor never raises (spec 017 AC13, spec 024 AC5 rule 7)', () => {
    const d = rulePdp(input({ executor: exec(), scope: bg() }));
    expect([d.decision, d.scope, d.scopeRaised]).toEqual(['allow', 'own', false]);
  });
});

const valid = (): AccessPolicy => structuredClone({ version: 1, kernelMaxLevel: 'L2', executorMaxLevel: 'L3', l3FreeTextToEgressParent: false, purposes: { clinical: { maxLevel: 'L2', domainMaxLevel: 'L3', write: 'needs_approval', handleArgs: 'allow', breakGlass: true, reveal: 'identifiers' }, qc_audit: { maxLevel: 'L2', domainMaxLevel: 'L2', write: 'needs_approval', handleArgs: 'allow', breakGlass: false, reveal: 'none' }, research: { maxLevel: 'L1', domainMaxLevel: 'L1', write: 'deny', handleArgs: 'deny', breakGlass: false, reveal: 'none' } } }) as AccessPolicy;

describe('NFR-SEC-003 策略自检、冻结与登记（规格 017 AC6）', () => {
  const broken: [string, (p: any) => void][] = [
    ['missing purpose', (p) => delete p.purposes.research],
    ['extra purpose', (p) => (p.purposes.marketing = p.purposes.research)],
    ['inherited purpose only', (p) => (p.purposes = Object.assign(Object.create({ research: p.purposes.research }), { clinical: p.purposes.clinical, qc_audit: p.purposes.qc_audit }))],
    ['unknown level', (p) => (p.purposes.clinical.maxLevel = 'L5')],
    ['maxLevel above kernelMaxLevel', (p) => (p.purposes.research.maxLevel = 'L3')],
    ['kernelMaxLevel above L2', (p) => { p.kernelMaxLevel = 'L3'; }],
    ['unknown kernelMaxLevel', (p) => { p.kernelMaxLevel = 'L9'; }],
    ['unknown write rule', (p) => (p.purposes.clinical.write = 'allow')],
    ['unknown handleArgs rule', (p) => (p.purposes.research.handleArgs = 'maybe')],
    ['breakGlass not boolean', (p) => (p.purposes.clinical.breakGlass = 'yes')],
    ['extra rule key', (p) => (p.purposes.clinical.scope = 'space')],
    ['missing reveal (spec 023 AC1)', (p) => delete p.purposes.qc_audit.reveal],
    ['unknown reveal value (spec 023 AC1)', (p) => (p.purposes.clinical.reveal = 'partial')],
    ['reveal not a string (spec 023 AC1)', (p) => (p.purposes.research.reveal = true)],
    ['missing executorMaxLevel (spec 024)', (p) => delete p.executorMaxLevel],
    ['executorMaxLevel below kernelMaxLevel', (p) => { p.executorMaxLevel = 'L1'; }],
    ['unknown executorMaxLevel', (p) => { p.executorMaxLevel = 'L4'; }],
    ['l3FreeTextToEgressParent not boolean', (p) => { p.l3FreeTextToEgressParent = 'no'; }],
    ['missing domainMaxLevel', (p) => delete p.purposes.clinical.domainMaxLevel],
    ['domainMaxLevel below maxLevel', (p) => (p.purposes.clinical.domainMaxLevel = 'L1')],
    ['domainMaxLevel above executorMaxLevel', (p) => { p.executorMaxLevel = 'L2'; p.purposes.clinical.domainMaxLevel = 'L3'; }],
    ['version zero', (p) => (p.version = 0)],
    ['version not an integer', (p) => (p.version = 1.5)],
    ['extra top-level key', (p) => (p.override = true)],
  ];
  for (const [label, mutate] of broken) {
    it(`NFR-SEC-003 checkPolicy refuses: ${label}`, () => {
      const p = valid();
      mutate(p);
      expect(() => checkPolicy(p)).toThrow(/invalid access policy/);
      expect(isChecked(p)).toBe(false);
    });
  }

  it('NFR-SEC-003 the policy is deep-frozen and registered', () => {
    expect(isChecked(ACCESS_POLICY)).toBe(true);
    expect(Object.isFrozen(ACCESS_POLICY)).toBe(true);
    expect(Object.isFrozen(ACCESS_POLICY.purposes)).toBe(true);
    expect(Object.isFrozen(ACCESS_POLICY.purposes.research)).toBe(true);
    expect(() => {
      (ACCESS_POLICY.purposes.research as { maxLevel: string }).maxLevel = 'L2';
    }).toThrow(TypeError);
  });

  it('NFR-SEC-003 an unregistered policy cannot be evaluated (a structurally equal copy is not registered)', () => {
    expect(() => createPdp(structuredClone(ACCESS_POLICY))).toThrow(/not registered/);
    expect(() => createPdp({ ...ACCESS_POLICY })).toThrow(/not registered/);
    const own = checkPolicy(valid());
    expect(createPdp(own)(input()).decision).toBe('allow');
  });

  it('NFR-SEC-003 the raw decide function is not exported; only rulePdp and createPdp', () => {
    expect('decide' in core).toBe(false);
    expect('allowedLevelFor' in core).toBe(false);
    expect(typeof core.rulePdp).toBe('function');
    expect(typeof core.createPdp).toBe('function');
  });
});

describe('REQ-DP-002 策略 v2 的 reveal 列（规格 023 AC1）', () => {
  it('REQ-DP-002 策略 v2 的 reveal 列：clinical identifiers、qc_audit 与 research none，66 格判定不变（v3 起版本号 3）', () => {
    expect(ACCESS_POLICY.version).toBe(3);
    for (const purpose of ['clinical', 'qc_audit', 'research'] as const) {
      expect(ACCESS_POLICY.purposes[purpose].reveal).toBe(EXPECTED_REVEAL[purpose]);
      expect(ruleReveal(purpose)).toBe(EXPECTED_REVEAL[purpose]);
    }
  });

  it('REQ-DP-002 策略自检拒绝缺少或未知的 reveal 取值、createRevealRule 只接受已登记策略、未知用途为 none', () => {
    expect(() => createRevealRule(structuredClone(ACCESS_POLICY))).toThrow(/not registered/);
    const own = createRevealRule(checkPolicy(valid()));
    expect(own('clinical')).toBe('identifiers');
    for (const p of ['marketing', '', 'toString', '__proto__', 'constructor', undefined as unknown as string, null as unknown as string]) expect(own(p)).toBe('none');
    expect(ruleReveal('hasOwnProperty')).toBe('none');
  });
});

// Spec 024 AC5 (policy v3): written independently of access-policy.ts; any change needs a security review (arc42 8.3).
const EXPECTED_V3 = { executorMaxLevel: 'L3', l3FreeTextToEgressParent: false, domainMaxLevel: { clinical: 'L3', qc_audit: 'L2', research: 'L1' } } as const;

describe('REQ-TEN-005 访问策略 v3 期望表与自检（executorMaxLevel、domainMaxLevel、l3FreeTextToEgressParent）', () => {
  it('REQ-TEN-005 v3 top-level and per-purpose executor ceilings; kernelMaxLevel stays L2 for root sessions', () => {
    expect(ACCESS_POLICY.executorMaxLevel).toBe(EXPECTED_V3.executorMaxLevel);
    expect(ACCESS_POLICY.l3FreeTextToEgressParent).toBe(EXPECTED_V3.l3FreeTextToEgressParent);
    expect(ACCESS_POLICY.kernelMaxLevel).toBe('L2');
    for (const p of ['clinical', 'qc_audit', 'research'] as const) expect(ACCESS_POLICY.purposes[p].domainMaxLevel).toBe(EXPECTED_V3.domainMaxLevel[p]);
  });

  // 3 purposes × in-domain / maybe-egress × regular / grant member × 7 tool kinds.
  type Kind = 'L3-read' | 'L2-read' | 'write' | 'ask_user' | 'delegate_executor' | 'outside-subset' | 'external-after-L3';
  const KINDS: Kind[] = ['L3-read', 'L2-read', 'write', 'ask_user', 'delegate_executor', 'outside-subset', 'external-after-L3'];
  const lv = { clinical: { root: 'L2', in: 'L3', out: 'L2' }, qc_audit: { root: 'L2', in: 'L2', out: 'L2' }, research: { root: 'L1', in: 'L1', out: 'L1' } } as const;
  const expected = (purpose: 'clinical' | 'qc_audit' | 'research', inDomain: boolean, grant: boolean, kind: Kind): [string, string, string] => {
    const level = grant ? lv[purpose].root : inDomain ? lv[purpose].in : lv[purpose].out;
    if (kind === 'ask_user' || kind === 'delegate_executor') return ['deny', '执行者会话不能使用该工具', level];
    if (kind === 'write') return ['deny', '执行者会话只能读取', level];
    if (kind === 'outside-subset') return ['deny', '不在本次委派的工具范围内', level];
    if (kind === 'external-after-L3') return ['deny', '执行者已看过高敏数据，不能调用域外连接器', level];
    if (kind === 'L2-read') return level === 'L1' ? ['redact', '超出可见级别的字段已裁剪', level] : ['allow', '允许', level];
    return level === 'L3' ? ['allow', '允许', level] : ['redact', '超出可见级别的字段已裁剪', level];
  };
  let cells = 0;
  for (const purpose of ['clinical', 'qc_audit', 'research'] as const) {
    for (const inDomain of [true, false]) {
      for (const grant of [false, true]) {
        for (const kind of KINDS) {
          cells++;
          const [decision, reason, allowedLevel] = expected(purpose, inDomain, grant, kind);
          it(`REQ-DP-002 执行者 ${purpose} · ${inDomain ? '域内' : '可能出域'} · ${grant ? '授权成员' : '正式成员'} · ${kind} → ${decision}`, () => {
            const builtin = kind === 'ask_user' || kind === 'delegate_executor';
            const t = builtin
              ? tool({ name: kind, connector: null, tool: kind, level: 'L0' })
              : tool({ level: kind === 'L2-read' ? 'L2' : 'L3', kind: kind === 'write' ? 'write' : 'read', fieldLevels: { a: 'L1', b: 'L2' } });
            const d = rulePdp(input({
              purpose,
              tool: t,
              executor: exec({ inDomain, tools: kind === 'outside-subset' ? ['other_tool'] : null, l3Served: kind === 'external-after-L3', connectorInDomain: kind !== 'external-after-L3' }),
              scope: scope({ regularMember: !grant, viaGrant: grant }),
            }));
            expect([d.decision, d.reason, d.allowedLevel]).toEqual([decision, reason, allowedLevel]);
            expect([d.scope, d.scopeRaised]).toEqual(['own', false]);
          });
        }
      }
    }
  }
  it('REQ-DP-002 executor table enumerates 84 cells', () => expect(cells).toBe(84));
});

describe('REQ-TEN-006 授权成员的执行者封顶 maxLevel', () => {
  it('REQ-TEN-006 授权成员的执行者封顶 maxLevel', () => {
    const d = rulePdp(input({ tool: tool({ level: 'L3', fieldLevels: { a: 'L2' } }), executor: exec(), scope: scope({ regularMember: false, viaGrant: true }) }));
    expect(d.allowedLevel).toBe('L2');
    // A regular member who also holds a grant keeps the executor ceiling.
    expect(rulePdp(input({ tool: tool({ level: 'L3', fieldLevels: { a: 'L2' } }), executor: exec(), scope: scope({ regularMember: true, viaGrant: true }) })).allowedLevel).toBe('L3');
  });
});
