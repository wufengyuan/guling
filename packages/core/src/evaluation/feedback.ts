// Spec 056 package D (module 8): the workbench's like / dislike and comment on an assistant reply, stored per (session,
// turn) instead of the browser's localStorage. Only the session's owner writes or reads their own feedback (the session
// service refuses anybody else's session with 404); the turn must exist with a reply in the stored events. The console's
// review list ("点评") shows the tenant admin every space and the space owner their own spaces — the session id cut to
// its first 8 characters, the rating, the comment, the time and the member.
import { directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import type { Principal } from '../authz.ts';
import { DomainError } from '../errors.ts';
import { assertNoSensitive } from './rules.ts';
import { canManageSpace, managedSpaces } from './service.ts';
import { replyOfTurn, type SessionTurnSource } from './turns.ts';

export type Rating = 'up' | 'down';
export const MAX_FEEDBACK_COMMENT = 500;

export interface FeedbackRecord {
  sessionId: string;
  seq: number;
  spaceId: string;
  memberId: string;
  rating: Rating;
  comment: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface FeedbackListRow extends FeedbackRecord {
  memberLogin: string;
  memberName: string;
}

export interface FeedbackStore {
  upsert(tenantId: string, r: Omit<FeedbackRecord, 'createdAt' | 'updatedAt'>): Promise<FeedbackRecord>;
  remove(tenantId: string, sessionId: string, seq: number): Promise<boolean>;
  listBySession(tenantId: string, sessionId: string): Promise<FeedbackRecord[]>;
  /** Newest first, at most `limit`; `spaceIds` 'all' = the whole tenant. */
  list(tenantId: string, filter: { spaceIds: 'all' | readonly string[]; rating?: Rating; limit: number }): Promise<FeedbackListRow[]>;
}

export interface FeedbackView {
  seq: number;
  rating: Rating;
  comment: string | null;
  updatedAt: Date;
}

export interface FeedbackReviewRow {
  sessionPrefix: string;
  seq: number;
  spaceId: string;
  memberId: string;
  memberLogin: string;
  memberName: string;
  rating: Rating;
  comment: string | null;
  updatedAt: Date;
}

const auditFailed = () => new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable' });

export class FeedbackService {
  private readonly store: FeedbackStore;
  private readonly turns: SessionTurnSource;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  constructor(deps: { store: FeedbackStore; turns: SessionTurnSource; audit: AuditSink; tx?: Transactor }) {
    this.store = deps.store;
    this.turns = deps.turns;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
  }

  private async record(p: Principal, type: string, target: string, after: Record<string, unknown>): Promise<void> {
    try {
      await this.audit.record({ type, tenantId: p.tenantId, actor: p.memberId, target, after });
    } catch {
      throw auditFailed();
    }
  }

  /** The caller's own session whose turn `seq` has a reply (404 otherwise). */
  private async ownTurn(p: Principal, sessionId: string, seq: number): Promise<{ spaceId: string }> {
    const s = await this.turns.session(p, sessionId);
    if (s.memberId !== p.memberId) throw new DomainError('not-found', '会话不存在', { publicCode: 'not-found' });
    const turn = replyOfTurn(await this.turns.events(p.tenantId, sessionId), seq);
    if (!turn.found || turn.reply.trim() === '') throw new DomainError('not-found', '该轮回复不存在', { publicCode: 'not-found' });
    return { spaceId: s.spaceId };
  }

  async put(p: Principal, sessionId: string, seq: number, input: { rating: Rating; comment?: string | null }): Promise<FeedbackView> {
    if (input.rating !== 'up' && input.rating !== 'down') throw new DomainError('invalid', '评分无效', { publicCode: 'invalid' });
    const comment = input.comment === undefined || input.comment === null || input.comment.trim() === '' ? null : input.comment.trim();
    if (comment !== null && comment.length > MAX_FEEDBACK_COMMENT) throw new DomainError('invalid', `意见最多 ${MAX_FEEDBACK_COMMENT} 字`, { publicCode: 'invalid' });
    if (comment !== null) {
      try {
        assertNoSensitive(comment);
      } catch {
        throw new DomainError('invalid', '意见疑似包含真实身份证号、手机号或病历号，请删去后再提交', { publicCode: 'sensitive-content' });
      }
    }
    const { spaceId } = await this.ownTurn(p, sessionId, seq);
    const saved = await this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'feedback.recorded', sessionId, { sessionId, seq, rating: input.rating, comment: comment !== null });
      return this.store.upsert(p.tenantId, { sessionId, seq, spaceId, memberId: p.memberId, rating: input.rating, comment });
    });
    return { seq: saved.seq, rating: saved.rating, comment: saved.comment, updatedAt: saved.updatedAt };
  }

  async remove(p: Principal, sessionId: string, seq: number): Promise<void> {
    const s = await this.turns.session(p, sessionId);
    if (s.memberId !== p.memberId) throw new DomainError('not-found', '会话不存在', { publicCode: 'not-found' });
    await this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'feedback.removed', sessionId, { sessionId, seq });
      await this.store.remove(p.tenantId, sessionId, seq);
    });
  }

  async listMine(p: Principal, sessionId: string): Promise<FeedbackView[]> {
    const s = await this.turns.session(p, sessionId);
    if (s.memberId !== p.memberId) throw new DomainError('not-found', '会话不存在', { publicCode: 'not-found' });
    return (await this.store.listBySession(p.tenantId, sessionId)).filter((r) => r.memberId === p.memberId).map((r) => ({ seq: r.seq, rating: r.rating, comment: r.comment, updatedAt: r.updatedAt }));
  }

  /** The console's review list: one space (managed by the caller) or every managed space. */
  async review(p: Principal, filter: { spaceId?: string; rating?: Rating } = {}): Promise<FeedbackReviewRow[]> {
    let spaceIds: 'all' | readonly string[];
    if (filter.spaceId !== undefined) {
      if (!canManageSpace(p, filter.spaceId)) throw new DomainError('forbidden', '只有租户管理员或该空间负责人可以查看点评', { publicCode: 'forbidden' });
      spaceIds = [filter.spaceId];
    } else {
      spaceIds = managedSpaces(p);
      if (spaceIds !== 'all' && spaceIds.length === 0) throw new DomainError('forbidden', '只有租户管理员或空间负责人可以查看点评', { publicCode: 'forbidden' });
    }
    const rows = await this.store.list(p.tenantId, { spaceIds, ...(filter.rating === undefined ? {} : { rating: filter.rating }), limit: 200 });
    return rows.map((r) => ({ sessionPrefix: r.sessionId.slice(0, 8), seq: r.seq, spaceId: r.spaceId, memberId: r.memberId, memberLogin: r.memberLogin, memberName: r.memberName, rating: r.rating, comment: r.comment, updatedAt: r.updatedAt }));
  }
}
