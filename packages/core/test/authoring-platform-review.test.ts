// Spec 049 (core): platform review trials — the decision order of AuthoringService.reviewTrial(…, 'platform') with stand-in
// ports (AC2 steps 1–8), the reconciliation of mounted platform review items (stop on consent / role, restart otherwise),
// MarketService.platformReviewTrialTarget (`platform.market.review`, principal as actor), platform review items in the
// authoring plugin set (review item rules, `platform_market_trial_ref` errors make them inadmissible) and the review taint.
// Synthetic data only.
import { describe, expect, it } from 'vitest';
import { fakeTenantHmac } from './fakes.ts';
import {
  AuthoringPluginSet,
  AuthoringService,
  DomainError,
  MarketService,
  needsRebuild,
  nextPlugins,
  reviewTaintedOf,
  withPlatformReviewRefs,
  type AuditEvent,
  type AuthoringPorts,
  type AuthoringTrial,
  type DraftStore,
  type PlatformMarketRepository,
  type PlatformReviewTrialTarget,
  type PluginArchiveRef,
  type Principal,
} from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const M = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SPACE = '33333333-3333-4333-8333-333333333333';
const V = '55555555-5555-4555-8555-555555555555';
const SHA = 'c'.repeat(64);
const PLATFORM: Principal = { tenantId: T, memberId: M, platformAdmin: true, tenantRoles: [], spaceRoles: new Map([[SPACE, ['member']]]) };
const PLAIN: Principal = { ...PLATFORM, platformAdmin: false };
const KERNEL = '0.2.2-rc.1';
const target = (o: Partial<PlatformReviewTrialTarget> = {}): PlatformReviewTrialTarget => ({ admissible: true, allowed: true, rootName: '@guling-e2e/platform-review-echo', sha256: SHA, kernelVersions: [KERNEL], authoringKernels: [KERNEL], buildRequired: false, conflicts: [], ...o });

function setup(o: { target?: PlatformReviewTrialTarget | (() => Promise<PlatformReviewTrialTarget>); enter?: boolean; kernel?: string; auditFails?: boolean; createFails?: DomainError; mounted?: Awaited<ReturnType<NonNullable<AuthoringPorts['reviewMounted']>>>; restartFails?: string; restartNoop?: string; stepsFail?: boolean } = {}) {
  const calls: string[] = [];
  const rows: { platformVersionId?: string; versionId?: string; instanceId: string }[] = [];
  const audits: AuditEvent[] = [];
  const events: { sessionId: string; type: string; payload: Record<string, unknown> }[] = [];
  const logs: Record<string, unknown>[] = [];
  const drafts = {
    addReviewTrial: async (_t: string, _m: string, t: { platformVersionId?: string; versionId?: string; instanceId: string }, record: () => Promise<void>) => {
      calls.push('addReviewTrial');
      await record();
      rows.push(t);
    },
    reviewVersion: async () => undefined,
    systemDrafts: async () => {
      calls.push('systemDrafts');
      if (o.stepsFail === true) throw new Error('drafts down');
      return [];
    },
    systemTrials: async () => {
      calls.push('systemTrials');
      if (o.stepsFail === true) throw new Error('trials down');
      return [];
    },
    systemCleanup: async () => {
      if (o.stepsFail === true) throw new Error('cleanup down');
      return false;
    },
  } as unknown as DraftStore;
  const ports: AuthoringPorts = {
    kernelPreps: [],
    createSession: async () => {
      calls.push('createSession');
      if (o.createFails !== undefined) throw o.createFails;
      return { sessionId: 's-1', instanceId: 'pa-new', purpose: 'research' };
    },
    session: async () => undefined,
    recompose: async (_t, _m, _s, i) => void calls.push(`recompose:${i}`),
    pack: async () => ({ ok: false, code: 'pack-failed', items: [] }),
    scan: async () => {
      throw new Error('unused');
    },
    collisions: async () => [],
    baseBundles: async () => [],
    sensitive: () => false,
    registeredRules: new Set(),
    consumeTrialRequest: () => false,
    appendEvent: async (_t, sessionId, type, payload) => void events.push({ sessionId, type, payload }),
    indexPlugins: async () => ({ dirs: [], partial: false }),
    authoringInstance: async () => undefined,
    preparing: () => false,
    reset: async () => undefined,
    platformReviewTarget: async () => {
      calls.push('target');
      return typeof o.target === 'function' ? o.target() : (o.target ?? target());
    },
    canEnterSpace: async () => {
      calls.push('enter');
      if (o.enter === false) throw new DomainError('forbidden', '不能进入该空间', { publicCode: 'authoring-forbidden' });
    },
    spaceKernelVersion: async () => (calls.push('kernel'), o.kernel ?? KERNEL),
    sessionsOn: async (_t, i) => [`sess-${i}`],
    interruptSession: async (_t, sid) => void calls.push(`interrupt:${sid}`),
    stopInstance: async (_t, i) => void calls.push(`stop:${i}`),
    restartNow: async (_t, i) => {
      if (o.restartFails === i) throw new Error('host down');
      if (o.restartNoop === i) return false;
      calls.push(`restart:${i}`);
      return true;
    },
    reviewMounted: async () => (calls.push('reviewMounted'), o.mounted ?? []),
    ...(o.stepsFail === true ? { orphanedInstances: async () => {
      throw new Error('orphans down');
    }, localToolsOff: async () => {
      throw new Error('local tools down');
    } } : {}),
  };
  const svc = new AuthoringService({ hmac: fakeTenantHmac,
    ports, drafts, market: { submitAuthoredVersion: async () => ({ versionId: 'x', entryId: 'x', fallback: false }) },
    audit: { record: (e) => {
      if (o.auditFails === true) throw new Error('audit down');
      audits.push(e);
    } },
    clock: { now: () => new Date() },
    config: { packsPerHour: 20, scanConcurrency: 2, openSubmissionsMax: 20, limits: { files: 1, bytes: 1 } },
    log: (e) => void logs.push(e),
  });
  return { svc, calls, rows, audits, events, logs };
}

