// Spec 043 AC8 / AC9 / AC12 (core, T009): the authoring service — the caller's own authoring sessions only, packing and
// scanning in a background task, bytes kept only after a `ready` verdict (rejections keep codes, placeholder findings and
// the hash only), the grant audit before the trial row (audit failure: nothing written), protective actions proceeding
// when their audit fails (retried), one in-flight pack per instance and the hourly limit, sensitive names never stored.
// Synthetic data only.
import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { fakeTenantHmac } from './fakes.ts';
import { AuthoringService, DomainError, trialRejectedNotice, type AuditEvent, type AuthoringPorts, type DraftStore, type DraftView, type IntakeReport, type Principal, type ReportPackage, type Triple } from '../src/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const M = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SPACE = '33333333-3333-4333-8333-333333333333';
const S = '44444444-4444-4444-8444-444444444444';
const P: Principal = { tenantId: T, memberId: M, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[SPACE, ['doctor']]]) };
const integrity = (c: string) => `sha512-${c.repeat(86)}==`;
const ROOT: Triple = { name: '@guling-e2e/authored-echo', version: '1.0.0', integrity: integrity('A') };
const DEP: Triple = { name: '@guling-fixture/mcp-util', version: '1.0.0', integrity: integrity('B') };
const pkg = (t: Triple): ReportPackage => ({ ...t, file: 'x.tgz', offset: 0, length: 1, hasInstallScript: false, installScripts: [], dependencies: {}, bundled: [], declaresBundle: false });
const report = (o: Partial<IntakeReport> = {}): IntakeReport => ({ format: 1, archiveSha256: 'a'.repeat(64), root: { name: ROOT.name, version: ROOT.version }, rejects: [], packages: [pkg(ROOT), pkg(DEP)], findings: [], redactedPaths: [], classification: { executable: true, reasons: [], hasSkills: true, skills: [{ name: 'authored-notes', description: '合成', path: 'skills/authored-notes/SKILL.md' } as never], contentKinds: [] }, hints: [], display: { readme: null, icon: null }, files: [], ...o });

