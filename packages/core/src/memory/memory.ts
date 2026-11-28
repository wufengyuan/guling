// Spec 056 package C (module 10, REQ-MEM-001..003): memory items at the tenant, space and member scopes. Confirmed items
// are rendered into the scope's AGENTS.md level (render.ts, used by workspace.ts), i.e. they reach model context that may
// leave the domain: content is L1 only, checked with the instruction texts' identifier rules on every write (and again
// at render time). Candidates are proposed by members and confirmed by the scope's manager (tenant admin for the tenant
// scope; space owner or tenant admin for a space); the proposer never confirms their own candidate; rejecting deletes.
// Member items belong to the member alone (administrators see counts only). Object memory (entity handles + encryption)
// is not here (spec 032, P2). Every change is audited in the same transaction (content by the tenant key's MAC only);
// a failed audit refuses the change.
import { randomUUID } from 'node:crypto';
import { directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import { can, holdsTenantAdminRole, ownsSpace, type Principal } from '../authz.ts';
import { cryptoUnavailable, type TenantHmac } from '../envelope/ports.ts';
import { DomainError } from '../errors.ts';
import { sensitiveFindings } from '../workspace.ts';
import { MAX_CONFIRMED_PER_SCOPE, MAX_MEMORY_SECTION_BYTES, memoryContentProblem, renderMemorySection, type MemoryReader, type MemoryScope } from './render.ts';

export type { MemoryReader, MemoryScope } from './render.ts';
export type MemoryStatus = 'candidate' | 'confirmed';
export type MemorySource = 'manual' | 'suggested';

/** Pending candidates per scope (proposals beyond it are refused until some are decided). */
export const MAX_CANDIDATES_PER_SCOPE = 50;

export interface MemoryRecord {
  id: string;
  scope: MemoryScope;
  /** Space scope only. */
  spaceId: string | null;
  /** Member scope only. */
  ownerMemberId: string | null;
  content: string;
  status: MemoryStatus;
  source: MemorySource;
  proposedBy: string;
  proposedByName: string | null;
  confirmedBy: string | null;
  createdAt: Date;
  confirmedAt: Date | null;
  updatedAt: Date;
  /** Incremented by every edit; confirm and edit name the revision the caller saw (security review M2). */
  revision: number;
}

export interface NewMemoryRecord {
  id: string;
  scope: MemoryScope;
  spaceId: string | null;
  ownerMemberId: string | null;
  content: string;
  status: MemoryStatus;
  source: MemorySource;
  proposedBy: string;
  confirmedBy: string | null;
}

export interface MemorySummaryCounts {
  tenantCandidates: number;
  spaceCandidates: { spaceId: string; count: number }[];
  /** Items of each member (any status); never their content. */
  members: { memberId: string; count: number }[];
}

/** Repository (RLS by tenant). `scopeId` is the tenant id, the space id or the member id of the scope. */
export interface MemoryStore extends MemoryReader {
  list(tenantId: string, scope: MemoryScope, scopeId: string): Promise<MemoryRecord[]>;
  get(tenantId: string, id: string): Promise<MemoryRecord | undefined>;
  insert(tenantId: string, row: NewMemoryRecord): Promise<void>;
  /** Content and revision + 1 when the row still has `expected` status and revision; false otherwise. */
  updateContent(tenantId: string, id: string, content: string, expected: { status: MemoryStatus; revision: number }): Promise<boolean>;
  /** Candidate → confirmed when the row is still a candidate at `revision`; false otherwise. */
  confirm(tenantId: string, id: string, by: string, revision: number): Promise<boolean>;
  /** Serialises changes of one scope until the ambient transaction ends (limits are checked under it). */
  lockScope(tenantId: string, scope: MemoryScope, scopeId: string): Promise<void>;
  /** False when the row is gone. */
  remove(tenantId: string, id: string): Promise<boolean>;
  summary(tenantId: string): Promise<MemorySummaryCounts>;
}

export interface MemoryItemView {
  id: string;
  scope: MemoryScope;
  spaceId: string | null;
  status: MemoryStatus;
  source: MemorySource;
  content: string;
  proposedBy: string;
  proposedByName: string | null;
  confirmedBy: string | null;
  createdAt: string;
  confirmedAt: string | null;
  updatedAt: string;
  revision: number;
  /** The caller proposed (or added) it. */
  mine: boolean;
  /** The caller may confirm or reject it (a candidate, a manager of the scope, not the proposer). */
  canConfirm: boolean;
  /** The caller may edit or delete it. */
  canEdit: boolean;
}

export interface MemorySummaryView {
  /** Tenant admins only. */
  tenantCandidates?: number;
  /** The spaces the caller manages (all for a tenant admin). */
  spaceCandidates: { spaceId: string; count: number }[];
  /** Tenant admins only: item counts per member (never content). */
  members: { memberId: string; count: number }[];
}

export interface MemoryDeps {
  store: MemoryStore;
  audit: AuditSink;
  hmac: TenantHmac;
  tx?: Transactor;
  /** A space id from another tenant is "not found". */
  spaceInTenant(tenantId: string, spaceId: string): Promise<boolean>;
  newId?: () => string;
}

const notFound = () => new DomainError('not-found', '记忆条目不存在', { publicCode: 'not-found' });
const auditFailed = (cause: unknown) => new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable', cause });
const stale = () => new DomainError('conflict', '该条目已被修改或处理，请刷新后再试', { publicCode: 'conflict' });
const SCOPE_TEXT: Record<MemoryScope, string> = { tenant: '租户', space: '空间', member: '个人' };

/** Normalises submitted content (trim; runs of spaces become one) and refuses what may not be stored. */
export function checkMemoryContent(raw: string): string {
  const content = raw.replace(/[ \t]+/g, ' ').trim();
  const problem = memoryContentProblem(content);
  if (problem !== undefined) throw new DomainError('invalid', problem, { publicCode: 'invalid' });
  const findings = sensitiveFindings(content);
  if (findings.length > 0) throw new DomainError('invalid', `内容疑似包含敏感信息（${findings.join('、')}），记忆只能是不含个人信息的约定，请只用合成数据`, { publicCode: 'sensitive-content' });
  return content;
}

export class MemoryService {
  private readonly d: MemoryDeps;
  private readonly tx: Transactor;
  private readonly newId: () => string;
  constructor(deps: MemoryDeps) {
    this.d = deps;
    this.tx = deps.tx ?? directTransactor;
    this.newId = deps.newId ?? randomUUID;
  }

  /** The scope id of (scope, spaceId) for the caller: the tenant, the space, or the caller themself. */
  private scopeIdOf(p: Principal, scope: MemoryScope, spaceId: string | null): string {
    return scope === 'tenant' ? p.tenantId : scope === 'space' ? spaceId! : p.memberId;
  }

  /** Manager of a scope: tenant admin (tenant), space owner or tenant admin (space), the member themself (member). */
  private manages(p: Principal, scope: MemoryScope, scopeId: string): boolean {
    if (scope === 'tenant') return holdsTenantAdminRole(p);
    if (scope === 'space') return can(p, 'instructions.space.write', { spaceId: scopeId });
    return scopeId === p.memberId;
  }

  /** May propose in a scope: any tenant member (tenant), a member of the space or its manager (space), self (member). */
  private mayPropose(p: Principal, scope: MemoryScope, scopeId: string): boolean {
    if (scope === 'tenant') return true;
    if (scope === 'space') return p.spaceRoles.has(scopeId) || this.manages(p, scope, scopeId);
    return scopeId === p.memberId;
  }

  private recordScopeId(r: MemoryRecord, tenantId: string): string {
    return r.scope === 'tenant' ? tenantId : r.scope === 'space' ? r.spaceId! : r.ownerMemberId!;
  }

  private visible(p: Principal, r: MemoryRecord): boolean {
    const scopeId = this.recordScopeId(r, p.tenantId);
    if (r.scope === 'member') return scopeId === p.memberId;
    if (this.manages(p, r.scope, scopeId)) return true;
    if (r.scope === 'space' && !p.spaceRoles.has(scopeId)) return false;
    return r.status === 'confirmed' || r.proposedBy === p.memberId;
  }

  private view(p: Principal, r: MemoryRecord): MemoryItemView {
    const manager = this.manages(p, r.scope, this.recordScopeId(r, p.tenantId));
    const mine = r.proposedBy === p.memberId;
    return {
      id: r.id,
      scope: r.scope,
      spaceId: r.spaceId,
      status: r.status,
      source: r.source,
      content: r.content,
      proposedBy: r.proposedBy,
      proposedByName: r.proposedByName,
      confirmedBy: r.confirmedBy,
      createdAt: r.createdAt.toISOString(),
      confirmedAt: r.confirmedAt?.toISOString() ?? null,
      updatedAt: r.updatedAt.toISOString(),
      revision: r.revision,
      mine,
      canConfirm: manager && r.status === 'candidate' && !mine,
      canEdit: manager || (mine && r.status === 'candidate'),
    };
  }

  private async assertSpace(p: Principal, scope: MemoryScope, spaceId: string | null): Promise<void> {
    if (scope !== 'space') return;
    if (spaceId === null) throw new DomainError('invalid', '空间范围须指定空间', { publicCode: 'invalid' });
    if (!(await this.d.spaceInTenant(p.tenantId, spaceId))) throw new DomainError('not-found', '空间不存在', { publicCode: 'not-found' });
  }

  private async mac(tenantId: string, content: string): Promise<Record<string, unknown>> {
    let m: Awaited<ReturnType<TenantHmac['hmac']>>;
    try {
      m = await this.d.hmac.hmac(tenantId, Buffer.from(content, 'utf8'));
    } catch (error) {
      throw cryptoUnavailable(error);
    }
    return m.alg === 'sm3' ? { hmacSm3: m.mac.toString('base64'), keyVersion: m.kekVersion } : { hmacSha256: m.mac.toString('base64'), kekVersion: m.kekVersion };
  }

  private async record(p: Principal, type: string, r: { id: string; scope: MemoryScope; spaceId: string | null }, after: Record<string, unknown>): Promise<void> {
    try {
      await this.d.audit.record({ type, tenantId: p.tenantId, actor: p.memberId, target: `memory:${r.id}`, after: { scope: r.scope, ...(r.spaceId === null ? {} : { spaceId: r.spaceId }), ...after } });
    } catch (error) {
      throw auditFailed(error);
    }
  }

  /**
   * Under the scope lock (inside the transaction): refuses a further pending candidate beyond the limit, or a confirmed
   * set (`confirmed`, the scope's confirmed items as they will be rendered) beyond the count or size limit or whose
   * rendered section trips the identifier rules as a whole (security review M1: digits split across items).
   */
  private async assertRoom(tenantId: string, scope: MemoryScope, scopeId: string, status: MemoryStatus, confirmed: (current: string[]) => string[]): Promise<void> {
    await this.d.store.lockScope(tenantId, scope, scopeId);
    if (status === 'candidate') {
      const pending = (await this.d.store.list(tenantId, scope, scopeId)).filter((r) => r.status === 'candidate').length;
      if (pending >= MAX_CANDIDATES_PER_SCOPE) throw new DomainError('conflict', `该范围待确认的记忆已达 ${MAX_CANDIDATES_PER_SCOPE} 条，请先处理`, { publicCode: 'memory-full' });
      return;
    }
    const current = await this.d.store.confirmedContents(tenantId, scope, scopeId);
    const next = confirmed(current);
    if (next.length > current.length && next.length > MAX_CONFIRMED_PER_SCOPE) throw new DomainError('conflict', `该范围已确认的记忆已达 ${MAX_CONFIRMED_PER_SCOPE} 条，请先删除不再需要的条目`, { publicCode: 'memory-full' });
    const section = renderMemorySection(next);
    if (Buffer.byteLength(section, 'utf8') > MAX_MEMORY_SECTION_BYTES) throw new DomainError('conflict', '该范围的记忆总长已达上限，请先精简或删除条目', { publicCode: 'memory-full' });
    const findings = sensitiveFindings(section);
    if (findings.length > 0) throw new DomainError('invalid', `与该范围已有的记忆合起来疑似包含敏感信息（${findings.join('、')}），请修改后再试`, { publicCode: 'sensitive-content' });
  }

  private async load(p: Principal, id: string): Promise<MemoryRecord> {
    const r = await this.d.store.get(p.tenantId, id);
    if (r === undefined || !this.visible(p, r)) throw notFound();
    return r;
  }

  /** Items of a scope the caller may see (managers: all; others: confirmed items and their own candidates). */
  async list(p: Principal, scope: MemoryScope, spaceId: string | null): Promise<MemoryItemView[]> {
    await this.assertSpace(p, scope, spaceId);
    const scopeId = this.scopeIdOf(p, scope, spaceId);
    if (scope === 'space' && !this.mayPropose(p, scope, scopeId)) throw new DomainError('forbidden', '你不是该空间的成员', { publicCode: 'forbidden' });
    const rows = await this.d.store.list(p.tenantId, scope, scopeId);
    return rows.filter((r) => this.visible(p, r)).map((r) => this.view(p, r));
  }

  /** A manager's item is confirmed at once (source manual); anyone else's is a candidate (source suggested). */
  async create(p: Principal, input: { scope: MemoryScope; spaceId?: string | null; content: string }): Promise<MemoryItemView> {
    const spaceId = input.scope === 'space' ? (input.spaceId ?? null) : null;
    await this.assertSpace(p, input.scope, spaceId);
    const scopeId = this.scopeIdOf(p, input.scope, spaceId);
    if (!this.mayPropose(p, input.scope, scopeId)) throw new DomainError('forbidden', '你不是该空间的成员', { publicCode: 'forbidden' });
    const content = checkMemoryContent(input.content);
    const manager = this.manages(p, input.scope, scopeId);
    const status: MemoryStatus = manager ? 'confirmed' : 'candidate';
    const row: NewMemoryRecord = { id: this.newId(), scope: input.scope, spaceId, ownerMemberId: input.scope === 'member' ? p.memberId : null, content, status, source: manager ? 'manual' : 'suggested', proposedBy: p.memberId, confirmedBy: manager ? p.memberId : null };
    const mac = await this.mac(p.tenantId, content);
    await this.tx.inTenant(p.tenantId, async () => {
      await this.assertRoom(p.tenantId, input.scope, scopeId, status, (current) => [...current, content]);
      await this.record(p, 'memory.created', row, { status, source: row.source, chars: [...content].length, ...mac });
      await this.d.store.insert(p.tenantId, row);
    });
    return this.view(p, (await this.d.store.get(p.tenantId, row.id)) ?? notFoundAfterWrite());
  }

  /** Managers edit any item of their scope; a proposer edits their own pending candidate. */
  async update(p: Principal, id: string, raw: string, revision: number): Promise<MemoryItemView> {
    const r = await this.load(p, id);
    if (!this.view(p, r).canEdit) throw new DomainError('forbidden', '只能修改自己提出的待确认条目', { publicCode: 'forbidden' });
    if (r.revision !== revision) throw stale();
    const content = checkMemoryContent(raw);
    const mac = await this.mac(p.tenantId, content);
    await this.tx.inTenant(p.tenantId, async () => {
      if (r.status === 'confirmed') {
        await this.assertRoom(p.tenantId, r.scope, this.recordScopeId(r, p.tenantId), 'confirmed', (current) => {
          const i = current.indexOf(r.content);
          return i === -1 ? [...current, content] : current.with(i, content);
        });
      }
      await this.record(p, 'memory.updated', r, { status: r.status, revision: r.revision + 1, chars: [...content].length, ...mac });
      // Security review M2: only the status and revision the caller saw (a proposer's edit never lands on a confirmed item).
      if (!(await this.d.store.updateContent(p.tenantId, id, content, { status: r.status, revision }))) throw stale();
    });
    return this.view(p, (await this.d.store.get(p.tenantId, id)) ?? notFoundAfterWrite());
  }

  /** Hard delete (the next new session no longer carries it). */
  async remove(p: Principal, id: string): Promise<void> {
    const r = await this.load(p, id);
    if (!this.view(p, r).canEdit) throw new DomainError('forbidden', '只能删除自己提出的待确认条目', { publicCode: 'forbidden' });
    const mac = await this.mac(p.tenantId, r.content);
    await this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'memory.deleted', r, { status: r.status, ...mac });
      if (!(await this.d.store.remove(p.tenantId, id))) throw notFound();
    });
  }

  private assertDecider(p: Principal, r: MemoryRecord): void {
    if (r.status !== 'candidate') throw new DomainError('conflict', '该条目已确认', { publicCode: 'conflict' });
    if (!this.manages(p, r.scope, this.recordScopeId(r, p.tenantId))) throw new DomainError('forbidden', `只有${r.scope === 'tenant' ? '租户管理员' : '空间负责人或租户管理员'}可以确认${SCOPE_TEXT[r.scope]}记忆`, { publicCode: 'forbidden' });
  }

  /** `revision`: the one the manager saw (security review M2: an edit after the manager loaded the list is 409). */
  async confirm(p: Principal, id: string, revision: number): Promise<MemoryItemView> {
    const r = await this.load(p, id);
    this.assertDecider(p, r);
    if (r.proposedBy === p.memberId) throw new DomainError('forbidden', '不能确认自己提出的条目', { publicCode: 'self-review' });
    if (r.revision !== revision) throw stale();
    // The stored text is checked again: rules may have tightened since it was proposed.
    checkMemoryContent(r.content);
    const mac = await this.mac(p.tenantId, r.content);
    await this.tx.inTenant(p.tenantId, async () => {
      await this.assertRoom(p.tenantId, r.scope, this.recordScopeId(r, p.tenantId), 'confirmed', (current) => [...current, r.content]);
      await this.record(p, 'memory.confirmed', r, { proposedBy: r.proposedBy, revision, ...mac });
      if (!(await this.d.store.confirm(p.tenantId, id, p.memberId, revision))) throw stale();
    });
    return this.view(p, (await this.d.store.get(p.tenantId, id)) ?? notFoundAfterWrite());
  }

  /** Rejecting deletes the candidate. */
  async reject(p: Principal, id: string): Promise<void> {
    const r = await this.load(p, id);
    this.assertDecider(p, r);
    const mac = await this.mac(p.tenantId, r.content);
    await this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'memory.rejected', r, { proposedBy: r.proposedBy, ...mac });
      if (!(await this.d.store.remove(p.tenantId, id))) throw notFound();
    });
  }

  /**
   * Console summary: pending candidates of the scopes the caller manages and, for tenant admins, item counts per member
   * (never content). Neither a tenant admin nor a space owner: 403.
   */
  async summary(p: Principal): Promise<MemorySummaryView> {
    const admin = holdsTenantAdminRole(p);
    const owned = [...p.spaceRoles.keys()].filter((s) => ownsSpace(p, s));
    if (!admin && owned.length === 0) throw new DomainError('forbidden', '没有权限查看记忆概况', { publicCode: 'forbidden' });
    const counts = await this.d.store.summary(p.tenantId);
    if (admin) return { tenantCandidates: counts.tenantCandidates, spaceCandidates: counts.spaceCandidates, members: counts.members };
    return { spaceCandidates: counts.spaceCandidates.filter((s) => owned.includes(s.spaceId)), members: [] };
  }
}

function notFoundAfterWrite(): never {
  throw notFound();
}
