import { describe, expect, it } from 'vitest';
import { ConsoleService, DEFAULT_SPACE_CONFIG, can, type AuditEvent, type ModelCatalogStore, type ModelEntry, type Principal, type SpaceConfig, type SpaceConfigStore } from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const S = '33333333-3333-4333-8333-333333333333';
const admin: Principal = { tenantId: T, memberId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map() };
const owner: Principal = { ...admin, tenantRoles: [], spaceRoles: new Map([[S, ['space_owner']]]) };
const auditor: Principal = { ...admin, tenantRoles: ['auditor'] };
const member: Principal = { ...admin, tenantRoles: [], spaceRoles: new Map([[S, ['member']]]) };

function setup() {
  const spaces = new Map<string, { raw: Record<string, unknown>; revision: number }>([[S, { raw: { kernelVersion: '0.2.2-rc.2' }, revision: 3 }]]);
  const models = new Map<string, ModelEntry>([['ds-chat', { name: 'ds-chat', backend: 'deepseek', backendModel: 'deepseek-chat', egress: true, keyRef: 'openbao:kv/models/deepseek', updatedAt: new Date() }]]);
  const configs: SpaceConfigStore = {
    lockForUpdate: async (_t, id) => spaces.get(id),
    read: async (_t, id) => spaces.get(id),
    write: async (_t, id, config, revision) => {
      const prev = spaces.get(id)!;
      spaces.set(id, { raw: { ...config, ...(prev.raw.kernelVersion ? { kernelVersion: prev.raw.kernelVersion } : {}) }, revision });
    },
  };
  const store: ModelCatalogStore = {
    list: async () => [...models.values()],
    upsert: async (_t, e) => {
      const m = { ...e, updatedAt: new Date() };
      models.set(e.name, m);
      return m;
    },
    lockShared: async (_t, names) => names.filter((n) => models.has(n)),
    lockForDelete: async (_t, n) => models.has(n),
    referencedBy: async (_t, n) => [...spaces.entries()].filter(([, s]) => JSON.stringify((s.raw as Partial<SpaceConfig>).modelRoute ?? {}).includes(`"${n}"`)).map(([id]) => id),
    remove: async (_t, n) => void models.delete(n),
  };
  const audits: AuditEvent[] = [];
  const svc = new ConsoleService({ configs, models: store, auditQuery: { search: async () => [], rows: async () => [] }, audit: { record: (e) => void audits.push(e) } });
  return { svc, spaces, models, audits };
}
const cfg = (over: Partial<SpaceConfig> = {}): SpaceConfig => ({ ...DEFAULT_SPACE_CONFIG, ...over });

describe('REQ-TEN-004 AC4 空间配置', () => {
  it('reads with defaults and the reserved kernel version; owners, admins and auditors may read, members may not', async () => {
    const { svc } = setup();
    expect(await svc.getSpaceConfig(auditor, S)).toEqual({ revision: 3, kernelVersion: '0.2.2-rc.2', config: DEFAULT_SPACE_CONFIG });
    await expect(svc.getSpaceConfig(member, S)).rejects.toMatchObject({ status: 403 });
    await expect(svc.getSpaceConfig(admin, '99999999-9999-4999-8999-999999999999')).rejects.toMatchObject({ status: 404 });
  });

  it('saves with the current revision, bumps it, keeps the kernel version, audits only revisions and changed keys', async () => {
    const { svc, spaces, audits } = setup();
    const saved = await svc.putSpaceConfig(owner, S, { revision: 3, config: cfg({ presets: ['soap'], modelRoute: { orchestrator: 'ds-chat' } }) });
    expect(saved).toMatchObject({ revision: 4, kernelVersion: '0.2.2-rc.2' });
    expect(spaces.get(S)!.raw.kernelVersion).toBe('0.2.2-rc.2');
    expect(audits).toEqual([{ type: 'space.config', tenantId: T, actor: owner.memberId, target: S, before: { revision: 3 }, after: { revision: 4, changedKeys: ['presets', 'modelRoute'] } }]);
  });

  it('a stale revision is a conflict (409); an unknown model is invalid (400); members and auditors cannot write', async () => {
    const { svc } = setup();
    await expect(svc.putSpaceConfig(admin, S, { revision: 2, config: cfg() })).rejects.toMatchObject({ status: 409 });
    await expect(svc.putSpaceConfig(admin, S, { revision: 3, config: cfg({ modelRoute: { executor: 'nope' } }) })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('nope') });
    await expect(svc.putSpaceConfig(member, S, { revision: 3, config: cfg() })).rejects.toMatchObject({ status: 403 });
    await expect(svc.putSpaceConfig(auditor, S, { revision: 3, config: cfg() })).rejects.toMatchObject({ status: 403 });
  });
});

describe('REQ-MOD-002 AC5 模型目录', () => {
  it('admins manage; owners list; a referenced model cannot be removed (409)', async () => {
    const { svc, audits } = setup();
    expect((await svc.listModels(owner)).map((m) => m.name)).toEqual(['ds-chat']);
    await expect(svc.listModels(member)).rejects.toMatchObject({ status: 403 });
    await expect(svc.putModel(owner, { name: 'x', backend: 'sim', backendModel: 'sim', egress: false, keyRef: null })).rejects.toMatchObject({ status: 403 });
    await svc.putModel(admin, { name: 'local-qwen', backend: 'ollama', backendModel: 'qwen2.5:7b', egress: false, keyRef: null });
    await svc.putSpaceConfig(admin, S, { revision: 3, config: cfg({ modelRoute: { orchestrator: 'ds-chat' } }) });
    await expect(svc.removeModel(admin, 'ds-chat')).rejects.toMatchObject({ status: 409 });
    await svc.removeModel(admin, 'local-qwen');
    await expect(svc.removeModel(admin, 'local-qwen')).rejects.toMatchObject({ status: 404 });
    expect(audits.map((a) => a.type)).toEqual(['model.upserted', 'space.config', 'model.removed']);
  });
});

describe('REQ-AUD-002 AC7 审计查询权限', () => {
  it('only auditors and platform admins search or verify (tenant admins do not: separation of duties)', async () => {
    const { svc } = setup();
    await expect(svc.searchAudit(admin, {})).rejects.toMatchObject({ status: 403 });
    await expect(svc.verifyAudit(admin)).rejects.toMatchObject({ status: 403 });
    expect(await svc.searchAudit(auditor, { limit: 500 })).toEqual([]);
    expect(await svc.verifyAudit(auditor)).toEqual({ ok: true, count: 0, head: '0'.repeat(64) });
  });

  it('permission matrix for the new actions', () => {
    expect([admin, owner, auditor, member].map((p) => can(p, 'model.list'))).toEqual([true, true, false, false]);
    expect([admin, owner, auditor, member].map((p) => can(p, 'model.manage'))).toEqual([true, false, false, false]);
    expect([admin, owner, auditor, member].map((p) => can(p, 'space.config.read', { spaceId: S }))).toEqual([true, true, true, false]);
  });
});
