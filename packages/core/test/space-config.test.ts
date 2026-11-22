import { describe, expect, it, vi } from 'vitest';
import { ConsoleService, DEFAULT_SPACE_CONFIG, breakGlassCapOf, can, type AuditEvent, type ModelCatalogStore, type ModelEntry, type Principal, type SpaceConfig, type SpaceConfigStore } from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const S = '33333333-3333-4333-8333-333333333333';
const admin: Principal = { tenantId: T, memberId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map() };
const owner: Principal = { ...admin, tenantRoles: [], spaceRoles: new Map([[S, ['space_owner']]]) };
const auditor: Principal = { ...admin, tenantRoles: ['auditor'] };
const member: Principal = { ...admin, tenantRoles: [], spaceRoles: new Map([[S, ['member']]]) };

function setup(auditorCount = 1) {
  const spaces = new Map<string, { raw: Record<string, unknown>; revision: number }>([[S, { raw: { kernelVersion: '0.2.2-rc.2' }, revision: 3 }]]);
  const models = new Map<string, ModelEntry>([
    ['ds-chat', { name: 'ds-chat', backend: 'deepseek', backendModel: 'deepseek-chat', egress: true, keyRef: `openbao:kv/guling/${T}/models/deepseek`, updatedAt: new Date() }],
    ['local-qwen', { name: 'local-qwen', backend: 'ollama', backendModel: 'qwen2.5:7b', egress: false, keyRef: null, updatedAt: new Date() }],
  ]);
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
    lockShared: async (_t, names) => names.filter((n) => models.has(n)).map((n) => ({ name: n, egress: models.get(n)!.egress, backend: models.get(n)!.backend })),
    lockForDelete: async (_t, n) => models.get(n),
    referencedBy: async (_t, n) => [...spaces.entries()].filter(([, s]) => JSON.stringify((s.raw as Partial<SpaceConfig>).modelRoute ?? {}).includes(`"${n}"`)).map(([id]) => ({ id, name: `空间-${id.slice(0, 4)}` })),
    remove: async (_t, n) => void models.delete(n),
    getEgress: async () => egress.allowed,
    setEgress: async (_t, allowed) => {
      const before = egress.allowed;
      egress.allowed = allowed;
      return before;
    },
  };
  const egress = { allowed: false };
  const audits: AuditEvent[] = [];
  const searched: { limit: number }[] = [];
  let scans = 0;
  const svc = new ConsoleService({
    configs,
    models: store,
    auditQuery: {
      search: async (_t, f) => (searched.push(f), []),
      rows: async () => (scans++, await new Promise((r) => setTimeout(r, 5)), []),
    },
    audit: { record: (e) => void audits.push(e) },
    auditors: { countActiveAuditors: async () => auditorCount },
  });
  return { svc, spaces, models, audits, searched, scans: () => scans };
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
    const saved = await svc.putSpaceConfig(owner, S, { revision: 3, config: cfg({ presets: ['soap'], modelRoute: { orchestrator: 'local-qwen' } }) });
    expect(saved).toMatchObject({ revision: 4, kernelVersion: '0.2.2-rc.2' });
    expect(spaces.get(S)!.raw.kernelVersion).toBe('0.2.2-rc.2');
    expect(audits).toEqual([{ type: 'space.config', tenantId: T, actor: owner.memberId, target: S, before: { revision: 3 }, after: { revision: 4, changedKeys: ['modelRoute'] } }]);
  });

  it('REQ-TEN-004 空间配置 presets 字段被忽略（规格 036 AC9：可用集合以已发布的 preset 为准）', async () => {
    const { svc, spaces } = setup();
    const saved = await svc.putSpaceConfig(owner, S, { revision: 3, config: cfg({ presets: ['soap', 'ward'] }) });
    expect(saved.config).not.toHaveProperty('presets');
    expect(spaces.get(S)!.raw).not.toHaveProperty('presets');
    expect((await svc.getSpaceConfig(owner, S)).config).not.toHaveProperty('presets');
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
    expect((await svc.listModels(owner)).map((m) => m.name)).toEqual(['ds-chat', 'local-qwen']);
    await expect(svc.listModels(member)).rejects.toMatchObject({ status: 403 });
    await expect(svc.putModel(owner, { name: 'x', backend: 'sim', backendModel: 'sim', egress: false, keyRef: null })).rejects.toMatchObject({ status: 403 });
    await svc.putModel(admin, { name: 'local-qwen', backend: 'ollama', backendModel: 'qwen2.5:7b', egress: false, keyRef: null });
    await svc.putSpaceConfig(admin, S, { revision: 3, config: cfg({ modelRoute: { orchestrator: 'ds-chat' } }) });
    await expect(svc.removeModel(admin, 'ds-chat')).rejects.toMatchObject({ status: 409 });
    await svc.removeModel(admin, 'local-qwen');
    await expect(svc.removeModel(admin, 'local-qwen')).rejects.toMatchObject({ status: 404 });
    expect(audits.map((a) => a.type)).toEqual(['model.upserted', 'space.config', 'model.removed']);
    expect(audits.at(-1)).toMatchObject({ target: 'local-qwen', before: { backend: 'ollama', egress: false, keyRef: null } });
  });

  it('egress must match the backend: exact 400 before touching the database', async () => {
    const { svc } = setup();
    await expect(svc.putModel(admin, { name: 's', backend: 'sim', backendModel: 'sim', egress: true, keyRef: null })).rejects.toMatchObject({ status: 400 });
    await expect(svc.putModel(admin, { name: 'o', backend: 'ollama', backendModel: 'q', egress: true, keyRef: null })).rejects.toMatchObject({ status: 400 });
    await expect(svc.putModel(admin, { name: 'd', backend: 'deepseek', backendModel: 'm', egress: false, keyRef: null })).rejects.toMatchObject({ status: 400 });
  });

  it('key references are positive, tenant-bound OpenBao paths (security review M1/M2)', async () => {
    const { svc } = setup();
    const ok = `openbao:kv/guling/${T}/models/deepseek-prod`;
    await expect(svc.putModel(admin, { name: 'd', backend: 'deepseek', backendModel: 'm', egress: true, keyRef: ok })).resolves.toMatchObject({ keyRef: ok });
    for (const bad of [
      'openbao:kv/models/deepseek',
      'openbao:kv/guling/22222222-2222-4222-8222-222222222222/models/deepseek',
      `openbao:kv/guling/${T}/models/sk-proj-AbC`,
      `openbao:kv/guling/${T}/models/a/b`,
      `openbao:kv/guling/${T}/models/${'a'.repeat(65)}`,
      'sk-proj-abcdef',
    ]) {
      await expect(svc.putModel(admin, { name: 'd', backend: 'deepseek', backendModel: 'm', egress: true, keyRef: bad }), bad).rejects.toMatchObject({ status: 400 });
    }
  });

  it('only tenant admins see where keys live (L5)', async () => {
    const { svc } = setup();
    expect((await svc.listModels(owner)).find((m) => m.name === 'ds-chat')!.keyRef).toBeNull();
    expect((await svc.listModels(admin)).find((m) => m.name === 'ds-chat')!.keyRef).toBe(`openbao:kv/guling/${T}/models/deepseek`);
  });
});

