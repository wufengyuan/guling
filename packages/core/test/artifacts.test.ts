// Spec 056 package D (module 9): the artifact state machine, the author never reviewing their own artifact, the visibility
// matrix by scope, content taken from the session events (never from the client), identifier detection and audit
// failures refusing. In-memory store; synthetic data only.
import { describe, expect, it } from 'vitest';
import { DomainError, type AuditEvent, type Principal, type StoredEvent } from '../src/index.ts';
import { ArtifactService, canRead, canReview, type ArtifactFilter, type ArtifactRecord, type ArtifactStatus, type ArtifactStore } from '../src/artifacts/index.ts';
import type { SessionTurnSource } from '../src/evaluation/index.ts';

const T = '11111111-1111-4111-8111-111111111111';
const SPACE = '33333333-3333-4333-8333-333333333333';
const OTHER = '66666666-6666-4666-8666-666666666666';
const ADMIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DOCTOR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const NURSE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OUTSIDER = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

const principal = (memberId: string, opts: { admin?: boolean; roles?: [string, string[]][] } = {}): Principal => ({
  tenantId: T,
  memberId,
  platformAdmin: false,
  tenantRoles: opts.admin ? ['tenant_admin'] : [],
  spaceRoles: new Map(opts.roles ?? []),
  memberships: new Set((opts.roles ?? []).map(([s]) => s)),
});
const admin = principal(ADMIN, { admin: true });
const owner = principal(OWNER, { roles: [[SPACE, ['member', 'space_owner']]] });
const doctor = principal(DOCTOR, { roles: [[SPACE, ['member']]] });
const nurse = principal(NURSE, { roles: [[SPACE, ['member']]] });
const outsider = principal(OUTSIDER, { roles: [[OTHER, ['member']]] });
/** The owner of the space writing their own artifact (self-review). */
const ownerAuthor = owner;

class MemArtifacts implements ArtifactStore {
  rows = new Map<string, ArtifactRecord>();
  private n = 0;
  async insert(tenantId: string, r: Pick<ArtifactRecord, 'spaceId' | 'authorId' | 'title' | 'scope' | 'status' | 'content' | 'sourceSessionId' | 'sourceSeq' | 'model'>) {
    const now = new Date(Date.UTC(2026, 10, 28, 8, 0, this.n));
    const a: ArtifactRecord = { ...r, id: `00000000-0000-4000-8000-${String(++this.n).padStart(12, '0')}`, tenantId, reviewerId: null, reviewNote: null, createdAt: now, updatedAt: now, submittedAt: null, decidedAt: null };
    this.rows.set(a.id, a);
    return a;
  }
  async get(_t: string, id: string) {
    const a = this.rows.get(id);
    return a === undefined ? undefined : { ...a };
  }
  async transition(_t: string, id: string, from: readonly ArtifactStatus[], to: ArtifactStatus, extra: { reviewerId?: string; reviewNote?: string | null } = {}) {
    const a = this.rows.get(id);
    if (a === undefined || !from.includes(a.status)) return undefined;
    if (extra.reviewerId !== undefined && extra.reviewerId === a.authorId) throw new Error('check constraint');
    Object.assign(a, { status: to, ...(extra.reviewerId === undefined ? {} : { reviewerId: extra.reviewerId }), ...(extra.reviewNote === undefined ? {} : { reviewNote: extra.reviewNote }) });
    return { ...a };
  }
  async list(_t: string, f: ArtifactFilter) {
    return [...this.rows.values()]
      .filter((a) => (f.status === undefined || f.status.includes(a.status)) && (f.authorId === undefined || a.authorId === f.authorId) && (f.scopes === undefined || f.scopes.includes(a.scope)) && (f.spaceIds === undefined || f.spaceIds === 'all' || f.spaceIds.includes(a.spaceId)))
      .map(({ content: _c, ...rest }) => rest);
  }
}

const S_DOCTOR = '12345678-aaaa-4aaa-8aaa-000000000001';
const S_OWNER = '12345678-aaaa-4aaa-8aaa-000000000002';
const ev = (seq: number, type: string, payload: Record<string, unknown> = {}): StoredEvent => ({ seq, type, payload, at: '2026-11-28T08:00:00Z' });
const REPLY = '合成随访要点：每 14 天复诊，拨打随访专线。';
function turns(extra: Record<string, StoredEvent[]> = {}): SessionTurnSource {
  const owners: Record<string, string> = { [S_DOCTOR]: DOCTOR, [S_OWNER]: OWNER };
  return {
    session: async (p, id) => {
      if (owners[id] !== p.memberId) throw new DomainError('not-found', '会话不存在');
      return { id, spaceId: SPACE, memberId: p.memberId, model: 'local-qwen' };
    },
    events: async (_t, id) => extra[id] ?? [ev(1, 'session.started'), ev(2, 'user.message', { text: '合成问题' }), ev(3, 'message.delta', { text: REPLY }), ev(4, 'turn.end'), ev(5, 'user.message', { text: '下一问' }), ev(6, 'message.delta', { text: '未完' })],
  };
}