describe('规格 049 AC2 平台审核试用的判定顺序（core）', () => {
  it('REQ-PLG-004 平台版本的被分配审核人能把待审平台版本装进本人创作实例试用', async () => {
    const s = setup();
    const t = await s.svc.reviewTrial(PLATFORM, SPACE, V, 'platform');
    expect(t).toMatchObject({ origin: 'review', reviewSource: 'platform', versionId: V, sha256: SHA });
    expect(s.calls).toEqual(['target', 'enter', 'kernel', 'createSession', 'addReviewTrial', 'recompose:pa-new']);
    expect(s.rows).toEqual([expect.objectContaining({ platformVersionId: V, instanceId: 'pa-new' })]);
    expect(s.rows[0]!.versionId).toBeUndefined();
    expect(s.audits).toEqual([expect.objectContaining({ type: 'authoring.trial-added', actor: M, after: expect.objectContaining({ origin: 'review', source: 'platform', versionId: V, sha256: SHA }) })]);
  });

  it('REQ-PLG-004 不可试用、不在同意名单、需要构建、内核或创作参考行缺失、冲突各有错误码且不创建实例', async () => {
    const cases: [Parameters<typeof setup>[0], string][] = [
      [{ target: target({ admissible: false }) }, 'review-trial-forbidden'],
      [{ target: async () => { throw new DomainError('forbidden', 'x', { publicCode: 'market-forbidden' }); } }, 'review-trial-forbidden'],
      [{ target: target({ allowed: false }) }, 'review-trial-not-allowed'],
      [{ target: target({ buildRequired: true }) }, 'review-trial-build-required'],
      [{ target: target({ kernelVersions: ['0.2.2-rc.2'] }) }, 'review-trial-unavailable'],
      [{ target: target({ authoringKernels: [] }) }, 'review-trial-unavailable'],
      [{ kernel: '0.2.2-rc.2' }, 'review-trial-unavailable'],
      [{ target: target({ conflicts: ['@guling-fixture/mcp-util@1.0.0'] }) }, 'review-trial-conflict'],
      [{ enter: false }, 'authoring-forbidden'],
    ];
    for (const [o, code] of cases) {
      const s = setup(o);
      await expect(s.svc.reviewTrial(PLATFORM, SPACE, V, 'platform'), code).rejects.toMatchObject({ publicCode: code });
      expect(s.calls, code).not.toContain('createSession');
      expect(s.rows, code).toEqual([]);
    }
    const conflict = setup({ target: target({ conflicts: ['@guling-fixture/mcp-util@1.0.0'] }) });
    await expect(conflict.svc.reviewTrial(PLATFORM, SPACE, V, 'platform')).rejects.toMatchObject({ details: ['@guling-fixture/mcp-util@1.0.0'] });
  });

  it('REQ-TEN-002 空间访问先于内核版本读取；名额与本地工具按成员本人', async () => {
    const s = setup({ enter: false });
    await expect(s.svc.reviewTrial(PLATFORM, SPACE, V, 'platform')).rejects.toMatchObject({ publicCode: 'authoring-forbidden' });
    expect(s.calls).toEqual(['target', 'enter']);
    for (const e of [new DomainError('rate-limited', '名额已满', { publicCode: 'authoring-quota' }), new DomainError('conflict', '本地工具关闭', { publicCode: 'authoring-needs-local-tools' })]) {
      const q = setup({ createFails: e });
      await expect(q.svc.reviewTrial(PLATFORM, SPACE, V, 'platform')).rejects.toMatchObject({ publicCode: e.publicCode });
      expect(q.rows).toEqual([]);
    }
  });

  it('REQ-AUD-001 平台审核试用的审计写入失败即不生效', async () => {
    const s = setup({ auditFails: true });
    await expect(s.svc.reviewTrial(PLATFORM, SPACE, V, 'platform')).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(s.rows).toEqual([]);
    expect(s.calls).not.toContain('recompose:pa-new');
  });

  it('REQ-PLG-004 租户审核试用的行为不变（不带 source）', async () => {
    const s = setup();
    await expect(s.svc.reviewTrial(PLATFORM, SPACE, V)).rejects.toMatchObject({ publicCode: 'review-trial-forbidden' });
    expect(s.calls).not.toContain('target');
  });
});

