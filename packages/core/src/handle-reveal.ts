// Handle reveal (spec 023, ADR-0028): the session owner sees the real identifier behind a handle the session was disclosed
// under the owner's current permissions. Runs in the data plane only; the plaintext lives in this call's locals and the
// response; audit before return, fail closed everywhere. Never called by the kernel or the model (no bus tool, no event).
import { HANDLE_PATTERN, type HashFn } from '@guling/crypto';
import { ACCESS_POLICY, ruleReveal as defaultRuleReveal } from './access-policy.ts';
import { systemClock, type Clock } from './clock.ts';
import type { AuditSink } from './audit.ts';
import { breakGlassCapOf, spaceConfigOf } from './console.ts';
import { dataAllowlist, dataPostChecks, dataPreChecks } from './data-plugins/gateway.ts';
import { effectiveRoles, type DataToolDescriptor } from './data-plugins/confirmation.ts';
import type { DisclosureRow, HandleService, HandleStore } from './entity-handles.ts';
import type { RevealAnomaly, RevealLimiter } from './handle-reveal-limits.ts';
import { PERSONAL_MAX_LEVEL } from './personal-instances.ts';
import { decisionProblemFor, policyInputFor, type PolicyBasis } from './tool-bus.ts';
import { DATA_LEVELS, rulePdp, type Decision, type Pdp, type ToolDescriptor } from './tool-policy.ts';

export const HIDE_AFTER_SECONDS = 120;
export const MAX_SESSION_HANDLES = 20;
export const MAX_APPROVAL_HANDLES = 10;
const WINDOW_MS = 30 * 60_000;

export type RevealReason = 'not-disclosed' | 'not-permitted' | 'scope-narrowed' | 'unavailable';
export interface RevealItem {
  param?: string;
  handle: string;
  status: 'revealed' | 'withheld';
  entityType?: string;
  value?: string;
  reason?: RevealReason;
}
export interface RevealResult {
  results: RevealItem[];
  hideAfterSeconds: number;
}

