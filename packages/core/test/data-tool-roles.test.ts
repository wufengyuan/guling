// Spec 056 P1: a data tool's role whitelist — the pure rule (intersection with the space's effective roles; malformed =
// refuse), the gateway pre-check, the tenant admin's PUT (validation, audit in the same transaction) and the console's
// per-tool view. Synthetic data only.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DataPluginService, type Principal } from '../src/index.ts';
import { toolDescriptorOf, toolEffectiveRoles, type Confirmation } from '../src/data-plugins/confirmation.ts';
import type { DataToolDecl } from '../src/data-plugins/declaration.ts';
import { dataPreChecks } from '../src/data-plugins/gateway.ts';

const T = randomUUID();
const INSTALL = randomUUID();
const SPACE = randomUUID();
const member: Principal = { tenantId: T, memberId: randomUUID(), platformAdmin: false, tenantRoles: [], spaceRoles: new Map() };
const owner: Principal = { ...member, spaceRoles: new Map([[SPACE, ['space_owner']]]) };
const admin: Principal = { ...member, tenantRoles: ['tenant_admin'] };

describe('REQ-DP-003 工具角色规则（纯函数，规格 056 P1）', () => {
  it('REQ-DP-003 null 不另限；数组与空间生效角色求交，只能收窄', () => {
    expect(toolEffectiveRoles(null, null)).toBeNull();
    expect(toolEffectiveRoles(['doctor'], null)).toEqual(['doctor']);
    expect(toolEffectiveRoles(null, ['nurse'])).toEqual(['nurse']);
    expect(toolEffectiveRoles(['doctor', 'nurse'], ['nurse', 'pharmacist'])).toEqual(['nurse']);
    expect(toolEffectiveRoles(['doctor'], [])).toEqual([]);
  });

  it('REQ-DP-003 格式不对（缺省、非数组、非法角色名、过多）返回 undefined（调用方按拒绝处理）', () => {
    for (const bad of [undefined, 'doctor', [1], ['Doctor'], ['a b'], Array.from({ length: 17 }, (_, i) => `r${i}`)]) expect(toolEffectiveRoles(null, bad), JSON.stringify(bad)).toBeUndefined();
  });

  it('REQ-DP-003 网关前置检查：同一个调用者角色须同时在空间生效角色与工具规则中', () => {
    const decl: DataToolDecl = { name: 'count_by_ward', kind: 'read', level: 'L1', purposes: ['clinical'], scopeSupport: 'none', resultFormat: 'json-text' };
    const conf: Confirmation = { level: 'L1', purposes: ['clinical'], scopeSupport: 'none' };
    const ref = { installId: 'i', archiveSha256: 'a'.repeat(64), server: 'synth', mountId: 'abcdefghijklmnop', sandboxKey: 'sb-x', runnerId: 'r', observed: { name: 'count_by_ward' } };
    const tool = (toolRoles: unknown) => toolDescriptorOf(decl, conf, { ...ref, toolRoles: toolRoles as string[] | null });
    const pre = (toolRoles: unknown, effectiveRoles: string[] | null, callerRoles: string[]) => dataPreChecks(tool(toolRoles), { effectiveRoles, callerRoles, purpose: 'clinical' });
    expect(pre(null, null, ['doctor'])).toBeUndefined();
    expect(pre(['doctor'], null, ['doctor'])).toBeUndefined();
    expect(pre(['nurse'], null, ['doctor'])).toBe('role-not-allowed');
    expect(pre(['doctor'], ['nurse'], ['doctor', 'nurse'])).toBe('role-not-allowed');
    expect(pre([], null, ['doctor'])).toBe('role-not-allowed');
    expect(pre('doctor', null, ['doctor'])).toBe('role-not-allowed');
  });
});

function setup(over: { auditFails?: boolean; roleNames?: string[]; spaceCeiling?: string[] | null } = {}) {
  const rules = new Map<string, string[]>();
  const audits: unknown[] = [];
  const committed: unknown[] = [];
  const install = {
    installId: INSTALL, entryId: randomUUID(), title: '合成数据插件', versionId: randomUUID(), version: '1.0.0', scope: 'tenant', spaceId: null, packageName: 'synth-data', archiveSha256: 'a'.repeat(64),
    declaration: { servers: [{ serverName: 'synth', sources: [], tools: [{ name: 'count_by_ward' }, { name: 'list_ward_patients' }] }] },
  };
  const confirmedRow = (tool: string) => ({ installId: INSTALL, archiveSha256: 'a'.repeat(64), server: 'synth', tool, state: 'confirmed', confirmed: { level: 'L1', purposes: ['clinical'], scopeSupport: 'none' }, confirmedSignature: 's', observedSignature: 's' });
  const svc = new DataPluginService({
    repo: {
      toolRoleRules: async () => new Map(rules),
      putToolRoleRule: async (_t: string, _i: string, server: string, tool: string, roles: string[] | null) => void (roles === null ? rules.delete(`${server}/${tool}`) : rules.set(`${server}/${tool}`, roles)),
      tools: async () => [confirmedRow('count_by_ward'), confirmedRow('list_ward_patients')],
      bindings: async () => [],
      runtime: async () => [],
      spaceRolesOf: async () => new Map([[SPACE, { ceiling: over.spaceCeiling === undefined ? ['doctor', 'nurse'] : over.spaceCeiling, roles: null }]]),
    } as never,
    installs: async () => [install],
    runners: [], control: {} as never, supervisors: new Map(), credentialExists: async () => false, claimsKeys: async () => ({}), deploymentDenied: [],
    tenantRoleNames: async () => over.roleNames ?? ['member', 'doctor', 'nurse'],
    spaceDirectory: async () => ({ spaces: [{ id: SPACE, name: '合成空间', status: 'active' as const }], disables: [] }),
    audit: { record: (e: unknown) => {
      if (over.auditFails) throw new Error('audit down');
      audits.push(e);
    } } as never,
    // A transaction: the rule and the audit commit only when the callback succeeds.
    tx: { inTenant: async (_t: string, fn: () => Promise<unknown>) => {
      const before = new Map(rules);
      const n = audits.length;
      try {
        const r = await fn();
        committed.push(...audits.slice(n));
        return r;
      } catch (error) {
        rules.clear();
        for (const [k, v] of before) rules.set(k, v);
        audits.splice(n);
        throw error;
      }
    } } as never,
    clock: { now: () => new Date() } as never,
  } as never);
  return { svc, rules, committed };
}