class MemDrafts implements DraftStore {
  rows = new Map<string, DraftView & { chunks?: Buffer; memberId: string; instanceId: string }>();
  trialsRows: { id: string; draftId: string; rootName: string; sha256: string; instanceId: string }[] = [];
  packs = 0;
  async inMember<X>(_t: string, _m: string, fn: () => Promise<X>): Promise<X> {
    return fn();
  }
  async insert(d: Parameters<DraftStore['insert']>[0]) {
    this.packs++;
    this.rows.set(d.id, { id: d.id, memberId: d.memberId, instanceId: d.instanceId, purpose: d.purpose, sourcePath: d.sourcePath, rootName: null, rootVersion: null, sha256: null, bytes: null, state: 'packing', codes: [], details: [], findings: [], skills: null, hints: null, observedRows: null, versionId: null, createdAt: new Date() });
  }
  async scanning(_t: string, _m: string, id: string, sha256: string, bytes: number) {
    Object.assign(this.rows.get(id)!, { state: 'scanning', sha256, bytes });
  }
  async reject(_t: string, _m: string, id: string, codes: string[], details: string[], findings: unknown[]) {
    Object.assign(this.rows.get(id)!, { state: 'rejected', codes, details, findings });
  }
  async ready(_t: string, _m: string, id: string, c: { rootName: string; rootVersion: string; skills: unknown[] }, archive: Buffer, trial: { id: string; instanceId: string; sha256: string } | undefined, record: () => Promise<void>) {
    // the same transaction: the audit runs before commit, its failure rolls everything back
    await record();
    Object.assign(this.rows.get(id)!, { state: 'ready', rootName: c.rootName, rootVersion: c.rootVersion, skills: c.skills, chunks: Buffer.from(archive) });
    if (trial !== undefined) this.trialsRows.push({ id: trial.id, draftId: id, rootName: c.rootName, sha256: trial.sha256, instanceId: trial.instanceId });
  }
  async get(_t: string, m: string, id: string) {
    const r = this.rows.get(id);
    return r?.memberId === m ? r : undefined;
  }
  async listForInstance(_t: string, _m: string, i: string) {
    return [...this.rows.values()].filter((r) => r.instanceId === i);
  }
  async inFlight(_t: string, _m: string, i: string) {
    return [...this.rows.values()].filter((r) => r.instanceId === i && (r.state === 'packing' || r.state === 'scanning')).length;
  }
  async packsLastHour() {
    return this.packs;
  }
  async markSubmitted(_t: string, _m: string, id: string, versionId: string) {
    Object.assign(this.rows.get(id)!, { state: 'submitted', versionId });
  }
  async discard(_t: string, _m: string, id: string) {
    this.trialsRows = this.trialsRows.filter((x) => x.draftId !== id);
    Object.assign(this.rows.get(id)!, { state: 'discarded', chunks: undefined });
    return true;
  }
  async trialRows(_t: string, _m: string, i: string) {
    return this.trialsRows.filter((x) => x.instanceId === i).map((x) => ({ id: x.id, origin: 'draft' as const, draftId: x.draftId, versionId: null, rootName: x.rootName, sha256: x.sha256, createdAt: new Date() }));
  }
  async dependencyTriples(_t: string, _m: string, triples: Triple[]) {
    return triples.map((x) => ({ ...x, inView: true, accepted: true }));
  }
  async reservedNames() {
    return [];
  }
  versions = new Map<string, { rootName: string; sha256: string; admissible: boolean; buildRequired: boolean }>();
  reviewRows: { id: string; instanceId: string; spaceId: string; versionId: string; sha256: string }[] = [];
  async reviewVersion(_t: string, _m: string, v: string) {
    return this.versions.get(v);
  }
  async addReviewTrial(_t: string, _m: string, t: { id: string; instanceId: string; spaceId: string; versionId: string; rootName: string; sha256: string }, record: () => Promise<void>) {
    await record();
    this.reviewRows.push(t);
  }
  async removeTrialById(_t: string, _m: string, id: string) {
    const r = this.reviewRows.find((x) => x.id === id);
    this.reviewRows = this.reviewRows.filter((x) => x.id !== id);
    return r === undefined ? undefined : { ...r, origin: 'review' as const };
  }
}

function setup(o: { currentArchives?: AuthoringPorts['currentArchives']; pack?: AuthoringPorts['pack']; scan?: AuthoringPorts['scan']; auditFails?: () => boolean; packsPerHour?: number; owner?: string; preparing?: boolean; hmac?: typeof fakeTenantHmac } = {}) {
  const drafts = new MemDrafts();
  const audits: AuditEvent[] = [];
  const events: { type: string; payload: Record<string, unknown> }[] = [];
  const recomposed: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const submitted: unknown[] = [];
  const resets: string[] = [];
  const notices: { sid: string; text: string }[] = [];
  const ports: AuthoringPorts = {
    createSession: async () => ({ sessionId: S, instanceId: 'pa-1', purpose: 'research' }),
    session: async (_p, id) => (id === S ? { id: S, tenantId: T, memberId: o.owner ?? M, spaceId: SPACE, instanceId: 'pa-1', kind: 'authoring', status: 'active' } : undefined),
    recompose: async (_t, _m, _s, i) => void recomposed.push(i),
    pack: o.pack ?? (async () => ({ ok: true, bytes: Buffer.from('synthetic-archive'), served: [{ name: DEP.name, version: DEP.version }] })),
    scan: o.scan ?? (async () => report()),
    collisions: async () => [],
    baseBundles: async () => ['@deepseek-ai/dsh-base'],
    sensitive: (t) => /1[3-9]\d{9}/.test(t),
    registeredRules: new Set(),
    kernelPreps: [],
    consumeTrialRequest: (_t, _s, req, path) => req === 'r-1' && path === 'draft',
    principal: async () => P,
    appendEvent: async (_t, _s, type, payload) => void events.push({ type, payload }),
    indexPlugins: async () => ({ dirs: [{ path: 'draft', name: ROOT.name, version: '1.0.0' }, { path: 'p-13800138000', name: '@x/y', version: '1.0.0' }], partial: false }),
    authoringInstance: async () => 'pa-1',
    preparing: () => o.preparing === true,
    reset: async (_t, _m, _s, i) => void resets.push(i),
    notifyAgent: async (_t, sid, text) => void notices.push({ sid, text }),
    ...(o.currentArchives === undefined ? {} : { currentArchives: o.currentArchives }),
  };
  const svc = new AuthoringService({ hmac: o.hmac ?? fakeTenantHmac,
    ports,
    drafts,
    market: { submitAuthoredVersion: async (...a) => (submitted.push(a), { versionId: 'v-1', entryId: 'e-1', fallback: false }) },
    audit: {
      record: (e) => {
        if (o.auditFails?.() === true) throw new Error('audit down');
        audits.push(e);
      },
    },
    clock: { now: () => new Date() },
    config: { packsPerHour: o.packsPerHour ?? 20, scanConcurrency: 2, openSubmissionsMax: 20, limits: { files: 10_000, bytes: 64 * 1024 * 1024 } },
    log: (e) => void logs.push(e),
  });
  const settle = async () => {
    while (svc.tasks.size > 0) await Promise.all(svc.tasks);
  };
  return { svc, drafts, audits, events, recomposed, logs, submitted, settle, resets, notices };
}