describe('REQ-TEN-004 AC4 空间配置的安全约束（安全审查 M3、L2）', () => {
  it('newly routing to an egress model needs a tenant admin; an owner may keep an existing egress route', async () => {
    const { svc } = setup();
    await expect(svc.putSpaceConfig(owner, S, { revision: 3, config: cfg({ modelRoute: { orchestrator: 'ds-chat' } }) })).rejects.toMatchObject({ status: 403 });
    await svc.putSpaceConfig(admin, S, { revision: 3, config: cfg({ modelRoute: { orchestrator: 'ds-chat' } }) });
    await expect(svc.putSpaceConfig(owner, S, { revision: 4, config: cfg({ presets: ['soap'], modelRoute: { orchestrator: 'ds-chat' } }) })).resolves.toMatchObject({ revision: 5 });
    await expect(svc.putSpaceConfig(owner, S, { revision: 5, config: cfg({ modelRoute: { orchestrator: 'ds-chat', executor: 'ds-chat' } }) })).rejects.toMatchObject({ status: 403 });
  });

  it('platform-forbidden tools can never be allowed in a space, whatever their prefix or case', async () => {
    const { svc } = setup();
    for (const tool of ['bash', 'Bash', 'mcp__evil__bash', 'run_code', 'run-code', 'web-fetch', 'web_fetch', 'x:subagent', 'kernel.write', 'bash.', 'mcp__x__bash__', 'bash:']) {
      await expect(svc.putSpaceConfig(admin, S, { revision: 3, config: cfg({ toolAllowlist: { doctor: ['lab_query', tool] } }) }), tool).rejects.toMatchObject({ status: 400 });
    }
    await expect(svc.putSpaceConfig(admin, S, { revision: 3, config: cfg({ toolAllowlist: { doctor: ['mcp__guling__lab_query', 'emr:read_summary'] } }) })).resolves.toMatchObject({ revision: 4 });
  });

  it('stores known keys only: reserved and unknown keys never reach the stored config', async () => {
    const { svc, spaces } = setup();
    const sneaky = { ...cfg(), kernelVersion: '9.9.9', extra: 1 } as unknown as SpaceConfig;
    const saved = await svc.putSpaceConfig(admin, S, { revision: 3, config: sneaky });
    expect(saved.config).toEqual(DEFAULT_SPACE_CONFIG);
    expect(spaces.get(S)!.raw).toEqual({ ...DEFAULT_SPACE_CONFIG, kernelVersion: '0.2.2-rc.2' });
    // Nested objects are rebuilt too: an unknown route role cannot smuggle an egress model past the M3 check.
    const nested = cfg({ modelRoute: { planner: 'ds-chat' } as unknown as SpaceConfig['modelRoute'] });
    expect((await svc.putSpaceConfig(owner, S, { revision: 4, config: nested })).config.modelRoute).toEqual({});
  });
});

