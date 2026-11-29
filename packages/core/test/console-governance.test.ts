// Spec 056 package A: the governance overview — policy serialisation, approval metadata only and filtered by owned
// spaces, the plugin matrix, the runtime view and a profile summary without any DSH_HOME path. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { ACCESS_POLICY } from '../src/access-policy.ts';
import type { Principal } from '../src/authz.ts';
import { ConsoleGovernanceService, type ApprovalMetaRow, type GovernanceDeps } from '../src/console-governance.ts';
import { DomainError } from '../src/errors.ts';

const T = '00000000-0000-4000-8000-0000000000aa';
const S1 = '00000000-0000-4000-8000-000000000011';
const S2 = '00000000-0000-4000-8000-000000000022';
const M = '00000000-0000-4000-8000-000000000001';
const CAPS = {
  perSessionWorkingDirectory: true, contextPropagation: 'session-tool-headers', perSessionModel: false, cancel: true, resume: false, externalPermissionRequests: true,
  subagentsInheritSessionTools: false, instructionFiles: true, healthCheck: true, instructionBudgetBytes: 65536, personalComposition: true, profilePreparation: 'dsh-plugin-cli',
  externalProfileDir: 'none', permissionForwarding: true, authoringComposition: false,
} as const;

const who = (o: { admin?: boolean; auditor?: boolean; owns?: string[]; member?: string[] } = {}): Principal => ({
  tenantId: T, memberId: M, platformAdmin: false,
  tenantRoles: [...(o.admin ? ['tenant_admin'] : []), ...(o.auditor ? ['auditor'] : [])],
  spaceRoles: new Map<string, readonly string[]>([...(o.owns ?? []).map((s) => [s, ['space_owner', 'member']] as const), ...(o.member ?? []).map((s) => [s, ['member']] as const)]),
  memberships: new Set([...(o.owns ?? []), ...(o.member ?? [])]),
});

const row = (spaceId: string, n: number): ApprovalMetaRow => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, kind: 'write', status: 'pending', spaceId, spaceName: spaceId === S1 ? '心内科（合成）' : '质控科（合成）',
  memberId: M, memberName: '医生甲（合成）', createdAt: new Date('2026-11-28T00:00:00Z'), expiresAt: new Date('2026-11-28T01:00:00Z'), decidedAt: null, overdue: n === 1,
});

