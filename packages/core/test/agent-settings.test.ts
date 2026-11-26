// Spec 055: 设置 › 内置插件 / Agent 预设 — row states for the member's policy, switches limited to member-toggleable rows the
// platform keeps on, per-tenant / member / space settings, default presets, the effective row disables of a composition,
// and audit failures refusing. Synthetic data only; the adapter is a stub (core never imports a kernel package).
import { describe, expect, it } from 'vitest';
import type { BuiltinCatalog, CompositionPolicy, KernelAdapter, KernelRow } from '@guling/kernel-port';
import { AgentSettingsService, DomainError, builtinDisabledRows, type AgentSettingsRecord, type AgentSettingsStore, type AuditEvent, type Principal } from '../src/index.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SPACE = '33333333-3333-4333-8333-333333333333';
const OTHER_SPACE = '66666666-6666-4666-8666-666666666666';
const member = (tenantId = A, memberId = '55555555-5555-4555-8555-555555555555'): Principal => ({ tenantId, memberId, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[SPACE, ['member']], [OTHER_SPACE, ['member']]]) }) as Principal;

const CATALOG: BuiltinCatalog = {
  rows: [
    { id: 'agent-instructions', title: '工作区指令加载', session: true, memberToggleable: false },
    { id: 'tool-bash', title: 'Bash 命令工具', session: true, memberToggleable: true },
    { id: 'tool-fs', title: '文件读写工具', session: true, memberToggleable: true },
    { id: 'tool-skill', title: '技能工具', session: true, memberToggleable: true },
    { id: 'tool-web', title: '网页工具', session: true, memberToggleable: false },
    { id: 'bash-sandbox', title: 'Bash 沙箱', session: false, memberToggleable: false },
    { id: 'storage', title: '存储', session: false, memberToggleable: false },
  ],
  modes: [
    { id: 'standard', title: '标准模式', description: 'd', order: 1, kind: 'composition', disabledRows: [] },
    { id: 'ptc', title: 'PTC 模式', description: 'd', order: 2, kind: 'unsupported', disabledRows: [], unsupportedReason: '暂不可用' },
    { id: 'minimal', title: '极简模式', description: 'd', order: 3, kind: 'composition', disabledRows: ['tool-skill'] },
    { id: 'cordis', title: '创造模式', description: 'd', order: 4, kind: 'authoring', disabledRows: [] },
  ],
  defaultMode: 'standard',
};
const row = (id: string, enabled: boolean, condition?: string): KernelRow => ({ id, bundle: 'b', enabled, ...(condition === undefined ? {} : { condition }) });
const BASE: Record<string, KernelRow[]> = {
  personal: [row('agent-instructions', true), row('tool-bash', true), row('tool-fs', true), row('tool-skill', true), row('tool-web', false), row('bash-sandbox', true, '!!js x'), row('storage', true)],
  'personal-no-local-tools': [row('agent-instructions', true), row('tool-bash', false), row('tool-fs', false), row('tool-skill', true), row('tool-web', false), row('bash-sandbox', true, '!!js x'), row('storage', true)],
};
const adapter = { capabilities: { personalComposition: true, externalProfileDir: 'per-entry' }, builtinCatalog: () => CATALOG, profilePreparation: { baseRows: (p: CompositionPolicy) => BASE[p] ?? [] } } as unknown as KernelAdapter;

const k = (t: string, m: string, s: string) => `${t}|${m}|${s}`;
function memStore(): AgentSettingsStore & { data: Map<string, AgentSettingsRecord> } {
  const data = new Map<string, AgentSettingsRecord>();
  const get = (t: string, m: string, s: string) => data.get(k(t, m, s)) ?? { defaultPreset: null, disabledRows: [] };
  return {
    data,
    get: async (t, m, s) => data.get(k(t, m, s)),
    setRows: async (t, m, s, rows) => void data.set(k(t, m, s), { ...get(t, m, s), disabledRows: [...rows] }),
    setDefaultPreset: async (t, m, s, preset) => void data.set(k(t, m, s), { ...get(t, m, s), defaultPreset: preset }),
  };
}