const repo = (calls: unknown[][]) => ({ reviewTrialVersion: async (...a: unknown[]) => (calls.push(a), target()) }) as unknown as PlatformMarketRepository;
const svc = (platform: PlatformMarketRepository) => new MarketService({ hmac: fakeTenantHmac, tenant: {} as never, platform, audit: { record: () => undefined }, formats: [] } as never);
describe('规格 049 AC2 MarketService.platformReviewTrialTarget', () => {

  it('REQ-PLG-004 只有 platform.market.review 的主体，以主体为执行者查询数据库', async () => {
    const calls: unknown[][] = [];
    await expect(svc(repo(calls)).platformReviewTrialTarget(PLAIN, V)).rejects.toMatchObject({ publicCode: 'review-trial-forbidden' });
    expect(calls).toEqual([]);
    expect(await svc(repo(calls)).platformReviewTrialTarget(PLATFORM, V)).toMatchObject({ admissible: true });
    expect(calls).toEqual([[T, M, V]]);
    // a malformed id never reaches the database, with the same code
    await expect(svc(repo(calls)).platformReviewTrialTarget(PLATFORM, 'nope')).rejects.toMatchObject({ publicCode: 'review-trial-forbidden' });
    expect(calls).toHaveLength(1);
  });
});

describe('规格 049 AC5 对账：挂载的平台审核项失效即停或立即重启', () => {
  it('REQ-PLG-004 移出名单与失去平台身份即停止（保留数据），其他原因立即重启；单个失败不影响其余', async () => {
    const s = setup({ mounted: [
      { tenantId: T, memberId: M, instanceId: 'pa-1', platformVersionId: V, reason: 'consent' },
      { tenantId: T, memberId: M, instanceId: 'pa-2', platformVersionId: V, reason: 'role' },
      { tenantId: T, memberId: M, instanceId: 'pa-3', platformVersionId: V, reason: 'review' },
      { tenantId: T, memberId: M, instanceId: 'pa-4', platformVersionId: V, reason: 'review' },
      { tenantId: T, memberId: M, instanceId: 'pa-5', platformVersionId: V, reason: 'review' },
      { tenantId: T, memberId: M, instanceId: 'pa-5', platformVersionId: V, reason: 'consent' },
    ], restartFails: 'pa-4' });
    const n = await s.svc.sweepPlatformReviewMounted();
    // pa-4: the restart failed, so it is stopped instead (security review L1)
    expect(n).toBe(5);
    expect(s.calls).toContain('stop:pa-4');
    expect(s.calls).toContain('stop:pa-1');
    expect(s.calls).toContain('stop:pa-2');
    expect(s.calls).toContain('restart:pa-3');
    // one action per instance: stopping wins
    expect(s.calls).toContain('stop:pa-5');
    expect(s.calls).not.toContain('restart:pa-5');
    expect(s.events.filter((e) => e.type === 'authoring.closed').map((e) => [e.sessionId, e.payload.reason])).toEqual(expect.arrayContaining([
      ['sess-pa-1', 'platform-review-consent-removed'], ['sess-pa-2', 'platform-role-removed'],
    ]));
    const closed = s.audits.filter((a) => a.type === 'authoring.closed').map((a) => (a.after as { reason: string; homeDeleted?: boolean }));
    expect(closed).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'platform-review-consent-removed', homeDeleted: false }), expect.objectContaining({ reason: 'platform-role-removed' }), expect.objectContaining({ reason: 'review-item-invalid' })]));
    expect(s.logs).toEqual(expect.arrayContaining([expect.objectContaining({ event: 'authoring.restart-failed', instanceId: 'pa-4' })]));
  });

  it('REQ-PLG-004 立即重启失败时停止受影响的创作实例', async () => {
    const s = setup({ restartFails: 'pa-1', restartNoop: 'pa-2', mounted: [
      { tenantId: T, memberId: M, instanceId: 'pa-1', platformVersionId: V, reason: 'review' },
      { tenantId: T, memberId: M, instanceId: 'pa-2', platformVersionId: V, reason: 'review' },
    ] });
    expect(await s.svc.sweepPlatformReviewMounted()).toBe(2);
    expect(s.calls).toEqual(expect.arrayContaining(['stop:pa-1', 'stop:pa-2']));
    // only what happened is audited: a stop (data kept), never a restart
    const closed = s.audits.filter((a) => a.type === 'authoring.closed').map((a) => a.after as { instanceId: string; reason: string; restarted?: boolean; homeDeleted?: boolean });
    expect(closed.map((c) => c.instanceId).toSorted()).toEqual(['pa-1', 'pa-2']);
    for (const c of closed) expect(c).toMatchObject({ reason: 'review-item-invalid', homeDeleted: false });
    expect(closed.some((c) => c.restarted === true)).toBe(false);
    expect(s.events.filter((e) => e.type === 'authoring.closed').map((e) => e.payload.reason)).toEqual(['review-item-invalid', 'review-item-invalid']);
  });

  it('REQ-PLG-004 对账中其他步骤失败时仍立即停止失效的平台审核实例', async () => {
    const s = setup({ stepsFail: true, mounted: [{ tenantId: T, memberId: M, instanceId: 'pa-1', platformVersionId: V, reason: 'consent' }] });
    await expect(s.svc.reconcile({ force: true })).resolves.toBeGreaterThanOrEqual(1);
    expect(s.calls).toContain('stop:pa-1');
    // the platform review sweep runs first; the failing steps are each alerted and the later ones still run
    expect(s.calls.indexOf('reviewMounted')).toBeLessThan(s.calls.indexOf('systemDrafts'));
    expect(s.calls).toContain('systemTrials');
    const failed = s.logs.filter((l) => l.event === 'authoring.reconcile-step-failed').map((l) => l.step);
    expect(failed).toEqual(expect.arrayContaining(['drafts', 'trials', 'orphan-chunks', 'orphaned-instances']));
  });

  it('REQ-AUD-001 审计失败时停止照常执行（审计重试）', async () => {
    const s = setup({ auditFails: true, mounted: [{ tenantId: T, memberId: M, instanceId: 'pa-1', platformVersionId: V, reason: 'consent' }] });
    expect(await s.svc.sweepPlatformReviewMounted()).toBe(1);
    expect(s.calls).toContain('stop:pa-1');
    expect(s.svc.pendingAuditCount()).toBe(1);
  });

  it('REQ-PLG-004 读取失败时不动作并告警；同意名单移出触发强制对账', async () => {
    const s = setup();
    (s.svc as unknown as { ports: AuthoringPorts }).ports.reviewMounted = async () => {
      throw new Error('db down');
    };
    expect(await s.svc.sweepPlatformReviewMounted()).toBe(0);
    expect(s.logs).toEqual(expect.arrayContaining([expect.objectContaining({ event: 'authoring.review-mounted-failed' })]));
    let forced = 0;
    const r = setup();
    r.svc.reconcile = async (o) => (o?.force === true ? forced++ : 0, 0);
    r.svc.onPlatformReviewConsentRevoked();
    expect(forced).toBe(1);
  });
});