function deps(over: Partial<GovernanceDeps> = {}, calls: string[] = []): GovernanceDeps {
  return {
    spaces: async () => [{ id: S1, name: '心内科（合成）', status: 'active' }, { id: S2, name: '质控科（合成）', status: 'active', kernelVersion: '0.9.0' }],
    spaceConfig: async (_t, id) => (id === S2 ? { defaultPurpose: 'research', localTools: false, breakGlassMaxMinutes: 30 } : {}),
    approvals: {
      overview: async (_t, f) => {
        calls.push(`approvals:${f.spaceIds === null ? 'all' : f.spaceIds.join(',')}`);
        const rows = [row(S1, 1), row(S2, 2)].filter((r) => f.spaceIds === null || f.spaceIds.includes(r.spaceId));
        return { rows, counts: { pending: rows.length, answered: 0, approved: 3, rejected: 0, expired: 1, cancelled: 0 }, overdue: 1 };
      },
    },
    kernels: () => ({ production: '1.0.0', versions: ['0.9.0', '1.0.0'] }),
    capabilities: () => ({ ...CAPS }),
    instances: async () => [
      { kernelVersion: '1.0.0', status: 'ready', personal: true, spaceId: S1 },
      { kernelVersion: '1.0.0', status: 'stopped', personal: true, spaceId: S1 },
      { kernelVersion: '1.0.0', status: 'ready', personal: false, spaceId: null },
    ],
    profile: async () => ({ models: ['local-qwen', 'cloud-ds'], defaultModel: 'local-qwen' }),
    instruction: async (_t, scope) => (scope === 'tenant' ? '统一使用合成数据。' : undefined),
    baseRows: async () => ['tool-bash', 'agent-team'],
    installs: async (_p, f) => {
      calls.push(`installs:${f.list}:${f.scope ?? f.spaceId}`);
      if (f.list === 'disables') return { installs: [], disables: [{ disableId: '00000000-0000-4000-8000-0000000000d1', spaceId: S1, packageName: 'pkg-off' }], nextCursor: null };
      const base = { title: '合成插件', version: '1.0.0', state: 'active', kind: 'dsh' as const };
      return f.scope === 'tenant'
        ? { installs: [{ ...base, installId: '00000000-0000-4000-8000-0000000000e1', scope: 'tenant', packageName: 'pkg-on' }, { ...base, installId: '00000000-0000-4000-8000-0000000000e2', scope: 'tenant', packageName: 'pkg-data', kind: 'data' }], disables: [], nextCursor: null }
        : { installs: [{ ...base, installId: '00000000-0000-4000-8000-0000000000e3', scope: 'space', packageName: 'pkg-off' }], disables: [], nextCursor: null };
    },
    dataPlugins: async () => [{
      installId: '00000000-0000-4000-8000-0000000000e2', title: '检验数据（合成）', version: '2.0.0', scope: 'tenant', sandbox: 'ready',
      tools: [{ server: 'lab', tool: 'query_results', level: 'L2', purposes: ['clinical'], toolRoles: null, effectiveRoles: ['doctor'] }], disabled: false, disableId: null, ceilingRoles: ['doctor', 'nurse'], roles: ['doctor'], effectiveRoles: ['doctor'],
    }],
    connectors: async () => [{ id: '00000000-0000-4000-8000-0000000000c1', name: 'p-ward', title: '病区连接器（合成）', status: 'active', currentVersion: { version: 3 } }],
    ...over,
  };
}

const code = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return 'ok';
  } catch (error) {
    return error instanceof DomainError ? `${error.status}:${error.publicCode}` : 'other';
  }
};