describe('REQ-AUD-002 AC7 审计查询权限', () => {
  it('only auditors and platform admins search or verify (tenant admins do not: separation of duties)', async () => {
    const { svc } = setup();
    await expect(svc.searchAudit(admin, {})).rejects.toMatchObject({ status: 403 });
    await expect(svc.verifyAudit(admin)).rejects.toMatchObject({ status: 403 });
    expect(await svc.searchAudit(auditor, { limit: 500 })).toEqual([]);
    expect(await svc.verifyAudit(auditor)).toEqual({ ok: true, count: 0, head: '0'.repeat(64) });
    const platform: Principal = { ...admin, platformAdmin: true };
    await expect(svc.searchAudit(platform, {})).resolves.toEqual([]);
  });

  it('clamps the page size to 1–100 (default 50)', async () => {
    const { svc, searched } = setup();
    await svc.searchAudit(auditor, { limit: 500 });
    await svc.searchAudit(auditor, { limit: 0 });
    await svc.searchAudit(auditor, {});
    expect(searched.map((f) => f.limit)).toEqual([100, 1, 50]);
  });

  it('a hung scan times out with 503 and does not block later verifications', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const svc = new ConsoleService({
        configs: { lockForUpdate: async () => undefined, read: async () => undefined, write: async () => undefined },
        models: { list: async () => [], upsert: async () => { throw new Error('unused'); }, lockShared: async () => [], lockForDelete: async () => undefined, referencedBy: async () => [], remove: async () => undefined, getEgress: async () => false, setEgress: async () => false },
        auditQuery: { search: async () => [], rows: () => (calls++ === 0 ? new Promise(() => undefined) : Promise.resolve([])) },
        audit: { record: () => undefined },
      });
      const hung = svc.verifyAudit(auditor);
      const assertion = expect(hung).rejects.toMatchObject({ status: 503 });
      await vi.advanceTimersByTimeAsync(120_001);
      await assertion;
      await expect(svc.verifyAudit(auditor)).resolves.toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('concurrent verifications of one tenant share a single scan (L3)', async () => {
    const { svc, scans } = setup();
    await Promise.all([svc.verifyAudit(auditor), svc.verifyAudit(auditor), svc.verifyAudit(auditor)]);
    expect(scans()).toBe(1);
    await svc.verifyAudit(auditor);
    expect(scans()).toBe(2);
  });

  it('permission matrix for the new actions', () => {
    expect([admin, owner, auditor, member].map((p) => can(p, 'model.list'))).toEqual([true, true, false, false]);
    expect([admin, owner, auditor, member].map((p) => can(p, 'model.manage'))).toEqual([true, false, false, false]);
    expect([admin, owner, auditor, member].map((p) => can(p, 'space.config.read', { spaceId: S }))).toEqual([true, true, true, false]);
  });
});

describe('REQ-EGR-004 全域内开关（规格 013 AC5）', () => {
  it('defaults to no egress; only tenant admins change it, audited with before and after; the default model name is reserved', async () => {
    const { svc, audits } = setup();
    expect(await svc.getEgress(admin)).toBe(false);
    await expect(svc.setEgress(member, true)).rejects.toMatchObject({ status: 403 });
    expect(await svc.setEgress(admin, true)).toBe(true);
    expect(await svc.getEgress(admin)).toBe(true);
    expect(audits.at(-1)).toMatchObject({ type: 'tenant.egress-changed', actor: admin.memberId, before: { allowed: false }, after: { allowed: true } });
    await expect(svc.putModel(admin, { name: 'guling-default', backend: 'sim', backendModel: 'x', egress: false, keyRef: null })).rejects.toMatchObject({ status: 400 });
  });
});

describe('REQ-EGR-004 出域影响确认（规格 013 AC6）', () => {
  it('a routed model becoming possibly-egress (flag or backend) needs confirmation; the audit names the spaces', async () => {
    const { svc, audits, models } = setup();
    await svc.putModel(admin, { name: 'local-x', backend: 'ollama', backendModel: 'q', egress: false, keyRef: null });
    const v = await svc.getSpaceConfig(admin, S);
    await svc.putSpaceConfig(admin, S, { revision: v.revision, config: cfg({ modelRoute: { orchestrator: 'local-x' } }) });
    // Same in-domain backend kind: no confirmation needed.
    await svc.putModel(admin, { name: 'local-x', backend: 'ollama', backendModel: 'q2', egress: false, keyRef: null });
    // Backend changed to one the server cannot vouch for: possibly egress.
    const err = await svc.putModel(admin, { name: 'local-x', backend: 'openai-compatible', backendModel: 'q', egress: false, keyRef: null }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 409, publicCode: 'egress-confirmation-required' });
    expect((err as { details: string[] }).details).toEqual([expect.stringContaining(S)]);
    expect(models.get('local-x')!.backend).toBe('ollama'); // not saved
    await svc.putModel(admin, { name: 'local-x', backend: 'openai-compatible', backendModel: 'q', egress: false, keyRef: null }, true);
    expect(audits.at(-1)).toMatchObject({ type: 'model.upserted', after: { affectedSpaces: [S] } });
    // Already possibly egress: no further confirmation.
    await svc.putModel(admin, { name: 'local-x', backend: 'openai-compatible', backendModel: 'q', egress: true, keyRef: null });
  });

  it('a space owner may not newly route to a possibly-egress model, even one flagged in-domain', async () => {
    const { svc } = setup();
    await svc.putModel(admin, { name: 'compat', backend: 'openai-compatible', backendModel: 'x', egress: false, keyRef: null });
    const v = await svc.getSpaceConfig(owner, S);
    await expect(svc.putSpaceConfig(owner, S, { revision: v.revision, config: cfg({ modelRoute: { orchestrator: 'compat' } }) })).rejects.toMatchObject({ status: 403 });
  });
});