function service(opts: { failAudit?: boolean; events?: Record<string, StoredEvent[]> } = {}) {
  const store = new MemArtifacts();
  const audit: AuditEvent[] = [];
  const svc = new ArtifactService({
    store,
    turns: turns(opts.events),
    audit: {
      record: (e) => {
        if (opts.failAudit) throw new Error('audit down');
        audit.push(e);
      },
    },
  });
  return { svc, store, audit };
}

describe('规格 056 产物中心', () => {
  it('REQ-ART-001 内容取自会话事件（不接受客户端内容）；只能沉淀自己的会话、已结束的轮次', async () => {
    const { svc, audit } = service();
    const a = await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '合成随访要点', scope: 'space' });
    expect(a).toMatchObject({ content: REPLY, status: 'draft', spaceId: SPACE, authorId: DOCTOR, model: 'local-qwen', sourceSessionId: S_DOCTOR, sourceSeq: 2 });
    expect(audit.at(-1)).toMatchObject({ type: 'artifact.created', target: a.id, after: { scope: 'space', status: 'draft' } });
    expect(JSON.stringify(audit)).not.toContain('合成随访要点');
    // Another member's session: 404 (the session service decides); an open turn or a missing one is refused.
    await expect(svc.create(nurse, { sessionId: S_DOCTOR, seq: 2, title: 't', scope: 'space' })).rejects.toMatchObject({ status: 404 });
    await expect(svc.create(doctor, { sessionId: S_DOCTOR, seq: 5, title: 't', scope: 'space' })).rejects.toMatchObject({ status: 400 });
    await expect(svc.create(doctor, { sessionId: S_DOCTOR, seq: 9, title: 't', scope: 'space' })).rejects.toMatchObject({ status: 404 });
    await expect(svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '', scope: 'space' })).rejects.toMatchObject({ status: 400 });
    // A client-supplied content field is ignored by construction (the input type has none).
    const sneaky = await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: 't', scope: 'private', content: '伪造内容' } as never);
    expect(sneaky.content).toBe(REPLY);
    expect(sneaky.status).toBe('published');
  });

  it('REQ-ART-001 回复或标题疑似含真实标识即拒绝', async () => {
    const { svc, store } = service({ events: { [S_DOCTOR]: [ev(1, 'user.message'), ev(2, 'message.delta', { text: '请联系 13812345678' }), ev(3, 'turn.end')] } });
    await expect(svc.create(doctor, { sessionId: S_DOCTOR, seq: 1, title: '合成', scope: 'space' })).rejects.toMatchObject({ publicCode: 'sensitive-content' });
    const ok = service();
    await expect(ok.svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '身份证 110101199003077777', scope: 'space' })).rejects.toMatchObject({ publicCode: 'sensitive-content' });
    expect(store.rows.size + ok.store.rows.size).toBe(0);
  });

  it('REQ-ART-001 状态机：草稿 → 申请发布 → 批准 / 退回（可再申请）→ 撤回；空间负责人审核空间范围、租户管理员审核租户范围', async () => {
    const { svc, audit } = service();
    const a = await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '合成随访要点', scope: 'space' });
    await expect(svc.approve(owner, a.id)).rejects.toMatchObject({ status: 404 }); // a draft is not reviewable
    await expect(svc.submit(nurse, a.id)).rejects.toMatchObject({ status: 404 });
    expect((await svc.submit(doctor, a.id)).status).toBe('pending');
    // Tenant admin oversees but does not review space scope; a plain member cannot see it.
    await expect(svc.approve(admin, a.id)).rejects.toMatchObject({ status: 403 });
    await expect(svc.approve(nurse, a.id)).rejects.toMatchObject({ status: 404 });
    expect((await svc.reject(owner, a.id, '合成意见：补充复诊时间')).status).toBe('rejected');
    await expect(svc.approve(owner, a.id)).rejects.toMatchObject({ status: 409 });
    await svc.submit(doctor, a.id);
    const published = await svc.approve(owner, a.id);
    expect(published).toMatchObject({ status: 'published', reviewerId: OWNER });
    expect((await svc.withdraw(doctor, a.id)).status).toBe('withdrawn');
    await expect(svc.withdraw(doctor, a.id)).rejects.toMatchObject({ status: 409 });
    expect(audit.map((x) => x.type)).toEqual(['artifact.created', 'artifact.submitted', 'artifact.rejected', 'artifact.submitted', 'artifact.approved', 'artifact.withdrawn']);
    // Tenant scope: the tenant admin reviews; the space owner does not.
    const t = await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '合成全院要点', scope: 'tenant' });
    await svc.submit(doctor, t.id);
    await expect(svc.approve(owner, t.id)).rejects.toMatchObject({ status: 404 });
    expect((await svc.approve(admin, t.id)).status).toBe('published');
    // Private scope never goes through review.
    const mine = await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '自用', scope: 'private' });
    await expect(svc.submit(doctor, mine.id)).rejects.toMatchObject({ status: 409 });
  });

  it('REQ-ART-001 作者不能审核自己的产物（self-review）', async () => {
    const { svc } = service();
    const a = await svc.create(ownerAuthor, { sessionId: S_OWNER, seq: 2, title: '负责人自己的产物', scope: 'space' });
    await svc.submit(ownerAuthor, a.id);
    await expect(svc.approve(ownerAuthor, a.id)).rejects.toMatchObject({ status: 403, publicCode: 'self-review' });
    await expect(svc.reject(ownerAuthor, a.id)).rejects.toMatchObject({ publicCode: 'self-review' });
    expect(canReview(ownerAuthor, a)).toBe(false);
  });

  it('REQ-ART-001 可见性矩阵：本人 / 空间 / 租户', async () => {
    const { svc } = service();
    const priv = await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '本人', scope: 'private' });
    const sp = await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '空间', scope: 'space' });
    const tn = await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '租户', scope: 'tenant' });
    // Drafts: author only.
    for (const who of [nurse, owner, admin, outsider]) await expect(svc.get(who, sp.id)).rejects.toMatchObject({ status: 404 });
    await svc.submit(doctor, sp.id);
    await svc.submit(doctor, tn.id);
    // Pending: author and reviewers (and overseers), not other members.
    expect((await svc.get(owner, sp.id)).canReview).toBe(true);
    expect((await svc.get(admin, sp.id)).canReview).toBe(false);
    await expect(svc.get(nurse, sp.id)).rejects.toMatchObject({ status: 404 });
    await svc.approve(owner, sp.id);
    await svc.approve(admin, tn.id);
    const visible = (p: Principal) => svc.list(p, 'published').then((xs) => xs.map((x) => x.title).toSorted());
    expect(await visible(doctor)).toEqual(['本人', '租户', '空间'].toSorted());
    expect(await visible(nurse)).toEqual(['租户', '空间'].toSorted());
    expect(await visible(outsider)).toEqual(['租户']);
    for (const who of [nurse, owner, admin, outsider]) await expect(svc.get(who, priv.id)).rejects.toMatchObject({ status: 404 });
    expect(canRead(outsider, { ...sp, status: 'published' })).toBe(false);
    expect((await svc.list(doctor, 'mine')).map((x) => x.title).toSorted()).toEqual(['本人', '租户', '空间'].toSorted());
    // Lists never carry content.
    expect(JSON.stringify(await svc.list(nurse, 'published'))).not.toContain(REPLY);
  });

  it('REQ-ART-001 控制台列表：租户管理员看全部非本人范围，空间负责人只看自己空间的空间范围，成员 403；草稿不列出', async () => {
    const { svc } = service();
    const sp = await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '空间', scope: 'space' });
    const tn = await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '租户', scope: 'tenant' });
    await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '草稿', scope: 'space' });
    await svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '本人', scope: 'private' });
    await svc.submit(doctor, sp.id);
    await svc.submit(doctor, tn.id);
    expect((await svc.review(admin)).map((a) => [a.title, a.canReview]).toSorted()).toEqual([['空间', false], ['租户', true]].toSorted());
    expect((await svc.review(owner)).map((a) => [a.title, a.canReview])).toEqual([['空间', true]]);
    expect(await svc.review(owner, { status: 'published' })).toEqual([]);
    expect(await svc.review(admin, { status: 'draft' })).toEqual([]);
    await expect(svc.review(owner, { spaceId: OTHER })).rejects.toMatchObject({ status: 403 });
    await expect(svc.review(doctor)).rejects.toMatchObject({ status: 403 });
  });

  it('REQ-ART-001 审计写入失败即拒绝', async () => {
    const { svc } = service({ failAudit: true });
    await expect(svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '合成', scope: 'space' })).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    const ok = service();
    const a = await ok.svc.create(doctor, { sessionId: S_DOCTOR, seq: 2, title: '合成', scope: 'space' });
    const failing = new ArtifactService({ store: ok.store, turns: turns(), audit: { record: () => Promise.reject(new Error('down')) } });
    await expect(failing.submit(doctor, a.id)).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(ok.store.rows.get(a.id)!.status).toBe('draft');
  });
});
