// Native kernel permission requests in personal instances (spec 040 AC10, ADR-0045 "内核权限请求"). The driver correlates
// and freezes the request; here: automatic rules (user experience, not a security boundary), the to-do card
// (`approvals.kind = 'kernel-permission'`, reported by the instance), a blocking wait bounded by the timeout and the
// turn's remaining time, conditional updates racing decision / expiry / abort, and audit — any audit failure rejects.
import type { KernelPermissionRequest } from '@guling/kernel-port';
import type { ApprovalRecord, ApprovalStore } from './approvals.ts';
import { directTransactor, type AuditSink, type Transactor } from './audit.ts';
import type { Clock } from './clock.ts';
import { systemClock } from './clock.ts';
import { DomainError } from './errors.ts';
import type { InstanceClass } from './personal-instances.ts';

export type PermissionDecision = 'allow-once' | 'reject';
export type PermissionRuleResult = { decision: 'ask' } | { decision: 'reject'; rule: 'not-personal' | 'plugin-manager' | 'unparseable' };

/** Bidi controls, C0 / C1 controls and zero-width characters are removed from what the card shows (security review L3). */
// eslint-disable-next-line no-control-regex -- the control characters are what this removes
const STRIP = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const FIELD_MAX = 400;
const TOTAL_MAX = 2000;
export const TRUNCATED = '（已截断）';

/** Automatic rules before the member (design 3.5). 9.5 adds the authoring branch. */
export function permissionRule(instanceClass: InstanceClass, request: Pick<KernelPermissionRequest, 'toolName' | 'input'>, tools: { pluginManager: readonly string[] }): PermissionRuleResult {
  if (instanceClass !== 'personal') return { decision: 'reject', rule: 'not-personal' };
  if (tools.pluginManager.includes(request.toolName)) return { decision: 'reject', rule: 'plugin-manager' };
  if (request.toolName === '' || request.input === null || typeof request.input !== 'object' || Array.isArray(request.input) || summarize(request.input) === undefined) return { decision: 'reject', rule: 'unparseable' };
  return { decision: 'ask' };
}