function setup(o: { localTools?: boolean; auditFails?: boolean } = {}) {
  const store = memStore();
  const events: AuditEvent[] = [];
  const svc = new AgentSettingsService({
    store,
    audit: {
      record: (e) => {
        if (o.auditFails === true) throw new Error('audit down');
        events.push(e);
      },
    },
    tenancy: {
      assertCanEnterSpace: async (p, spaceId) => {
        if (!p.spaceRoles.has(spaceId)) throw new DomainError('forbidden', '无权进入该空间');
      },
    },
    adapterFor: async () => adapter,
    localTools: async () => o.localTools ?? true,
    spacePresets: async () => [
      { name: 'ward-notes', available: true },
      { name: 'retired-one', available: false },
    ],
  });
  return { svc, store, events };
}

const stateOf = (v: { rows: { id: string; state: string; lockedReason?: string; toggleable: boolean }[] }, id: string) => v.rows.find((r) => r.id === id);

describe('规格 055 内置插件与 Agent 预设（core）', () => {
  it('REQ-SES-010 行状态按成员的策略：平台已停用、本地工具关闭、条件启用、固定行', async () => {
    const { svc } = setup();
    const v = await svc.view(member(), SPACE);
    expect(v).toMatchObject({ policy: 'personal', defaultPreset: 'standard' });
    expect(v.modes.map((m) => m.id)).toEqual(['standard', 'ptc', 'minimal', 'cordis']);
    expect(stateOf(v, 'tool-bash')).toMatchObject({ state: 'enabled', toggleable: true });
    expect(stateOf(v, 'tool-web')).toMatchObject({ state: 'platform-disabled', lockedReason: 'platform', toggleable: false });
    expect(stateOf(v, 'bash-sandbox')).toMatchObject({ state: 'conditional', lockedReason: 'fixed' });
    expect(stateOf(v, 'agent-instructions')).toMatchObject({ state: 'enabled', lockedReason: 'fixed', toggleable: false });
    const off = await setup({ localTools: false }).svc.view(member(), SPACE);
    expect(off.policy).toBe('personal-no-local-tools');
    expect(stateOf(off, 'tool-bash')).toMatchObject({ state: 'platform-disabled', lockedReason: 'local-tools-off', toggleable: false });
  });

  it('REQ-PLG-003 成员不能开启平台停用的行，也不能停用固定行；可停用行的开关有审计', async () => {
    const { svc, events } = setup({ localTools: false });
    await expect(svc.setRow(member(), SPACE, 'tool-web', true)).rejects.toMatchObject({ publicCode: 'row-platform-disabled', status: 409 });
    // Local tools off: the space's switch wins over the member (no way to switch bash back on here).
    await expect(svc.setRow(member(), SPACE, 'tool-bash', true)).rejects.toMatchObject({ publicCode: 'row-platform-disabled' });
    await expect(svc.setRow(member(), SPACE, 'agent-instructions', false)).rejects.toMatchObject({ publicCode: 'row-not-toggleable' });
    await expect(svc.setRow(member(), SPACE, 'no-such-row', false)).rejects.toMatchObject({ status: 404 });
    await expect(svc.setRow(member(), SPACE, '../x', false)).rejects.toMatchObject({ status: 400 });
    const v = await svc.setRow(member(), SPACE, 'tool-skill', false);
    expect(stateOf(v, 'tool-skill')).toMatchObject({ state: 'member-disabled', toggleable: true });
    expect(events.map((e) => e.type)).toEqual(['agent-settings.row-disabled']);
    expect(stateOf(await svc.setRow(member(), SPACE, 'tool-skill', true), 'tool-skill')?.state).toBe('enabled');
  });

  it('REQ-PLG-003 空间关闭本地工具后，成员仍可撤销自己存下的停用（只删除记录，不开启任何行）', async () => {
    const on = setup();
    await on.svc.setRow(member(), SPACE, 'tool-bash', false);
    const off = new AgentSettingsService({ store: on.store, audit: { record: () => undefined }, tenancy: { assertCanEnterSpace: async () => undefined }, adapterFor: async () => adapter, localTools: async () => false });
    const v = await off.setRow(member(), SPACE, 'tool-bash', true);
    expect(stateOf(v, 'tool-bash')?.state).toBe('platform-disabled');
    expect([...on.store.data.values()][0]?.disabledRows).toEqual([]);
  });

  it('REQ-PLG-003 设置按租户、成员与空间隔离；不能进入的空间 403', async () => {
    const { svc } = setup();
    await svc.setRow(member(A), SPACE, 'tool-bash', false);
    await svc.setDefaultPreset(member(A), SPACE, 'minimal');
    expect(stateOf(await svc.view(member(A), SPACE), 'tool-bash')?.state).toBe('member-disabled');
    // Another tenant (same member id), another member and another space each see nothing of it.
    for (const [p, space] of [[member(B), SPACE], [member(A, '77777777-7777-4777-8777-777777777777'), SPACE], [member(A), OTHER_SPACE]] as const) {
      const v = await svc.view(p, space);
      expect(stateOf(v, 'tool-bash')?.state).toBe('enabled');
      expect(v.defaultPreset).toBe('standard');
    }
    const outsider = { ...member(), spaceRoles: new Map() } as Principal;
    await expect(svc.view(outsider, SPACE)).rejects.toMatchObject({ status: 403 });
    await expect(svc.setRow(outsider, SPACE, 'tool-bash', false)).rejects.toMatchObject({ status: 403 });
    await expect(svc.setDefaultPreset(outsider, SPACE, 'minimal')).rejects.toMatchObject({ status: 403 });
  });

  it('REQ-SES-010 默认预设：标准 / 极简与本空间可用的 preset；PTC、创造模式与不可用的 preset 被拒', async () => {
    const { svc, events } = setup();
    expect(stateOf(await svc.setDefaultPreset(member(), SPACE, 'minimal'), 'tool-skill')?.state).toBe('preset-disabled');
    expect((await svc.setDefaultPreset(member(), SPACE, 'preset:ward-notes')).defaultPreset).toBe('preset:ward-notes');
    for (const bad of ['ptc', 'cordis', 'preset:retired-one', 'preset:unknown', 'preset:Bad Name']) await expect(svc.setDefaultPreset(member(), SPACE, bad), bad).rejects.toMatchObject({ publicCode: 'preset-not-selectable' });
    expect(events.map((e) => e.after)).toEqual([{ preset: 'minimal' }, { preset: 'preset:ward-notes' }]);
    expect(await svc.defaultSpacePreset(A, member().memberId, SPACE)).toBe('ward-notes');
  });

  it('REQ-AUD-001 审计写入失败即拒绝，设置不变', async () => {
    const { svc, store } = setup({ auditFails: true });
    await expect(svc.setRow(member(), SPACE, 'tool-bash', false)).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    await expect(svc.setDefaultPreset(member(), SPACE, 'minimal')).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(store.data.size).toBe(0);
  });

  it('REQ-PLG-003 生效的内置行停用只取可停用且平台开启的行（成员的与默认预设的并集）', async () => {
    expect(builtinDisabledRows(CATALOG, BASE.personal!, undefined)).toEqual([]);
    expect(builtinDisabledRows(CATALOG, BASE.personal!, { defaultPreset: 'minimal', disabledRows: ['tool-bash', 'agent-instructions', 'tool-web'] })).toEqual(['tool-bash', 'tool-skill']);
    expect(builtinDisabledRows(CATALOG, BASE['personal-no-local-tools']!, { defaultPreset: null, disabledRows: ['tool-bash', 'tool-fs'] })).toEqual([]);
    const { svc, store } = setup();
    await svc.setRow(member(), SPACE, 'tool-fs', false);
    expect(await svc.disabledRowsFor(A, member().memberId, SPACE, adapter, 'personal')).toEqual(['tool-fs']);
    // Authoring compositions never take built-in row disables (the dialect refuses base rows there).
    expect(await svc.disabledRowsFor(A, member().memberId, SPACE, adapter, 'authoring')).toEqual([]);
    // Fail closed: a read failure refuses the start.
    store.get = async () => {
      throw new Error('db down');
    };
    await expect(svc.disabledRowsFor(A, member().memberId, SPACE, adapter, 'personal')).rejects.toMatchObject({ publicCode: 'agent-settings-unavailable' });
  });
});