describe('规格 056 包 A 治理总览', () => {
  it('REQ-TEN-006 数据权限策略按登记的策略序列化，空间负责人只看自己负责的空间', async () => {
    const svc = new ConsoleGovernanceService(deps());
    const v = await svc.accessPolicy(who({ admin: true }));
    expect(v.version).toBe(ACCESS_POLICY.version);
    expect(v.purposes.map((x) => x.purpose)).toEqual(['clinical', 'qc_audit', 'research']);
    expect(v.purposes.find((x) => x.purpose === 'research')).toMatchObject({ maxLevel: 'L1', write: 'deny', handleArgs: 'deny', breakGlass: false });
    expect(v.spaces).toEqual([
      { spaceId: S1, spaceName: '心内科（合成）', status: 'active', defaultPurpose: 'clinical', maxLevel: 'L2', breakGlassMaxMinutes: 0, grantRequestsAllowed: false },
      { spaceId: S2, spaceName: '质控科（合成）', status: 'active', defaultPurpose: 'research', maxLevel: 'L1', breakGlassMaxMinutes: 30, grantRequestsAllowed: false },
    ]);
    expect((await svc.accessPolicy(who({ auditor: true }))).spaces).toHaveLength(2);
    expect((await svc.accessPolicy(who({ owns: [S2] }))).spaces.map((s) => s.spaceId)).toEqual([S2]);
    expect(await code(() => svc.accessPolicy(who({ member: [S1] })))).toBe('403:forbidden');
  });

  it('REQ-APR-001 审批总览只含元数据，空间负责人只见负责的空间且越权在查询前拒绝', async () => {
    const calls: string[] = [];
    const svc = new ConsoleGovernanceService(deps({}, calls));
    const all = await svc.approvals(who({ admin: true }));
    expect(all.items).toHaveLength(2);
    expect(all.counts.approved).toBe(3);
    expect(all.overdue).toBe(1);
    for (const item of all.items) expect(Object.keys(item).toSorted()).toEqual(['createdAt', 'decidedAt', 'expiresAt', 'id', 'kind', 'member', 'overdue', 'spaceId', 'spaceName', 'status']);
    expect(JSON.stringify(all)).not.toMatch(/"(title|question|answer|options)"/);
    const owner = await svc.approvals(who({ owns: [S1], member: [S2] }));
    expect(owner.items.map((i) => i.spaceId)).toEqual([S1]);
    expect(calls.at(-1)).toBe(`approvals:${S1}`);
    const before = calls.length;
    expect(await code(() => svc.approvals(who({ owns: [S1] }), { spaceId: S2 }))).toBe('403:forbidden');
    expect(await code(() => svc.approvals(who({ member: [S1] })))).toBe('403:forbidden');
    expect(await code(() => svc.approvals(who({ auditor: true })))).toBe('403:forbidden');
    expect(calls.length).toBe(before);
    // A repository row outside the caller's spaces is never shown.
    const leaky = new ConsoleGovernanceService(deps({ approvals: { overview: async () => ({ rows: [row(S2, 9)], counts: { pending: 1, answered: 0, approved: 0, rejected: 0, expired: 0, cancelled: 0 }, overdue: 0 }) } }));
    expect(await code(() => leaky.approvals(who({ owns: [S1] })))).toBe('503:governance-unavailable');
    // Read failure: 503, never an empty list.
    const broken = new ConsoleGovernanceService(deps({ approvals: { overview: async () => { throw new Error('db down'); } } }));
    expect(await code(() => broken.approvals(who({ admin: true })))).toBe('503:governance-unavailable');
  });

  it('REQ-APR-001 超过上限时只返回最新 200 条并标记 truncated', async () => {
    const many = Array.from({ length: 201 }, (_, i) => row(S1, i + 10));
    const svc = new ConsoleGovernanceService(deps({ approvals: { overview: async () => ({ rows: many, counts: { pending: 250, answered: 0, approved: 0, rejected: 0, expired: 0, cancelled: 0 }, overdue: 0 }) } }));
    const r = await svc.approvals(who({ admin: true }));
    expect(r.items).toHaveLength(200);
    expect(r.truncated).toBe(true);
    expect(r.counts.pending).toBe(250);
  });

  it('REQ-PLG-003 插件权限矩阵汇总市场、数据与连接器插件，数据插件不重复，越权 403，不存在 404', async () => {
    const calls: string[] = [];
    const svc = new ConsoleGovernanceService(deps({}, calls));
    const m = await svc.pluginPermissions(who({ admin: true }), S1);
    expect(m.sources).toEqual({ market: 'ok', data: 'ok', connector: 'ok' });
    expect(m.rows.map((r) => `${r.kind}:${r.name}:${r.effective}`)).toEqual(['market:pkg-on:true', 'market:pkg-off:false', 'data:pkg-data:true', 'connector:p-ward:true']);
    expect(m.rows.find((r) => r.name === 'pkg-off')).toMatchObject({ disabled: true, disableId: '00000000-0000-4000-8000-0000000000d1' });
    expect(m.rows.find((r) => r.kind === 'data')).toMatchObject({ ceilingRoles: ['doctor', 'nurse'], roles: ['doctor'], effectiveRoles: ['doctor'], tools: [{ server: 'lab', tool: 'query_results', level: 'L2', purposes: ['clinical'], toolRoles: null, effectiveRoles: ['doctor'] }] });
    expect(m.localTools).toBe(true);
    // Spec 056 P1: the tenant's role names (the choices of a data tool's role rule), sorted; none without the source.
    expect(m.roleNames).toEqual([]);
    const withRoles = new ConsoleGovernanceService(deps({ roleNames: async () => ['nurse', 'doctor', 'member'] }));
    expect((await withRoles.pluginPermissions(who({ admin: true }), S1)).roleNames).toEqual(['doctor', 'member', 'nurse']);
    // Space owners do not get the tenant's role names (security review L3).
    expect((await withRoles.pluginPermissions(who({ owns: [S1] }), S1)).roleNames).toEqual([]);
    const before = calls.length;
    expect(await code(() => svc.pluginPermissions(who({ owns: [S1] }), S2))).toBe('403:forbidden');
    expect(calls.length).toBe(before);
    expect(await code(() => svc.pluginPermissions(who({ admin: true }), '00000000-0000-4000-8000-0000000000ff'))).toBe('404:space-not-found');
    expect((await svc.pluginPermissions(who({ owns: [S1] }), S1)).rows.length).toBe(4);
    // Services not enabled: marked unavailable (never shown as an empty list).
    const bare = new ConsoleGovernanceService(deps({ installs: undefined, dataPlugins: undefined, connectors: undefined }));
    expect((await bare.pluginPermissions(who({ admin: true }), S1)).sources).toEqual({ market: 'unavailable', data: 'unavailable', connector: 'unavailable' });
    // A failing source: 503.
    const failing = new ConsoleGovernanceService(deps({ dataPlugins: async () => { throw new DomainError('unavailable', 'x', { publicCode: 'data-plugins-unavailable' }); } }));
    expect(await code(() => failing.pluginPermissions(who({ admin: true }), S1))).toBe('503:governance-unavailable');
  });

  it('REQ-KER-008 运行时：各版本能力按名列出，空间负责人只见自己的空间', async () => {
    const svc = new ConsoleGovernanceService(deps());
    const r = await svc.runtime(who({ admin: true }));
    expect(r.production).toBe('1.0.0');
    expect(r.versions.map((v) => [v.version, v.production])).toEqual([['0.9.0', false], ['1.0.0', true]]);
    expect(r.versions[0]!.capabilities).toContainEqual({ name: 'profilePreparation', value: 'dsh-plugin-cli' });
    expect(r.versions[0]!.capabilities).toContainEqual({ name: 'instructionBudgetBytes', value: 65536 });
    expect(r.spaces).toEqual([
      { spaceId: S1, spaceName: '心内科（合成）', status: 'active', kernelVersion: '1.0.0', pinned: false, personalInstances: 1 },
      { spaceId: S2, spaceName: '质控科（合成）', status: 'active', kernelVersion: '0.9.0', pinned: true, personalInstances: 0 },
    ]);
    expect(r.instances).toEqual([{ kernelVersion: '1.0.0', shared: 1, personal: 1 }]);
    const o = await svc.runtime(who({ owns: [S2] }));
    expect(o.spaces.map((s) => s.spaceId)).toEqual([S2]);
    expect(o.instances).toEqual([]);
    expect(await code(() => svc.runtime(who({ auditor: true })))).toBe('403:forbidden');
  });

  it('REQ-KER-010 下发配置摘要只含名称与字数，不含文本、路径与网关地址', async () => {
    const svc = new ConsoleGovernanceService(deps());
    const s = await svc.kernelProfile(who({ admin: true }), S1);
    expect(s).toMatchObject({ spaceId: S1, kernelVersion: '1.0.0', models: ['local-qwen', 'cloud-ds'], defaultModel: 'local-qwen', localTools: true, baseRows: ['agent-team', 'tool-bash'], plugins: ['pkg-data', 'pkg-on'] });
    expect(s.capabilities).toContain('profilePreparation');
    expect(s.capabilities).not.toContain('externalProfileDir');
    expect(s.capabilities).not.toContain('perSessionModel');
    expect(s.instructions).toEqual([{ layer: 'tenant', present: true, chars: 9 }, { layer: 'space', present: false, chars: 0 }]);
    const text = JSON.stringify(s);
    expect(text).not.toContain('统一使用合成数据');
    expect(text).not.toMatch(/DSH_HOME|\/data\/|https?:|\.dsh|profiles\//);
    expect((await svc.kernelProfile(who({ admin: true }), S2)).localTools).toBe(false);
    expect(await code(() => svc.kernelProfile(who({ owns: [S1] }), S2))).toBe('403:forbidden');
    expect(await code(() => svc.kernelProfile(who({ member: [S1] }), S1))).toBe('403:forbidden');
    const noPersonal = new ConsoleGovernanceService(deps({ baseRows: async () => undefined }));
    expect((await noPersonal.kernelProfile(who({ owns: [S1] }), S1)).baseRows).toBeNull();
  });
});