const clean = (s: string) => s.replace(STRIP, '');
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}${TRUNCATED}` : s);

/** Field-by-field summary of the frozen input: cleaned, each field ≤ 400 characters, total ≤ 2000, truncation marked. */
export function summarize(input: unknown): string | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const lines: string[] = [];
  try {
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      const text = typeof v === 'string' ? v : JSON.stringify(v) ?? '';
      lines.push(`${cut(clean(k), 64)}: ${cut(clean(text), FIELD_MAX)}`);
    }
  } catch {
    return undefined;
  }
  return cut(lines.join('\n'), TOTAL_MAX);
}

export interface PermissionTarget {
  tenantId: string;
  sessionId: string;
  spaceId: string;
  /** Member of the session row (only they may answer). */
  memberId: string;
  instanceClass: InstanceClass;
  /** Remaining turn time; the deadline is min(now + timeout, this). */
  turnDeadline?: Date;
}

interface Waiter {
  tenantId: string;
  resolve: (d: PermissionDecision) => void;
}

export class KernelPermissionService {
  private readonly store: ApprovalStore;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly clock: Clock;
  private readonly timeoutMs: number;
  private readonly maxPending: number;
  private readonly append: (tenantId: string, sessionId: string, type: string, payload: Record<string, unknown>) => Promise<unknown>;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly waiters = new Map<string, Waiter>();
  private readonly overdueSource: { overdue(limit: number): Promise<{ tenantId: string; id: string }[]> } | undefined;

  constructor(deps: {
    store: ApprovalStore;
    audit: AuditSink;
    tx?: Transactor;
    clock?: Clock;
    /** APPROVAL_TIMEOUT_KERNEL_PERMISSION_S (60–3600, default 600). */
    timeoutSeconds?: number;
    maxPendingPerSession?: number;
    /** Pending `kernel-permission` rows past their deadline, any tenant (`ops_kernel_permissions_overdue`). */
    overdueSource?: { overdue(limit: number): Promise<{ tenantId: string; id: string }[]> };
    /** Session event log append (`permission.requested`, `permission.decided`). */
    appendEvent: (tenantId: string, sessionId: string, type: string, payload: Record<string, unknown>) => Promise<unknown>;
    log?: (e: Record<string, unknown>) => void;
  }) {
    const t = deps.timeoutSeconds ?? 600;
    if (!Number.isInteger(t) || t < 60 || t > 3600) throw new Error('APPROVAL_TIMEOUT_KERNEL_PERMISSION_S must be 60–3600');
    this.store = deps.store;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
    this.clock = deps.clock ?? systemClock;
    this.timeoutMs = t * 1000;
    this.maxPending = deps.maxPendingPerSession ?? 20;
    this.append = deps.appendEvent;
    this.overdueSource = deps.overdueSource;
    this.log = deps.log ?? (() => undefined);
  }

  /** The driver's permission handler for one personal-instance session. Never throws: anything unexpected rejects. */
  async handle(target: PermissionTarget, request: KernelPermissionRequest, tools: { pluginManager: readonly string[] }, signal: AbortSignal): Promise<PermissionDecision> {
    const base = { sessionId: target.sessionId, toolName: request.toolName, inputSha256: request.inputSha256 };
    const rule = permissionRule(target.instanceClass, request, tools);
    if (rule.decision === 'reject') {
      await this.recordDecided(target.tenantId, 'system', { ...base, result: 'reject', by: `rule:${rule.rule}` }).catch(() => undefined);
      await this.append(target.tenantId, target.sessionId, 'permission.decided', { result: 'reject', by: `rule:${rule.rule}` }).catch(() => undefined);
      return 'reject';
    }
    if (signal.aborted) return 'reject';
    const now = this.clock.now();
    const deadline = new Date(Math.min(now.getTime() + this.timeoutMs, target.turnDeadline?.getTime() ?? Number.POSITIVE_INFINITY));
    if (deadline.getTime() <= now.getTime()) return 'reject';
    const summary = summarize(request.input)!;
    let approval: ApprovalRecord;
    try {
      approval = await this.tx.inTenant(target.tenantId, async () => {
        const inserted = await this.store.insert(
          { id: crypto.randomUUID(), tenantId: target.tenantId, sessionId: target.sessionId, spaceId: target.spaceId, memberId: target.memberId, kind: 'kernel-permission', title: cut(clean(request.toolName), 96), question: summary, options: ['允许一次', '拒绝'], expiresAt: deadline, kernelToolCallId: request.toolCallId, kernelInputSha256: Buffer.from(request.inputSha256, 'hex') },
          this.maxPending,
        );
        if (inserted === 'limit' || inserted === 'session-ended') throw new DomainError('conflict', inserted);
        await this.audit.record({ type: 'kernel.permission-requested', tenantId: target.tenantId, actor: 'system', target: inserted.id, after: { ...base, approvalId: inserted.id } });
        return inserted;
      });
    } catch (error) {
      this.log({ level: 'warn', event: 'kernel.permission-request-failed', tenantId: target.tenantId, sessionId: target.sessionId, error: String(error) });
      return 'reject';
    }
    await this.append(target.tenantId, target.sessionId, 'permission.requested', { approvalId: approval.id, toolName: approval.title, summary, reportedBy: 'instance', expiresAt: deadline.toISOString() }).catch(() => undefined);
    const decision = await new Promise<PermissionDecision>((resolve) => {
      const timer = setTimeout(() => void this.finish(target.tenantId, approval.id, 'expired', 'timeout'), Math.max(0, deadline.getTime() - this.clock.now().getTime()));
      timer.unref();
      const onAbort = () => void this.finish(target.tenantId, approval.id, 'cancelled', 'cancelled');
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.set(approval.id, {
        tenantId: target.tenantId,
        resolve: (d) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          this.waiters.delete(approval.id);
          resolve(d);
        },
      });
      if (signal.aborted) onAbort();
    });
    await this.append(target.tenantId, target.sessionId, 'permission.decided', { approvalId: approval.id, result: decision, by: decision === 'allow-once' ? 'member' : 'member-or-timeout' }).catch(() => undefined);
    return decision;
  }

  /** Timeout or abort: the same conditional update as a decision; whichever lands first wins. */
  private async finish(tenantId: string, id: string, status: 'expired' | 'cancelled', by: string): Promise<void> {
    const waiter = this.waiters.get(id);
    try {
      const r = await this.tx.inTenant(tenantId, async () => {
        const x = await this.store.resolve(tenantId, id, status, null, null, false);
        if (x !== undefined) await this.recordDecided(tenantId, 'system', { sessionId: x.sessionId, approvalId: id, toolName: x.title, inputSha256: x.kernelInputSha256?.toString('hex') ?? '', result: 'reject', by });
        return x;
      });
      if (r === undefined) {
        // Already resolved elsewhere. The member's decision resolves its own waiter right after its commit; anything else
        // (another resolver) would leave this waiter hanging (security review L1): answer from the row itself.
        const row = await this.store.get(tenantId, id).catch(() => undefined);
        if (row?.status === 'approved') waiter?.resolve('allow-once');
        else if (row?.status !== 'pending') waiter?.resolve('reject');
        return;
      }
    } catch (error) {
      this.log({ level: 'alert', event: 'kernel.permission-expire-failed', tenantId, approvalId: id, error: String(error) });
    }
    waiter?.resolve('reject');
  }

  /**
   * The member's answer (`POST /api/approvals/{id}/decision`, kind `kernel-permission`): only `allow-once` / `reject`, only
   * the session's member, only while pending and not expired. The update and its audit commit together; an audit failure
   * rolls back and the request is answered as a rejection (503 to the caller).
   */
  async decide(record: ApprovalRecord, memberId: string, action: string): Promise<ApprovalRecord> {
    if (record.kind !== 'kernel-permission') throw new DomainError('invalid', '不是内核权限请求');
    if (record.memberId !== memberId) throw new DomainError('not-found', '待办不存在');
    if (action !== 'allow-once' && action !== 'reject') throw new DomainError('invalid', '内核权限请求只能允许一次或拒绝');
    const status = action === 'allow-once' ? 'approved' : 'rejected';
    let resolved: ApprovalRecord | undefined;
    try {
      resolved = await this.tx.inTenant(record.tenantId, async () => {
        const r = await this.store.resolve(record.tenantId, record.id, status, memberId, null, true);
        if (r === undefined) return undefined;
        await this.recordDecided(record.tenantId, memberId, { sessionId: r.sessionId, approvalId: r.id, toolName: r.title, inputSha256: r.kernelInputSha256?.toString('hex') ?? '', result: action, by: 'member' });
        return r;
      });
    } catch (error) {
      // Audit (or update) failed: rolled back; the kernel gets a rejection now, the card expires as usual.
      this.log({ level: 'alert', event: 'kernel.permission-decision-audit-failed', tenantId: record.tenantId, approvalId: record.id, error: String(error) });
      this.waiters.get(record.id)?.resolve('reject');
      void this.finish(record.tenantId, record.id, 'cancelled', 'audit-failed');
      throw new DomainError('unavailable', '审计暂不可用，已按拒绝处理', { publicCode: 'audit-unavailable' });
    }
    if (resolved === undefined) throw new DomainError('conflict', record.expiresAt <= this.clock.now() ? '待办已超时' : '待办已被处理');
    this.waiters.get(record.id)?.resolve(action === 'allow-once' ? 'allow-once' : 'reject');
    return resolved;
  }

  /**
   * Security re-review N2: rows past their deadline whose waiter is gone (a previous server process, a lost timer) are
   * expired and audited here, at startup and every minute. Nothing goes to the session: the turn that asked has ended
   * with the process. A row whose waiter still lives is finished the same way, and its waiter answers `reject`.
   */
  async sweepOverdue(limit = 200): Promise<number> {
    if (this.overdueSource === undefined) return 0;
    let n = 0;
    for (const item of await this.overdueSource.overdue(limit)) {
      await this.finish(item.tenantId, item.id, 'expired', 'sweep');
      n++;
    }
    return n;
  }

  /** Pending waits (tests, shutdown). */
  pendingCount(): number {
    return this.waiters.size;
  }

  private async recordDecided(tenantId: string, actor: string, after: Record<string, unknown>): Promise<void> {
    await this.audit.record({ type: 'kernel.permission-decided', tenantId, actor, target: String(after.approvalId ?? after.sessionId), after });
  }
}