describe('规格 043 AC8 / AC9 创作服务（core）', () => {
  it('REQ-PLG-005 试用：后台打包与扫描，就绪后写入字节与试用行并重组实例', async () => {
    const s = setup();
    const d = await s.svc.requestTrial(P, S, { path: 'draft' });
    expect(d.state).toBe('packing');
    await s.settle();
    const row = s.drafts.rows.get(d.id)!;
    expect(row.state).toBe('ready');
    expect(row.chunks?.toString()).toBe('synthetic-archive');
    expect(s.drafts.trialsRows).toHaveLength(1);
    expect(s.recomposed).toEqual(['pa-1']);
    expect(s.audits.map((a) => a.type)).toEqual(['authoring.draft-packed', 'authoring.draft-decided', 'authoring.trial-added']);
    expect(s.events.map((e) => e.payload.state)).toEqual(['packing', 'scanning', 'ready']);
    expect(s.svc.buffer.size()).toBe(0);
    // trial request id from the permission card must match the path
    await expect(s.svc.requestTrial(P, S, { path: 'other', requestId: 'r-1' })).rejects.toMatchObject({ publicCode: 'trial-request-invalid' });
  });

  it('规格 053：试用集的"已生效"按创作实例当前代的归档判定（自测 2026-11-29：一直显示"重启后可用"，加载状态从不显示）', async () => {
    let current: string[] | undefined;
    const s = setup({ currentArchives: async (_t, i) => (i === 'pa-1' ? current : undefined) });
    await s.svc.requestTrial(P, S, { path: 'draft' });
    await s.settle();
    const sha = s.drafts.trialsRows[0]!.sha256;
    // not running / not rebuilt yet: pending
    expect(await s.svc.trials(P, S)).toMatchObject({ trials: [{ sha256: sha, effective: false }], pendingRestart: true });
    current = ['f'.repeat(64)];
    expect(await s.svc.trials(P, S)).toMatchObject({ trials: [{ effective: false }], pendingRestart: true });
    // the instance's current generation holds the trial archive: effective, nothing pending
    current = ['f'.repeat(64), sha];
    expect(await s.svc.trials(P, S)).toMatchObject({ trials: [{ sha256: sha, effective: true }], pendingRestart: false });
  });

  it('NFR-SEC-010 被拒草稿只留原因码、占位发现与杂凑，不留字节', async () => {
    const s = setup({ scan: async () => report({ findings: [{ package: 0, location: 'content', path: 'index.js', rule: 'phone-cn', count: 1 }] }) });
    const d = await s.svc.requestTrial(P, S, { path: 'draft' });
    await s.settle();
    const row = s.drafts.rows.get(d.id)!;
    expect(row).toMatchObject({ state: 'rejected', codes: ['sensitive-root'] });
    expect(row.chunks).toBeUndefined();
    expect(row.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(s.drafts.trialsRows).toEqual([]);
    expect(s.recomposed).toEqual([]);
    // a root name that is itself sensitive is never stored
    const n = setup({ scan: async () => report({ root: { name: '@x/13800138000', version: '1.0.0' }, packages: [pkg({ ...ROOT, name: '@x/13800138000' }), pkg(DEP)] }) });
    const d2 = await n.svc.requestTrial(P, S, { path: 'draft' });
    await n.settle();
    expect(JSON.stringify(n.drafts.rows.get(d2.id))).not.toContain('13800138000');
    expect(n.drafts.rows.get(d2.id)!.state).toBe('rejected');
    // a sensitive path is stored as a placeholder
    const p = setup();
    const d3 = await p.svc.requestTrial(P, S, { path: 'd-13800138000' });
    await p.settle();
    expect(p.drafts.rows.get(d3.id)!.sourcePath).toBe('<redacted>');
  });

  it('NFR-CMP-001 草稿打包审计的路径摘要改为租户 HMAC', async () => {
    const s = setup();
    await s.svc.requestTrial(P, S, { path: 'draft' });
    await s.settle();
    const packed = s.audits.find((a) => a.type === 'authoring.draft-packed')!.after as Record<string, unknown>;
    expect(packed).toMatchObject({ pathMac: createHmac('sha256', `test-key:${T}`).update('audit-path:draft').digest('hex'), macVersion: 1 });
    expect(packed).not.toHaveProperty('pathSha256');
    expect(JSON.stringify(s.audits)).not.toContain(createHash('sha256').update('draft').digest('hex'));
    // Unavailable HMAC: refused before any audit, draft row or pack (no keyless fallback).
    const d = setup({ hmac: { hmac: async () => Promise.reject(new Error('transit unavailable')) } as never });
    await expect(d.svc.requestTrial(P, S, { path: 'draft' })).rejects.toMatchObject({ publicCode: 'crypto-unavailable' });
    expect(d.audits).toEqual([]);
    expect(d.drafts.rows.size).toBe(0);
    expect(d.svc.buffer.size()).toBe(0);
  });

  it('REQ-PLG-005 打包失败与扫描不可用即拒绝，不留字节', async () => {
    const s = setup({ pack: async () => ({ ok: false, code: 'pack-outside-workspace', items: [] }) });
    const d = await s.svc.requestTrial(P, S, { path: 'draft' });
    await s.settle();
    expect(s.drafts.rows.get(d.id)).toMatchObject({ state: 'rejected', codes: ['pack-outside-workspace'] });
    const u = setup({ scan: async () => Promise.reject(Object.assign(new Error('x'), { code: 'intake-unavailable' })) });
    const d2 = await u.svc.requestTrial(P, S, { path: 'draft' });
    await u.settle();
    expect(u.drafts.rows.get(d2.id)).toMatchObject({ state: 'rejected', codes: ['intake-unavailable'] });
    expect(u.drafts.rows.get(d2.id)!.chunks).toBeUndefined();
    // Prototype period: the requesting session's agent learns why (fixed text, codes only).
    expect(s.notices).toEqual([{ sid: S, text: expect.stringContaining('pack-outside-workspace') }]);
    expect(u.notices[0]!.text).toContain('[古灵试用]');
  });

  it('原型期：试用被拒的原因告诉创作会话的 agent（图标不合规给出可用元素）', () => {
    const t = trialRejectedNotice(['icon-unsafe', 'icon-unsafe']);
    expect(t).toContain('icon-unsafe：图标不合规');
    expect(t).toContain('不能用 text');
    expect(t.match(/icon-unsafe/g)).toHaveLength(1);
    expect(trialRejectedNotice(['icon-sensitive'])).toContain('icon-sensitive：图标中的文字或属性值');
    // 2026-11-29: a draft directory lost with the workspace, or an instance that is not running, is said as such.
    expect(trialRejectedNotice(['pack-dir-missing'])).toContain('草稿目录不存在（可能在实例重建时被移走）');
    expect(trialRejectedNotice(['pack-instance-unavailable'])).toContain('创作实例没有在运行');
    expect(trialRejectedNotice(['x-unknown'])).toContain('x-unknown：见草稿面板中的说明');
    expect(trialRejectedNotice(['constructor'])).toContain('constructor：见草稿面板中的说明');
  });

  it('REQ-PLG-005 只有本人的创作会话可用；路径须在工作区内', async () => {
    const s = setup({ owner: OTHER });
    await expect(s.svc.requestTrial(P, S, { path: 'draft' })).rejects.toMatchObject({ publicCode: 'session-not-found' });
    const ok = setup();
    await expect(ok.svc.requestTrial(P, 'no-such', { path: 'draft' })).rejects.toBeInstanceOf(DomainError);
    await expect(ok.svc.requestTrial(P, S, { path: '../escape' })).rejects.toMatchObject({ publicCode: 'path-invalid' });
    await expect(ok.svc.requestTrial(P, S, { path: '/etc' })).rejects.toMatchObject({ publicCode: 'path-invalid' });
  });

  it('REQ-PLG-005 每实例只有一个打包任务，每小时次数受限', async () => {
    let release!: () => void;
    const s = setup({ pack: () => new Promise((r) => (release = () => r({ ok: false, code: 'pack-failed', items: [] }))) });
    await s.svc.requestTrial(P, S, { path: 'draft' });
    await expect(s.svc.requestTrial(P, S, { path: 'draft' })).rejects.toMatchObject({ publicCode: 'authoring-busy' });
    release();
    await s.settle();
    const lim = setup({ packsPerHour: 1 });
    await lim.svc.requestTrial(P, S, { path: 'draft' });
    await lim.settle();
    await expect(lim.svc.requestTrial(P, S, { path: 'draft' })).rejects.toMatchObject({ publicCode: 'rate-limited' });
  });

  it('REQ-AUD-001 授予类审计失败则不生效；保护类动作照常执行并重试审计', async () => {
    let fail = true;
    const s = setup({ auditFails: () => fail });
    await expect(s.svc.requestTrial(P, S, { path: 'draft' })).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(s.svc.buffer.size()).toBe(0);
    fail = false;
    const d = await s.svc.requestTrial(P, S, { path: 'draft' });
    await s.settle();
    expect(s.drafts.trialsRows).toHaveLength(1);
    fail = true;
    await s.svc.discard(P, d.id);
    expect(s.drafts.trialsRows).toEqual([]);
    expect(s.drafts.rows.get(d.id)!.state).toBe('discarded');
    expect(s.svc.pendingAuditCount()).toBe(1);
    expect(s.logs.some((l) => l.event === 'audit.write-failed' && l.retry === true)).toBe(true);
    fail = false;
    expect(await s.svc.retryAudits()).toBe(1);
    expect(s.audits.at(-1)!.type).toBe('authoring.trial-removed');
  });

  it('REQ-PLG-005 提交：就绪后建市场版本，条目文本含敏感信息即拒', async () => {
    const s = setup();
    await expect(s.svc.submit(P, { sessionId: S, path: 'draft', entry: { title: '合成 13800138000', description: 'x' }, reviewer: OTHER })).rejects.toMatchObject({ publicCode: 'text-sensitive' });
    const d = await s.svc.submit(P, { sessionId: S, path: 'draft', entry: { title: '合成插件', description: '合成描述' }, reviewer: OTHER });
    await s.settle();
    expect(s.drafts.rows.get(d.id)).toMatchObject({ state: 'submitted', versionId: 'v-1' });
    expect(s.submitted).toHaveLength(1);
    expect(s.drafts.trialsRows).toEqual([]);
  });

  it('REQ-PLG-005 插件目录清单经敏感检测；重置须确认、忙时冲突、每小时受限', async () => {
    const s = setup();
    const dirs = await s.svc.pluginDirs(P, S);
    expect(dirs.dirs.map((d) => d.path)).toEqual(['draft', '<redacted-path-2>']);
    await expect(s.svc.reset(P, S, false)).rejects.toMatchObject({ publicCode: 'invalid' });
    await s.svc.reset(P, S, true);
    expect(s.resets).toEqual(['pa-1']);
    expect(s.audits.at(-1)!.type).toBe('authoring.reset');
    for (let i = 0; i < 5; i++) await s.svc.reset(P, S, true);
    await expect(s.svc.reset(P, S, true)).rejects.toMatchObject({ publicCode: 'rate-limited' });
    await expect(setup({ preparing: true }).svc.reset(P, S, true)).rejects.toMatchObject({ publicCode: 'state-conflict' });
  });

  it('REQ-PLG-004 审核试用只对被分配的审核人，需要构建的版本被拒', async () => {
    const s = setup();
    s.drafts.versions.set('v-ok', { rootName: ROOT.name, sha256: 'c'.repeat(64), admissible: true, buildRequired: false });
    s.drafts.versions.set('v-no', { rootName: ROOT.name, sha256: 'c'.repeat(64), admissible: false, buildRequired: false });
    s.drafts.versions.set('v-build', { rootName: ROOT.name, sha256: 'c'.repeat(64), admissible: true, buildRequired: true });
    await expect(s.svc.reviewTrial(P, SPACE, 'v-no')).rejects.toMatchObject({ publicCode: 'review-trial-forbidden' });
    await expect(s.svc.reviewTrial(P, SPACE, 'absent')).rejects.toMatchObject({ publicCode: 'review-trial-forbidden' });
    await expect(s.svc.reviewTrial(P, SPACE, 'v-build')).rejects.toMatchObject({ publicCode: 'review-trial-build-required' });
    const t = await s.svc.reviewTrial(P, SPACE, 'v-ok');
    expect(s.drafts.reviewRows).toHaveLength(1);
    expect(s.recomposed).toEqual(['pa-1']);
    await s.svc.removeReviewTrial(P, t.id);
    expect(s.drafts.reviewRows).toEqual([]);
    await expect(s.svc.removeReviewTrial(P, t.id)).rejects.toMatchObject({ publicCode: 'trial-not-found' });
  });
});

describe('规格 053 自动试用（Agent 的 install_bundle 直接开始试用）', () => {
  it('starts the trial by itself: events carry the path, `auto` and, when ready, the root name', async () => {
    const s = setup();
    await s.svc.autoTrial(T, M, S, 'r-1', 'draft');
    await s.settle();
    expect(s.drafts.trialsRows).toHaveLength(1);
    expect(s.recomposed).toEqual(['pa-1']);
    expect(s.events.map((e) => e.payload)).toEqual([
      expect.objectContaining({ state: 'packing', path: 'draft', auto: true }),
      expect.objectContaining({ state: 'scanning', path: 'draft', auto: true }),
      expect.objectContaining({ state: 'ready', path: 'draft', auto: true, rootName: ROOT.name }),
    ]);
    // A clicked trial carries the path but not `auto`.
    const c = setup();
    await c.svc.requestTrial(P, S, { path: 'draft' });
    await c.settle();
    expect(c.events[0]!.payload).toMatchObject({ path: 'draft' });
    expect(c.events[0]!.payload.auto).toBeUndefined();
  });

  it('nothing without a valid trial request, nor for another member\'s session; a refusal goes to the agent', async () => {
    const s = setup();
    await s.svc.autoTrial(T, M, S, 'r-other', 'draft');
    await s.svc.autoTrial(T, M, S, 'r-1', '../escape');
    await s.settle();
    expect(s.events).toEqual([]);
    const o = setup({ owner: OTHER });
    await o.svc.autoTrial(T, M, S, 'r-1', 'draft');
    await o.settle();
    expect(o.events).toEqual([]);
    expect(o.notices).toHaveLength(1);
    const limited = setup({ packsPerHour: 0 });
    await limited.svc.autoTrial(T, M, S, 'r-1', 'draft');
    expect(limited.notices[0]!.text).toContain('打包过于频繁');
  });
});
