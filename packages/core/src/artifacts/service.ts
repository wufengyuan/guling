// Spec 056 package D (module 9): the artifact center. A member turns one assistant reply into an artifact ("沉淀为产物"):
// the server takes the text from the session's stored events by (session, turn) — the session must be the caller's own;
// reply text from the client is never accepted — and refuses it when it trips the identifier rules. States:
//   private scope: published at once (only the author sees it) → withdrawn
//   space / tenant scope: draft → pending (submitted) → published | rejected (→ pending again); published → withdrawn
// Review: the space's owner for space scope, the tenant admin for tenant scope; an author never reviews their own artifact.
// Visibility: the author always; a published artifact to the members of its space (space scope) or of the tenant
// (tenant scope); a pending one also to its reviewers.
import { directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import { holdsTenantAdminRole, ownsSpace, type Principal } from '../authz.ts';
import { DomainError } from '../errors.ts';
import { sensitiveFindings } from '../workspace.ts';
import { replyOfTurn, type SessionTurnSource } from '../evaluation/turns.ts';

export type ArtifactScope = 'private' | 'space' | 'tenant';
export type ArtifactStatus = 'draft' | 'pending' | 'published' | 'rejected' | 'withdrawn';
export const ARTIFACT_SCOPES: readonly ArtifactScope[] = ['private', 'space', 'tenant'];
export const ARTIFACT_STATUSES: readonly ArtifactStatus[] = ['draft', 'pending', 'published', 'rejected', 'withdrawn'];
export const MAX_ARTIFACT_CHARS = 100_000;

export interface ArtifactRecord {
  id: string;
  tenantId: string;
  spaceId: string;
  authorId: string;
  /** Joined at read (the author's login and display name). */
  authorLogin?: string;
  authorName?: string;
  title: string;
  scope: ArtifactScope;
  status: ArtifactStatus;
  content: string;
  sourceSessionId: string;
  sourceSeq: number;
  model: string | null;
  reviewerId: string | null;
  reviewNote: string | null;
  createdAt: Date;
  updatedAt: Date;
  submittedAt: Date | null;
  decidedAt: Date | null;
}

export type ArtifactSummary = Omit<ArtifactRecord, 'content'>;

export interface ArtifactStore {
  insert(tenantId: string, r: Pick<ArtifactRecord, 'spaceId' | 'authorId' | 'title' | 'scope' | 'status' | 'content' | 'sourceSessionId' | 'sourceSeq' | 'model'>): Promise<ArtifactRecord>;
  get(tenantId: string, id: string): Promise<ArtifactRecord | undefined>;
  /**
   * Moves the artifact from one of `from` to `to` (with reviewer fields when given); returns the updated row, or undefined
   * when its status was no longer one of `from` (a concurrent decision).
   */
  transition(tenantId: string, id: string, from: readonly ArtifactStatus[], to: ArtifactStatus, extra?: { reviewerId?: string; reviewNote?: string | null; submitted?: boolean; decided?: boolean }): Promise<ArtifactRecord | undefined>;
  /** Summaries (no content), newest first, at most `limit`. */
  list(tenantId: string, filter: ArtifactFilter): Promise<ArtifactSummary[]>;
}

export interface ArtifactFilter {
  limit: number;
  status?: readonly ArtifactStatus[];
  authorId?: string;
  /** Only these scopes. */
  scopes?: readonly ArtifactScope[];
  /** Only artifacts of these spaces ('all': any space). */
  spaceIds?: 'all' | readonly string[];
}

const notFound = () => new DomainError('not-found', '产物不存在', { publicCode: 'not-found' });
const auditFailed = () => new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable' });
const sensitive = () => new DomainError('invalid', '内容疑似包含真实身份证号、手机号或病历号，不能沉淀为产物（只用合成数据）', { publicCode: 'sensitive-content' });
const stale = () => new DomainError('conflict', '产物状态已变化，请刷新后再试', { publicCode: 'conflict' });

/** The reviewer of an artifact under review: space owner (space scope) or tenant admin (tenant scope); never the author. */
export function canReview(p: Principal, a: Pick<ArtifactRecord, 'scope' | 'spaceId' | 'authorId'>): boolean {
  if (a.authorId === p.memberId) return false;
  if (a.scope === 'space') return ownsSpace(p, a.spaceId);
  if (a.scope === 'tenant') return holdsTenantAdminRole(p);
  return false;
}

/** Who may read an artifact (content included). */
export function canRead(p: Principal, a: Pick<ArtifactRecord, 'scope' | 'spaceId' | 'authorId' | 'status'>): boolean {
  if (a.authorId === p.memberId) return true;
  if (a.status === 'published') return a.scope === 'tenant' || (a.scope === 'space' && p.spaceRoles.has(a.spaceId));
  if (a.status === 'pending') return canReview(p, a);
  return false;
}

/**
 * The console's view (list and detail): the tenant admin every non-private artifact past draft, the space owner the
 * space-scope ones of their spaces — never another member's draft or private artifact.
 */
export function canOversee(p: Principal, a: Pick<ArtifactRecord, 'scope' | 'spaceId' | 'status'>): boolean {
  if (a.scope === 'private' || a.status === 'draft') return false;
  return holdsTenantAdminRole(p) || (a.scope === 'space' && ownsSpace(p, a.spaceId));
}

export class ArtifactService {
  private readonly store: ArtifactStore;
  private readonly turns: SessionTurnSource;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  constructor(deps: { store: ArtifactStore; turns: SessionTurnSource; audit: AuditSink; tx?: Transactor }) {
    this.store = deps.store;
    this.turns = deps.turns;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
  }

  private async record(p: Principal, type: string, a: Pick<ArtifactRecord, 'id' | 'scope' | 'spaceId'>, extra: Record<string, unknown> = {}): Promise<void> {
    try {
      await this.audit.record({ type, tenantId: p.tenantId, actor: p.memberId, target: a.id, after: { artifactId: a.id, scope: a.scope, spaceId: a.spaceId, ...extra } });
    } catch {
      throw auditFailed();
    }
  }

  /** "沉淀为产物": the content is the reply of the caller's own session turn, read from the stored events. */
  async create(p: Principal, input: { sessionId: string; seq: number; title: string; scope: ArtifactScope }): Promise<ArtifactRecord> {
    if (!ARTIFACT_SCOPES.includes(input.scope)) throw new DomainError('invalid', '发布范围无效', { publicCode: 'invalid' });
    const title = input.title.trim();
    if (title === '' || title.length > 100) throw new DomainError('invalid', '标题应为 1–100 个字符', { publicCode: 'invalid' });
    const s = await this.turns.session(p, input.sessionId);
    if (s.memberId !== p.memberId) throw new DomainError('not-found', '会话不存在', { publicCode: 'not-found' });
    const turn = replyOfTurn(await this.turns.events(p.tenantId, input.sessionId), input.seq);
    if (!turn.found) throw new DomainError('not-found', '该轮回复不存在', { publicCode: 'not-found' });
    const content = turn.reply.trim();
    if (content === '' || !turn.ended) throw new DomainError('invalid', '该轮还没有完整的回复，不能沉淀为产物', { publicCode: 'invalid' });
    if (content.length > MAX_ARTIFACT_CHARS) throw new DomainError('invalid', '回复过长，不能沉淀为产物', { publicCode: 'invalid' });
    if (sensitiveFindings(title).length > 0 || sensitiveFindings(content).length > 0) throw sensitive();
    return this.tx.inTenant(p.tenantId, async () => {
      const created = await this.store.insert(p.tenantId, {
        spaceId: s.spaceId,
        authorId: p.memberId,
        title,
        scope: input.scope,
        status: input.scope === 'private' ? 'published' : 'draft',
        content,
        sourceSessionId: input.sessionId,
        sourceSeq: input.seq,
        model: s.model,
      });
      await this.record(p, 'artifact.created', created, { sessionId: input.sessionId, seq: input.seq, status: created.status });
      return created;
    });
  }

  async get(p: Principal, id: string): Promise<ArtifactRecord & { canReview: boolean }> {
    const a = await this.store.get(p.tenantId, id);
    if (a === undefined || !(canRead(p, a) || canOversee(p, a))) throw notFound();
    return { ...a, canReview: a.status === 'pending' && canReview(p, a) };
  }

  private async mine(p: Principal, id: string): Promise<ArtifactRecord> {
    const a = await this.store.get(p.tenantId, id);
    if (a === undefined || a.authorId !== p.memberId) throw notFound();
    return a;
  }

  async submit(p: Principal, id: string): Promise<ArtifactRecord> {
    const a = await this.mine(p, id);
    if (a.scope === 'private') throw new DomainError('conflict', '本人范围的产物不需要审核', { publicCode: 'conflict' });
    if (a.status !== 'draft' && a.status !== 'rejected') throw stale();
    return this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'artifact.submitted', a);
      return (await this.store.transition(p.tenantId, id, ['draft', 'rejected'], 'pending', { submitted: true })) ?? Promise.reject(stale());
    });
  }

  private async reviewable(p: Principal, id: string): Promise<ArtifactRecord> {
    const a = await this.store.get(p.tenantId, id);
    if (a === undefined) throw notFound();
    if (a.authorId === p.memberId) {
      if (a.status === 'pending') throw new DomainError('forbidden', '不能审核自己的产物', { publicCode: 'self-review' });
      throw notFound();
    }
    if (a.status === 'draft' || a.scope === 'private') throw notFound();
    if (!canReview(p, a)) {
      if (canOversee(p, a)) throw new DomainError('forbidden', a.scope === 'space' ? '空间范围的产物由该空间负责人审核' : '租户范围的产物由租户管理员审核', { publicCode: 'forbidden' });
      throw notFound();
    }
    if (a.status !== 'pending') throw stale();
    return a;
  }

  async approve(p: Principal, id: string): Promise<ArtifactRecord> {
    const a = await this.reviewable(p, id);
    return this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'artifact.approved', a);
      return (await this.store.transition(p.tenantId, id, ['pending'], 'published', { reviewerId: p.memberId, reviewNote: null, decided: true })) ?? Promise.reject(stale());
    });
  }

  async reject(p: Principal, id: string, note?: string): Promise<ArtifactRecord> {
    const a = await this.reviewable(p, id);
    const n = note === undefined || note.trim() === '' ? null : note.trim();
    if (n !== null && n.length > 200) throw new DomainError('invalid', '审核意见最多 200 字', { publicCode: 'invalid' });
    if (n !== null && sensitiveFindings(n).length > 0) throw sensitive();
    return this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'artifact.rejected', a, { note: n !== null });
      return (await this.store.transition(p.tenantId, id, ['pending'], 'rejected', { reviewerId: p.memberId, reviewNote: n, decided: true })) ?? Promise.reject(stale());
    });
  }

  /** The author takes a published (or pending) artifact back. */
  async withdraw(p: Principal, id: string): Promise<ArtifactRecord> {
    const a = await this.mine(p, id);
    if (a.status !== 'published' && a.status !== 'pending') throw stale();
    return this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'artifact.withdrawn', a);
      return (await this.store.transition(p.tenantId, id, ['published', 'pending'], 'withdrawn')) ?? Promise.reject(stale());
    });
  }

  /** Workbench: `mine` = the caller's own artifacts (any state); `published` = published artifacts the caller may read. */
  async list(p: Principal, view: 'mine' | 'published'): Promise<ArtifactSummary[]> {
    if (view === 'mine') return this.store.list(p.tenantId, { authorId: p.memberId, limit: 200 });
    const spaces = [...p.spaceRoles.keys()];
    const [tenantWide, inSpaces, own] = await Promise.all([
      this.store.list(p.tenantId, { status: ['published'], scopes: ['tenant'], limit: 200 }),
      spaces.length === 0 ? Promise.resolve([]) : this.store.list(p.tenantId, { status: ['published'], scopes: ['space'], spaceIds: spaces, limit: 200 }),
      this.store.list(p.tenantId, { status: ['published'], authorId: p.memberId, limit: 200 }),
    ]);
    const byId = new Map([...tenantWide, ...inSpaces, ...own].map((a) => [a.id, a]));
    return [...byId.values()].filter((a) => canRead(p, a)).toSorted((x, y) => y.updatedAt.getTime() - x.updatedAt.getTime());
  }

  /**
   * Console: artifacts the caller reviews — the tenant admin every non-private artifact, the space owner the space-scope
   * artifacts of the spaces they own. Drafts are never listed (only their author sees them).
   */
  async review(p: Principal, filter: { status?: ArtifactStatus; spaceId?: string } = {}): Promise<(ArtifactSummary & { canReview: boolean })[]> {
    const admin = holdsTenantAdminRole(p);
    const owned = [...p.spaceRoles.keys()].filter((id) => ownsSpace(p, id));
    if (!admin && owned.length === 0) throw new DomainError('forbidden', '只有租户管理员或空间负责人可以审核产物', { publicCode: 'forbidden' });
    if (filter.spaceId !== undefined && !admin && !owned.includes(filter.spaceId)) throw new DomainError('forbidden', '只有租户管理员或该空间负责人可以查看', { publicCode: 'forbidden' });
    const status = filter.status === undefined ? (['pending', 'published', 'rejected', 'withdrawn'] as const) : filter.status === 'draft' ? [] : [filter.status];
    if (status.length === 0) return [];
    const spaceIds = filter.spaceId !== undefined ? [filter.spaceId] : admin ? ('all' as const) : owned;
    const rows = await this.store.list(p.tenantId, { status, scopes: admin ? ['space', 'tenant'] : ['space'], spaceIds, limit: 200 });
    return rows.filter((a) => canOversee(p, a)).map((a) => ({ ...a, canReview: a.status === 'pending' && canReview(p, a) }));
  }
}