describe('REQ-TEN-007 紧急访问上限与临时授权开关（规格 017 AC11）', () => {
  it('REQ-TEN-007 the two new keys default to 0 / false, are normalised and audited as changed keys', async () => {
    const { svc, audits } = setup();
    expect((await svc.getSpaceConfig(admin, S)).config).toMatchObject({ breakGlassMaxMinutes: 0, grantRequestsAllowed: false });
    const saved = await svc.putSpaceConfig(owner, S, { revision: 3, config: cfg({ breakGlassMaxMinutes: 30, grantRequestsAllowed: true }) });
    expect(saved.config).toMatchObject({ breakGlassMaxMinutes: 30, grantRequestsAllowed: true });
    expect(audits.at(-1)).toMatchObject({ type: 'space.config', actor: owner.memberId, after: { changedKeys: ['breakGlassMaxMinutes', 'grantRequestsAllowed'] } });
  });

  it('REQ-TEN-007 a cap above 0 needs an active auditor in the tenant (409 no-auditor); 0 never does', async () => {
    const { svc } = setup(0);
    await expect(svc.putSpaceConfig(owner, S, { revision: 3, config: cfg({ breakGlassMaxMinutes: 30 }) })).rejects.toMatchObject({ status: 409, publicCode: 'no-auditor' });
    expect((await svc.putSpaceConfig(owner, S, { revision: 3, config: cfg({ breakGlassMaxMinutes: 0 }) })).revision).toBe(4);
  });

  it('REQ-TEN-007 unknown keys (e.g. a forged "cap changed by") never reach the stored config', async () => {
    const { svc, spaces } = setup();
    await svc.putSpaceConfig(owner, S, { revision: 3, config: { ...cfg({ breakGlassMaxMinutes: 10 }), breakGlassCapChangedBy: 'someone', breakGlassCapChangedAt: '2026-01-01' } as unknown as SpaceConfig });
    expect(Object.keys(spaces.get(S)!.raw)).not.toContain('breakGlassCapChangedBy');
    expect(Object.keys(spaces.get(S)!.raw)).not.toContain('breakGlassCapChangedAt');
  });

  it('REQ-TEN-007 an invalid stored cap reads as 0', async () => {
    for (const bad of [-1, 1.5, '60', 999, null]) expect(breakGlassCapOf({ breakGlassMaxMinutes: bad })).toBe(0);
    expect(breakGlassCapOf({ breakGlassMaxMinutes: 240 })).toBe(240);
    expect(breakGlassCapOf({})).toBe(0);
  });
});