const ref = (o: Partial<PluginArchiveRef> = {}): PluginArchiveRef => ({ sha256: SHA, label: 'p', root: { name: '@guling-e2e/platform-review-echo', version: '1.0.0' }, executableStatic: true, hasSkills: true, skills: [], packages: [{ name: '@guling-e2e/platform-review-echo', version: '1.0.0', integrity: `sha512-${'A'.repeat(86)}==`, hasInstallScript: false }], referenceRows: { [KERNEL]: { authoring: [] } }, kernelVersions: [KERNEL], ...o });
const trialRow = (o: Partial<AuthoringTrial> = {}): AuthoringTrial => ({ trialId: 't-1', origin: 'review', rootName: '@guling-e2e/platform-review-echo', sha256: SHA, admissible: false, platformVersionId: V, ...o });
const set = (rows: AuthoringTrial[], refFn: (t: string, i: string, id: string) => Promise<Omit<PluginArchiveRef, 'trial'> | undefined>, installed: PluginArchiveRef[] = []) => {
  const removed: string[] = [];
  const source = withPlatformReviewRefs({ trials: async () => rows, remove: async (_t, _m, id) => void removed.push(id) }, refFn);
  const s = new AuthoringPluginSet({ installs: { resolve: async () => installed, rowDisables: async () => [] }, trials: source });
  return { s, removed };
};
describe('规格 049 AC4 平台审核项在创作实例的插件集中（core）', () => {

  it('REQ-PLG-005 平台审核项按审核项处理：污染该代且不享受草稿豁免', async () => {
    const installed = ref({ sha256: 'd'.repeat(64), label: 'installed' });
    const { s } = set([trialRow()], async () => ref(), [installed]);
    const r = await s.resolve(T, M, SPACE, 'research', 'pa-1', KERNEL);
    expect(r.set.map((x) => x.trial)).toEqual([{ origin: 'review', trialId: 't-1', reviewSource: 'platform' }]);
    // the same root name: the platform review item overrides the installed version
    expect(r.overridden).toEqual([{ sha256: installed.sha256, name: installed.root.name, byTrial: 't-1' }]);
    const prepared = nextPlugins(r.set, true, undefined, false);
    expect(prepared[0]).toMatchObject({ origin: 'review', trialId: 't-1' });
    expect(reviewTaintedOf(undefined, prepared, false)).toBe(true);
    // leaving is never exempt (review item, and its hash counts as a market hash)
    const ctx = { instanceClass: 'authoring' as const, memberId: M, marketShas: new Set([SHA]), securityShas: new Set<string>() };
    expect(needsRebuild({ plugins: prepared, kernelVersion: KERNEL, memberDisabledRows: [], reviewTainted: true }, { plugins: [], kernelVersion: KERNEL }, [], ctx)).toBe('executable-left');
  });

  it('REQ-PLG-005 缺少创作参考行、需要构建或数据类别的平台审核项在组合时被移除', async () => {
    for (const bad of [ref({ referenceRows: { [KERNEL]: { personal: [] } } }), ref({ packages: [{ name: 'x', version: '1.0.0', integrity: 'sha512-x', hasInstallScript: true }] }), ref({ kind: 'data' })]) {
      const { s, removed } = set([trialRow()], async () => bad);
      const r = await s.resolve(T, M, SPACE, 'research', 'pa-1', KERNEL);
      expect(r.set).toEqual([]);
      expect(removed).toEqual(['t-1']);
    }
  });

  it('REQ-PLG-005 platform_market_trial_ref 报错（含 42501）或无行即不可试用，该项移除、其余照常', async () => {
    const draftRef = ref({ sha256: 'e'.repeat(64), referenceRows: {}, root: { name: '@guling-e2e/authored', version: '1.0.0' } });
    const draft: AuthoringTrial = { trialId: 't-d', origin: 'draft', rootName: '@guling-e2e/authored', sha256: 'e'.repeat(64), admissible: true, draftOwner: M, ref: draftRef };
    for (const fn of [async () => {
      throw Object.assign(new Error('permission denied'), { code: '42501' });
    }, async () => undefined, async () => ref({ sha256: 'f'.repeat(64) })]) {
      const { s, removed } = set([trialRow(), draft], fn);
      const r = await s.resolve(T, M, SPACE, 'research', 'pa-1', KERNEL);
      expect(removed).toEqual(['t-1']);
      expect(r.removed).toEqual([{ trialId: 't-1', origin: 'review', sha256: SHA }]);
      expect(r.set.map((x) => x.trial?.trialId)).toEqual(['t-d']);
    }
  });
});