export type RevealErrorCode = 'invalid' | 'not-found' | 'reveal-purpose' | 'reveal-forbidden' | 'approval-not-pending' | 'rate-limited' | 'unavailable';
export class RevealError extends Error {
  readonly code: RevealErrorCode;
  readonly retryAfter: number | undefined;
  constructor(code: RevealErrorCode, retryAfter?: number) {
    super(code);
    this.name = 'RevealError';
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

/** The session, member and space as they are now (database time), located by (member, session); never by kernel credential. */
export interface RevealContext {
  sessionMemberId: string;
  spaceId: string;
  /** Member, space and tenant active and the member can enter the space now (membership or an effective grant). */
  active: boolean;
  /** Non-null when the session is a child (executor or any child); unknown counts as a child (the source decides). */
  parentSessionId: string | null;
  /** Security review L2: positive evidence of a root session — at least one credential was issued and none with a parent. */
  rootEvidence: boolean;
  sessionKind: string | null;
  presetKind: string | null;
  instanceClass: string | null;
  instanceTrial: boolean | null;
  /** Spec 035 evaluation flag; null (unknown) counts as an evaluation instance. */
  evaluation: boolean | null;
  purpose: string;
  /** Effective roles (member ∪ effective grant). */
  roles: readonly string[];
  /** The space config as stored. */
  config: Record<string, unknown>;
  presetTools: readonly string[] | null;
  regularMember: boolean;
  grantId: string | null;
  breakGlass: { id: string; minutes: number; elapsedSeconds: number } | null;
  /** Personal instance sessions: the latest turn start (ms), or null. */
  turnStartedAt: number | null;
}

export interface RevealContextSource {
  /** undefined when there is no such session in the tenant. */
  load(tenantId: string, memberId: string, sessionId: string): Promise<RevealContext | undefined>;
}

export interface PendingWrite {
  sessionId: string;
  createdAt: number;
  connector: string;
  tool: string;
  args: Record<string, unknown>;
}
export interface PendingWriteSource {
  /** The member's own write to-do and its stored (decrypted) arguments; `not-pending` when not pending or expired. */
  load(tenantId: string, memberId: string, approvalId: string): Promise<PendingWrite | 'not-found' | 'not-pending'>;
}

export interface HumanTurnSource {
  /** Latest `user.message` event time (ms) of the session, optionally at or before `before`; types and times only. */
  lastUserMessageAt(tenantId: string, sessionId: string, before?: number): Promise<number | undefined>;
}

/** Spec 023 AC15: a data tool as it is now for this session's mount (undefined when the mount or tool is gone). */
export interface RevealDataToolSource {
  now(tenantId: string, sessionId: string, mountId: string, tool: string): Promise<{ descriptor: DataToolDescriptor; ceilingRoles: string[] | null; roles: string[] | null; refusal: string | null } | undefined>;
}

/** The current catalog (connector tools and plugin tools of the space), by connector and connector-internal tool name. */
export type RevealToolLookup = (tenantId: string, spaceId: string, connector: string, tool: string) => ToolDescriptor | undefined;

/**
 * AC16 allowlist (review revision): root sessions of a personal instance or of a production space instance (not a trial,
 * not an evaluation); standard session kind, not a preset draft trial. Anything missing or unknown is false.
 */
export function revealAllowed(ctx: Pick<RevealContext, 'parentSessionId' | 'rootEvidence' | 'sessionKind' | 'presetKind' | 'instanceClass' | 'instanceTrial' | 'evaluation'>): boolean {
  if (ctx.rootEvidence !== true || ctx.parentSessionId !== null || ctx.sessionKind !== 'standard' || ctx.presetKind === 'draft') return false;
  if (ctx.instanceClass === 'personal') return ctx.instanceTrial === false;
  return ctx.instanceClass === 'space' && ctx.instanceTrial === false && ctx.evaluation === false;
}

/**
 * Spec 023 AC7 (security review L1): the session-path token's `hs` claim — the suite hash (SHA-256 / SM3) of the sorted
 * handle list joined by newlines, hex. Computed by the server, recomputed by the data plane from the request body.
 */
export const handleListDigest = (hash: HashFn, handles: readonly string[]): string => hash.hex(handles.toSorted().join('\n'));

const DATA_TOOL = /^dp\.([a-z2-7]{16})\.([A-Za-z0-9_-]{1,64})$/;
const rank = (l: unknown) => (DATA_LEVELS as readonly unknown[]).indexOf(l);
const typeOf = (namespace: string) => namespace.slice(namespace.indexOf(':') + 1);

interface Judged {
  ok: boolean;
  reason?: 'not-permitted' | 'scope-narrowed';
  /** The decision scope of the passing row; break-glass id when a `space` row passed because of break-glass. */
  scope?: 'own' | 'space';
  breakGlassId?: string;
  /** Identifier entity types the passing row's tool declares (the namespace type must be one of them). */
  types?: Set<string>;
  connector?: string;
}

export class RevealService {
  private readonly contexts: RevealContextSource;
  private readonly writes: PendingWriteSource;
  private readonly store: Required<Pick<HandleStore, 'disclosures'>>;
  private readonly handles: Pick<HandleService, 'reveal'>;
  private readonly tools: RevealToolLookup;
  private readonly dataTools: RevealDataToolSource | undefined;
  private readonly humanTurns: HumanTurnSource;
  private readonly limiter: RevealLimiter;
  private readonly audit: AuditSink;
  private readonly pdp: Pdp;
  private readonly reveal: (purpose: string) => 'identifiers' | 'none';
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly clock: Clock;

  constructor(deps: {
    contexts: RevealContextSource;
    writes: PendingWriteSource;
    store: Required<Pick<HandleStore, 'disclosures'>>;
    handles: Pick<HandleService, 'reveal'>;
    tools: RevealToolLookup;
    dataTools?: RevealDataToolSource;
    humanTurns: HumanTurnSource;
    limiter: RevealLimiter;
    audit: AuditSink;
    pdp?: Pdp;
    ruleReveal?: (purpose: string) => 'identifiers' | 'none';
    log?: (e: Record<string, unknown>) => void;
    clock?: Clock;
  }) {
    this.contexts = deps.contexts;
    this.writes = deps.writes;
    this.store = deps.store;
    this.handles = deps.handles;
    this.tools = deps.tools;
    this.dataTools = deps.dataTools;
    this.humanTurns = deps.humanTurns;
    this.limiter = deps.limiter;
    this.audit = deps.audit;
    this.pdp = deps.pdp ?? rulePdp;
    this.reveal = deps.ruleReveal ?? defaultRuleReveal;
    this.log = deps.log ?? (() => undefined);
    this.clock = deps.clock ?? systemClock;
  }

  private now(): number {
    return this.clock.now().getTime();
  }

  /** `POST /api/sessions/{id}/handle-reveals` (AC3). */
  async inSession(input: { tenantId: string; memberId: string; sessionId: string; handles: readonly string[] }): Promise<RevealResult> {
    const handles = input.handles;
    if (!Array.isArray(handles) || handles.length < 1 || handles.length > MAX_SESSION_HANDLES || new Set(handles).size !== handles.length || !handles.every((h) => typeof h === 'string' && HANDLE_PATTERN.test(h))) throw new RevealError('invalid');
    return this.guarded(input.tenantId, input.memberId, input.sessionId, async () => {
      const ctx = await this.verified(input.tenantId, input.memberId, input.sessionId, { path: 'session', count: handles.length });
      const rows = await this.store.disclosures(input.tenantId, input.sessionId, [...handles]);
      const outcome = await this.judgeAndOpen(input.tenantId, input.memberId, input.sessionId, ctx, handles.map((h) => ({ handle: h })), rows, undefined);
      await this.signal(input.tenantId, input.memberId, input.sessionId, ctx, undefined);
      return this.finish(input.tenantId, input.memberId, input.sessionId, ctx, outcome, { path: 'session' });
    });
  }

  /** `POST /api/approvals/{id}/handle-reveals` (AC4): handles taken by the data plane from the stored write arguments. */
  async forApproval(input: { tenantId: string; memberId: string; approvalId: string }): Promise<RevealResult> {
    let w: PendingWrite | 'not-found' | 'not-pending';
    try {
      w = await this.writes.load(input.tenantId, input.memberId, input.approvalId);
    } catch {
      throw new RevealError('unavailable');
    }
    if (w === 'not-found' || w === 'not-pending') {
      const code = w === 'not-found' ? 'not-found' : 'approval-not-pending';
      await this.denied(input.tenantId, input.memberId, input.approvalId, { path: 'todo', approvalId: input.approvalId, reason: code, count: 0 });
      throw new RevealError(code);
    }
    const write = w;
    return this.guarded(input.tenantId, input.memberId, write.sessionId, async () => {
      const ctx = await this.verified(input.tenantId, input.memberId, write.sessionId, { path: 'todo', approvalId: input.approvalId, count: 0 });
      const wt = this.tools(input.tenantId, ctx.spaceId, write.connector, write.tool);
      const params = Object.entries(wt?.handleParams ?? {})
        .filter(([p]) => Object.hasOwn(write.args, p) && typeof write.args[p] === 'string' && HANDLE_PATTERN.test(write.args[p] as string))
        .slice(0, MAX_APPROVAL_HANDLES);
      const items = params.map(([param, type]) => ({ param, handle: write.args[param] as string, type }));
      let outcome: Outcome;
      // The write tool's own re-check: anything but needs_approval now (the pre-execution re-check would fail) withholds all.
      if (wt === undefined || this.decide(ctx, wt, true).decision !== 'needs_approval') {
        outcome = { results: items.map((i) => ({ param: i.param, handle: i.handle, status: 'withheld', reason: 'not-permitted' })), scope: undefined, breakGlassId: undefined };
      } else {
        // M4: disclosures first, only rows of the write tool's connector; no mapping is read for an undisclosed handle.
        const rows = (await this.store.disclosures(input.tenantId, write.sessionId, items.map((i) => i.handle))).filter((r) => r.connector === write.connector);
        outcome = await this.judgeAndOpen(input.tenantId, input.memberId, write.sessionId, ctx, items, rows, write.connector);
      }
      await this.signal(input.tenantId, input.memberId, write.sessionId, ctx, write.createdAt);
      return this.finish(input.tenantId, input.memberId, write.sessionId, ctx, outcome, { path: 'todo', approvalId: input.approvalId });
    });
  }

  /** Any port failure (not a RevealError) is `unavailable`; nothing is returned. */
  private async guarded(tenantId: string, memberId: string, target: string, fn: () => Promise<RevealResult>): Promise<RevealResult> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof RevealError) throw error;
      this.log({ level: 'alert', event: 'handle.reveal-failed', tenantId, memberId, target, error: error instanceof Error ? error.name : 'unknown' });
      throw new RevealError('unavailable');
    }
  }

  /** AC3 items 1–3 and AC16, then the request rate (only for a verified identity, M3). */
  private async verified(tenantId: string, memberId: string, sessionId: string, base: { path: 'session' | 'todo'; approvalId?: string; count: number }): Promise<RevealContext> {
    const ctx = await this.contexts.load(tenantId, memberId, sessionId);
    const deny = async (reason: string, code: RevealErrorCode): Promise<never> => {
      await this.denied(tenantId, memberId, sessionId, { ...base, reason });
      throw new RevealError(code);
    };
    if (ctx === undefined || ctx.sessionMemberId !== memberId) return deny('not-found', 'not-found');
    if (!revealAllowed(ctx)) return deny('instance-not-allowed', 'reveal-forbidden');
    if (!ctx.active) return deny('reveal-forbidden', 'reveal-forbidden');
    if (this.reveal(ctx.purpose) !== 'identifiers') return deny('reveal-purpose', 'reveal-purpose');
    const r = this.limiter.request(tenantId, memberId);
    if (!r.ok) {
      await this.limitHit(tenantId, memberId, sessionId, r.budget);
      throw new RevealError('rate-limited', r.retryAfter);
    }
    return ctx;
  }

  private basisOf(ctx: RevealContext): PolicyBasis {
    const config = spaceConfigOf(ctx.config);
    return {
      spaceRoles: ctx.roles,
      toolAllowlist: config.toolAllowlist,
      purpose: ctx.purpose,
      defaultScope: String(config.defaultScope),
      breakGlassCap: breakGlassCapOf(ctx.config),
      regularMember: ctx.regularMember,
      grantId: ctx.grantId,
      breakGlassId: ctx.breakGlass?.id ?? null,
      breakGlassMinutes: ctx.breakGlass?.minutes ?? null,
      breakGlassElapsedSeconds: ctx.breakGlass?.elapsedSeconds ?? null,
    };
  }

  /** The PDP with the tool bus's input assembly and output validation; an invalid output fails the whole request. */
  private decide(ctx: RevealContext, tool: ToolDescriptor, identifyingArgs: boolean, basis: PolicyBasis = this.basisOf(ctx)): Decision {
    const d = this.pdp(policyInputFor(basis, tool, false, identifyingArgs));
    const problem = decisionProblemFor(basis, tool, d, false);
    if (problem !== undefined) {
      this.log({ level: 'alert', event: 'handle.reveal-pdp-invalid', tool: tool.name, problem });
      throw new Error('pdp output invalid');
    }
    if (ctx.instanceClass === 'personal' && rank(d.allowedLevel) > rank(PERSONAL_MAX_LEVEL)) return { ...d, allowedLevel: PERSONAL_MAX_LEVEL };
    return d;
  }

  /** AC3 item 5 for one disclosure row (connector or data tool); `space` rows need a current `space` scope. */
  private async judgeRow(tenantId: string, sessionId: string, ctx: RevealContext, row: DisclosureRow): Promise<Judged> {
    const data = DATA_TOOL.exec(row.tool);
    let tool: ToolDescriptor | undefined;
    let basis = this.basisOf(ctx);
    if (data !== null) {
      // AC15: the install, the confirmed and signature-matching catalog row, the mount, roles, purpose, preset and level.
      if (this.dataTools === undefined) return { ok: false, reason: 'not-permitted' };
      const now = await this.dataTools.now(tenantId, sessionId, data[1]!, data[2]!);
      if (now === undefined || now.refusal !== null || now.descriptor.connector !== row.connector || now.descriptor.name !== row.tool) return { ok: false, reason: 'not-permitted' };
      const t = now.descriptor;
      if (dataPreChecks(t, { effectiveRoles: effectiveRoles(now.ceilingRoles, now.roles), callerRoles: ctx.roles, purpose: ctx.purpose }) !== undefined) return { ok: false, reason: 'not-permitted' };
      basis = { ...basis, toolAllowlist: dataAllowlist(basis.toolAllowlist, ctx.roles, t) };
      const d = this.decide(ctx, t, row.identifyingArgs, basis);
      if (!(d.decision === 'allow' || d.decision === 'redact') || rank(d.allowedLevel) < rank('L2') || dataPostChecks(t, d, ctx.presetTools) !== undefined) return { ok: false, reason: 'not-permitted' };
      tool = t;
      return this.scopeOf(ctx, row, d, tool);
    }
    tool = this.tools(tenantId, ctx.spaceId, row.connector, row.tool);
    if (tool === undefined || tool.connector !== row.connector || tool.kind !== 'read') return { ok: false, reason: 'not-permitted' };
    const d = this.decide(ctx, tool, row.identifyingArgs, basis);
    if (!(d.decision === 'allow' || d.decision === 'redact') || rank(d.allowedLevel) < rank('L2')) return { ok: false, reason: 'not-permitted' };
    return this.scopeOf(ctx, row, d, tool);
  }

  private scopeOf(ctx: RevealContext, row: DisclosureRow, d: Decision, tool: ToolDescriptor): Judged {
    const types = new Set(Object.values(tool.identifiers ?? {}));
    if (types.size === 0) return { ok: false, reason: 'not-permitted' };
    if (row.scope === 'space' && d.scope !== 'space') return { ok: false, reason: 'scope-narrowed' };
    return { ok: true, scope: d.scope, types, connector: row.connector, ...(row.scope === 'space' && d.scopeRaised && ctx.breakGlass !== null ? { breakGlassId: ctx.breakGlass.id } : {}) };
  }

  /** AC3 items 4–6 / AC4 steps 5–7: disclosure, re-judgement, budget, then the mappings of the passing handles only. */
  private async judgeAndOpen(tenantId: string, memberId: string, sessionId: string, ctx: RevealContext, items: { handle: string; param?: string; type?: string }[], rows: DisclosureRow[], writeConnector: string | undefined): Promise<Outcome> {
    const byHandle = new Map<string, DisclosureRow[]>();
    for (const r of rows) byHandle.set(r.handle, [...(byHandle.get(r.handle) ?? []), r]);
    const verdicts = new Map<string, Judged[]>();
    const results = new Map<string, RevealItem>();
    for (const it of items) {
      const own = byHandle.get(it.handle) ?? [];
      if (own.length === 0) {
        results.set(it.handle, { ...(it.param === undefined ? {} : { param: it.param }), handle: it.handle, status: 'withheld', reason: 'not-disclosed' });
        continue;
      }
      const judged: Judged[] = [];
      for (const row of own) judged.push(await this.judgeRow(tenantId, sessionId, ctx, row));
      const passing = judged.filter((j) => j.ok);
      if (passing.length === 0) {
        const reason = judged.some((j) => j.reason === 'scope-narrowed') ? 'scope-narrowed' : 'not-permitted';
        results.set(it.handle, { ...(it.param === undefined ? {} : { param: it.param }), handle: it.handle, status: 'withheld', reason });
        continue;
      }
      verdicts.set(it.handle, passing);
    }
    const passingHandles = [...verdicts.keys()];
    if (passingHandles.length > 0) {
      const budget = await this.limiter.reveal(tenantId, memberId, passingHandles);
      if (!budget.ok) {
        await this.limitHit(tenantId, memberId, sessionId, budget.budget);
        throw new RevealError('rate-limited', budget.retryAfter);
      }
    }
    const opened = passingHandles.length > 0 ? await this.handles.reveal(tenantId, passingHandles) : new Map();
    let scope: 'own' | 'space' | undefined;
    let breakGlassId: string | undefined;
    for (const it of items) {
      const passing = verdicts.get(it.handle);
      if (passing === undefined) continue;
      const base = { ...(it.param === undefined ? {} : { param: it.param }), handle: it.handle };
      const m = opened.get(it.handle);
      if (m === undefined || m === 'missing') {
        // A disclosed handle without a mapping, or (write path) a missing mapping: same code as undisclosed (M4).
        results.set(it.handle, { ...base, status: 'withheld', reason: writeConnector !== undefined ? 'not-disclosed' : 'unavailable' });
        continue;
      }
      if (m === 'unavailable') {
        results.set(it.handle, { ...base, status: 'withheld', reason: 'unavailable' });
        continue;
      }
      const sep = m.namespace.indexOf(':');
      const nsConnector = m.namespace.slice(0, sep);
      const type = typeOf(m.namespace);
      const match = passing.find((j) => j.connector === nsConnector && j.types!.has(type));
      // Write path (what you see is what runs): namespace exactly `<write connector>:<declared type>`, else not-disclosed.
      if (writeConnector !== undefined && (nsConnector !== writeConnector || type !== it.type)) {
        results.set(it.handle, { ...base, status: 'withheld', reason: 'not-disclosed' });
        continue;
      }
      if (match === undefined) {
        results.set(it.handle, { ...base, status: 'withheld', reason: 'not-permitted' });
        continue;
      }
      if (Buffer.byteLength(m.value, 'utf8') > 1024) {
        results.set(it.handle, { ...base, status: 'withheld', reason: 'unavailable' });
        continue;
      }
      results.set(it.handle, { ...base, status: 'revealed', entityType: type, value: m.value });
      if (scope !== 'space') scope = match.scope;
      breakGlassId ??= match.breakGlassId;
    }
    return { results: items.map((it) => results.get(it.handle)!), scope, breakGlassId };
  }

  /** AC9 no-human-turn (H2): a signal only, never a control. */
  private async signal(tenantId: string, memberId: string, sessionId: string, ctx: RevealContext, todoCreatedAt: number | undefined): Promise<void> {
    let missing: boolean;
    try {
      if (ctx.instanceClass === 'personal') {
        // AC16: personal sessions use the turn record (written by the server; still only a signal).
        const at = ctx.turnStartedAt;
        missing = todoCreatedAt === undefined ? at === null || at < this.now() - WINDOW_MS : at === null || at > todoCreatedAt || at < todoCreatedAt - WINDOW_MS;
      } else {
        const at = await this.humanTurns.lastUserMessageAt(tenantId, sessionId, todoCreatedAt);
        missing = todoCreatedAt === undefined ? at === undefined || at < this.now() - WINDOW_MS : at === undefined || at < todoCreatedAt - WINDOW_MS;
      }
    } catch {
      missing = true;
    }
    if (missing) await this.anomaly(tenantId, memberId, sessionId, 'no-human-turn');
  }

  private async finish(tenantId: string, memberId: string, sessionId: string, ctx: RevealContext, outcome: Outcome, base: { path: 'session' | 'todo'; approvalId?: string }): Promise<RevealResult> {
    const revealed = outcome.results.filter((r) => r.status === 'revealed').map((r) => r.handle);
    const withheld = outcome.results.filter((r) => r.status === 'withheld').map((r) => ({ handle: r.handle, reason: r.reason! }));
    const basis = this.basisOf(ctx);
    // AC8: one row per request (all withheld too), handles and reason codes only; a failure discards every value.
    try {
      await this.audit.record({
        type: 'handle.revealed', tenantId, actor: memberId, target: sessionId,
        after: {
          path: base.path, ...(base.approvalId === undefined ? {} : { approvalId: base.approvalId }), purpose: ctx.purpose, policy: ACCESS_POLICY.version,
          scope: outcome.scope ?? basis.defaultScope, ...(ctx.grantId !== null ? { grantId: ctx.grantId } : {}), ...(outcome.breakGlassId !== undefined ? { breakGlassId: outcome.breakGlassId } : {}),
          revealed, withheld,
        },
      });
    } catch {
      this.log({ level: 'alert', event: 'audit.write-failed', type: 'handle.revealed', tenantId });
      throw new RevealError('unavailable');
    }
    for (const kind of this.limiter.observe(tenantId, memberId, withheld.length)) await this.anomaly(tenantId, memberId, sessionId, kind, false);
    return { results: outcome.results, hideAfterSeconds: HIDE_AFTER_SECONDS };
  }

  private async denied(tenantId: string, memberId: string, target: string, after: Record<string, unknown>): Promise<void> {
    try {
      await this.audit.record({ type: 'handle.reveal-denied', tenantId, actor: memberId, target, after });
    } catch {
      this.log({ level: 'alert', event: 'audit.write-failed', type: 'handle.reveal-denied', tenantId });
    }
  }

  private async limitHit(tenantId: string, memberId: string, target: string, budget: string): Promise<void> {
    // Design "限流": a full per-tenant bucket map is its own alert (refuses new keys, never evicts).
    this.log({ level: 'alert', event: budget === 'bucket-full' ? 'handle.reveal-bucket-full' : 'handle.reveal-limit-hit', tenantId, memberId, budget });
    if (!this.limiter.shouldAlert(`limit:${budget}`, tenantId, memberId, 600)) return;
    try {
      await this.audit.record({ type: 'handle.reveal-limit-hit', tenantId, actor: memberId, target, after: { budget, window: budget === 'member-day' ? '24h' : budget === 'request-rate' || budget === 'bucket-full' ? 'rate' : '1h' } });
    } catch {
      this.log({ level: 'alert', event: 'audit.write-failed', type: 'handle.reveal-limit-hit', tenantId });
    }
  }

  private async anomaly(tenantId: string, memberId: string, sessionId: string, kind: RevealAnomaly, dedupe = true): Promise<void> {
    if (dedupe && !this.limiter.shouldAlert(kind, tenantId, memberId)) return;
    this.log({ level: 'alert', event: 'handle.reveal-anomaly', tenantId, memberId, kind });
    try {
      await this.audit.record({ type: 'handle.reveal-anomaly', tenantId, actor: kind === 'tenant-volume' ? 'system' : memberId, target: kind === 'tenant-volume' ? tenantId : sessionId, after: { kind, window: kind === 'tenant-volume' ? '1h' : kind === 'no-human-turn' ? '30m' : '10m' } });
    } catch {
      this.log({ level: 'alert', event: 'audit.write-failed', type: 'handle.reveal-anomaly', tenantId });
    }
  }
}

interface Outcome {
  results: RevealItem[];
  scope: 'own' | 'space' | undefined;
  breakGlassId: string | undefined;
}