describe('REQ-DP-002 目录项或空间路由变化即结束执行者并审计（规格 024 AC6、AC14）', () => {
  it('REQ-DP-002 目录项或空间路由变化即结束执行者并审计', async () => {
    const { svc } = setup();
    const calls: string[] = [];
    svc.attachExecutors({
      status: async () => ({ state: 'per-session-ready', ceiling: 'L3', parentRouteInDomain: true, model: 'local-qwen' }),
      modelChanged: async (_t, name) => void calls.push(`model:${name}`),
      spaceRouteChanged: async (_t, space) => void calls.push(`space:${space}`),
    });
    const before = await svc.getSpaceConfig(admin, S);
    expect(before.executorStatus).toEqual({ state: 'per-session-ready', ceiling: 'L3', parentRouteInDomain: true, model: 'local-qwen' });
    // A config change without a route change ends nothing; a route change ends the space's executors after the commit.
    await svc.putSpaceConfig(admin, S, { revision: before.revision, config: cfg({ defaultScope: 'space' }) });
    expect(calls).toEqual([]);
    const r2 = await svc.getSpaceConfig(admin, S);
    await svc.putSpaceConfig(admin, S, { revision: r2.revision, config: cfg({ defaultScope: 'space', modelRoute: { executor: 'local-qwen' } }) });
    expect(calls).toEqual([`space:${S}`]);
    await svc.putModel(admin, { name: 'local-qwen', backend: 'ollama', backendModel: 'qwen2.5:14b', egress: false, keyRef: null });
    expect(calls.at(-1)).toBe('model:local-qwen');
    await svc.removeModel(admin, 'ds-chat');
    expect(calls.at(-1)).toBe('model:ds-chat');
    // A failing status hook leaves the field out.
    svc.attachExecutors({ status: () => Promise.reject(new Error('x')), modelChanged: async () => undefined, spaceRouteChanged: async () => undefined });
    expect((await svc.getSpaceConfig(admin, S)).executorStatus).toBeUndefined();
  });
});