describe('REQ-DP-003 设定工具角色（PUT，规格 056 P1）', () => {
  it('REQ-DP-003 租户管理员保存规则（去重排序）并在同一事务写审计；null 删除规则', async () => {
    const { svc, rules, committed } = setup();
    await expect(svc.putToolRoles(admin, INSTALL, 'synth', 'count_by_ward', ['nurse', 'doctor', 'nurse'])).resolves.toEqual({ installId: INSTALL, server: 'synth', tool: 'count_by_ward', roles: ['doctor', 'nurse'] });
    expect(rules.get('synth/count_by_ward')).toEqual(['doctor', 'nurse']);
    expect(committed).toEqual([{ type: 'data-tool.roles', tenantId: T, actor: admin.memberId, target: INSTALL, after: { installId: INSTALL, server: 'synth', tool: 'count_by_ward', roles: ['doctor', 'nurse'] } }]);
    await svc.putToolRoles(admin, INSTALL, 'synth', 'count_by_ward', null);
    expect(rules.has('synth/count_by_ward')).toBe(false);
    await svc.putToolRoles(admin, INSTALL, 'synth', 'count_by_ward', []);
    expect(rules.get('synth/count_by_ward')).toEqual([]);
  });

  it('REQ-DP-003 非租户管理员（成员、空间负责人）403，先于查找，不写', async () => {
    const { svc, rules } = setup();
    for (const p of [member, owner]) await expect(svc.putToolRoles(p, randomUUID(), 'synth', 'count_by_ward', ['doctor'])).rejects.toMatchObject({ status: 403 });
    expect(rules.size).toBe(0);
  });

  it('REQ-DP-003 安装或工具不存在 404；角色不存在或格式不对 400 roles-invalid', async () => {
    const { svc, rules } = setup();
    await expect(svc.putToolRoles(admin, randomUUID(), 'synth', 'count_by_ward', ['doctor'])).rejects.toMatchObject({ status: 404 });
    await expect(svc.putToolRoles(admin, INSTALL, 'synth', 'no_such_tool', ['doctor'])).rejects.toMatchObject({ status: 404 });
    await expect(svc.putToolRoles(admin, INSTALL, 'other', 'count_by_ward', ['doctor'])).rejects.toMatchObject({ status: 404 });
    for (const bad of [['surgeon'], ['Doctor'], 'doctor', Array.from({ length: 17 }, () => 'doctor')]) {
      await expect(svc.putToolRoles(admin, INSTALL, 'synth', 'count_by_ward', bad as never), JSON.stringify(bad)).rejects.toMatchObject({ status: 400, publicCode: 'roles-invalid' });
    }
    expect(rules.size).toBe(0);
  });

  it('REQ-DP-003 审计写入失败即不生效（503 audit-unavailable）', async () => {
    const { svc, rules } = setup({ auditFails: true });
    await expect(svc.putToolRoles(admin, INSTALL, 'synth', 'count_by_ward', ['doctor'])).rejects.toMatchObject({ status: 503 });
    expect(rules.size).toBe(0);
  });

  it('REQ-DP-003 空间视图逐工具给出规则与本空间生效角色（空间上限 ∩ 工具规则）', async () => {
    const { svc } = setup();
    await svc.putToolRoles(admin, INSTALL, 'synth', 'count_by_ward', ['nurse']);
    const [row] = await svc.forSpace(admin, SPACE);
    expect((row as { tools: unknown[] }).tools).toEqual([
      { server: 'synth', tool: 'count_by_ward', level: 'L1', purposes: ['clinical'], toolRoles: ['nurse'], effectiveRoles: ['nurse'] },
      { server: 'synth', tool: 'list_ward_patients', level: 'L1', purposes: ['clinical'], toolRoles: null, effectiveRoles: ['doctor', 'nurse'] },
    ]);
  });

  it('REQ-DP-003 空间不限角色且工具不另限时，生效角色为 null（不限），不显示为全部拒绝；格式不对的规则才为 []', async () => {
    const { svc, rules } = setup({ spaceCeiling: null });
    await svc.putToolRoles(admin, INSTALL, 'synth', 'count_by_ward', ['nurse']);
    rules.set('synth/list_ward_patients', 'doctor' as never);
    const [row] = await svc.forSpace(admin, SPACE);
    expect((row as { tools: unknown[] }).tools).toEqual([
      { server: 'synth', tool: 'count_by_ward', level: 'L1', purposes: ['clinical'], toolRoles: ['nurse'], effectiveRoles: ['nurse'] },
      { server: 'synth', tool: 'list_ward_patients', level: 'L1', purposes: ['clinical'], toolRoles: 'doctor', effectiveRoles: [] },
    ]);
    rules.clear();
    const [plain] = await svc.forSpace(admin, SPACE);
    expect((plain as { tools: { effectiveRoles: unknown }[] }).tools.map((t) => t.effectiveRoles)).toEqual([null, null]);
  });
});
