// Spec 056 package D (module 8): evaluation sets per space and their runs. A run opens, as its initiator, one new session per
// case in the set's space through the existing session service (no new egress path: the session's model gateway route is
// the space's), sends the case's prompt, waits for the turn to end, judges the last assistant reply by the case's rules and
// records the result with a reply excerpt. One run per tenant at a time; 120 s per case; the sessions are closed afterwards.
// Managing sets and reading runs: the tenant administrator (every space) and the space owner (their own spaces).
import { directTransactor, type AuditSink, type Transactor } from '../audit.ts';
import { holdsTenantAdminRole, ownsSpace, type Principal } from '../authz.ts';
import { systemClock, type Clock } from '../clock.ts';
import { DomainError } from '../errors.ts';
import type { Purpose } from '../sessions.ts';
import { assertNoSensitive, compareResults, excerpt, judge, normaliseCases, type CaseChange, type EvalCase, type EvalCaseInput, type FailureReason, type TurnFailure } from './rules.ts';

export interface EvalSetRecord {
  id: string;
  tenantId: string;
  spaceId: string;
  name: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  caseCount: number;
}

export type EvalRunStatus = 'running' | 'completed' | 'failed';

export interface EvalRunRecord {
  id: string;
  tenantId: string;
  setId: string;
  spaceId: string;
  startedBy: string;
  targetPreset: string | null;
  purpose: Purpose;
  model: string | null;
  status: EvalRunStatus;
  total: number;
  done: number;
  passed: number;
  failureCode: string | null;
  startedAt: Date;
  finishedAt: Date | null;
}

export interface EvalResultRecord {
  caseId: string;
  position: number;
  passed: boolean;
  reasons: FailureReason[];
  replyExcerpt: string;
  sessionId: string | null;
  durationMs: number | null;
}

export interface EvaluationStore {
  listSets(tenantId: string, spaceId: string): Promise<EvalSetRecord[]>;
  getSet(tenantId: string, setId: string): Promise<EvalSetRecord | undefined>;
  cases(tenantId: string, setId: string): Promise<EvalCase[]>;
  createSet(tenantId: string, input: { spaceId: string; name: string; createdBy: string; cases: Omit<EvalCase, 'id'>[] }): Promise<EvalSetRecord>;
  /** Replaces name and cases: cases with an id are updated in place, others inserted, the rest deleted. */
  updateSet(tenantId: string, setId: string, input: { name: string; cases: (Omit<EvalCase, 'id'> & { id?: string })[] }): Promise<void>;
  deleteSet(tenantId: string, setId: string): Promise<boolean>;
  /** Inserts a `running` run; undefined when the tenant already has one (unique index on running runs). */
  insertRun(tenantId: string, run: Pick<EvalRunRecord, 'setId' | 'spaceId' | 'startedBy' | 'targetPreset' | 'purpose' | 'total'>): Promise<EvalRunRecord | undefined>;
  runningRun(tenantId: string): Promise<EvalRunRecord | undefined>;
  getRun(tenantId: string, runId: string): Promise<EvalRunRecord | undefined>;
  listRuns(tenantId: string, setId: string, limit: number): Promise<EvalRunRecord[]>;
  /** The newest completed run of the set started before `before` (the comparison baseline). */
  previousCompleted(tenantId: string, setId: string, before: Date, excludeRunId: string): Promise<EvalRunRecord | undefined>;
  results(tenantId: string, runId: string): Promise<EvalResultRecord[]>;
  /** Writes one result and the run's counters (done, passed) and model. */
  putResult(tenantId: string, runId: string, result: EvalResultRecord, counters: { done: number; passed: number; model: string | null }): Promise<void>;
  finishRun(tenantId: string, runId: string, status: 'completed' | 'failed', failureCode: string | null): Promise<void>;
  /** Spec 056 P1: the sessions recorded for the member's runs (newest first, at most `limit`). */
  evalSessionIds(tenantId: string, memberId: string, limit: number): Promise<string[]>;
}

/** How a run talks to the session service (server adapter: eval-runner.ts). */
export interface EvalSessionPort {
  /** Opens a new session as the principal in the space (the session service checks access, models and egress). */
  open(p: Principal, input: { spaceId: string; purpose: Purpose; preset?: string }): Promise<{ sessionId: string; model: string | null }>;
  /** Sends the prompt and waits for the turn: the final assistant reply, or how the turn ended without one. */
  ask(p: Principal, sessionId: string, prompt: string, timeoutMs: number): Promise<{ reply: string } | { failure: TurnFailure }>;
  /** Closes the session (best effort). */
  close(p: Principal, sessionId: string): Promise<void>;
}

export interface EvaluationDeps {
  store: EvaluationStore;
  audit: AuditSink;
  tx?: Transactor;
  sessions: EvalSessionPort;
  spaceOf(tenantId: string, spaceId: string): Promise<{ id: string; status: string } | undefined>;
  /** Whether the initiator may open sessions in the space (eval sessions run as them). */
  canEnterSpace(p: Principal, spaceId: string): Promise<boolean>;
  clock?: Clock;
  /** Spec 056: 120 s per case. */
  caseTimeoutMs?: number;
  log?: (e: Record<string, unknown>) => void;
}

export interface EvalResultView extends EvalResultRecord {
  /** The case's current prompt (absent when the case was deleted since). */
  prompt?: string;
  change: CaseChange;
}

export interface EvalRunView {
  run: EvalRunRecord;
  results: EvalResultView[];
  previousRunId: string | null;
  newFailures: number;
  newPasses: number;
}

const PRESET = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const PURPOSES: readonly Purpose[] = ['clinical', 'qc_audit', 'research'];
const notFound = (what: string) => new DomainError('not-found', `${what}不存在`, { publicCode: 'not-found' });
const forbidden = () => new DomainError('forbidden', '只有租户管理员或该空间负责人可以管理评测', { publicCode: 'forbidden' });
const auditFailed = () => new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable' });
const busy = () => new DomainError('conflict', '本租户已有评测在运行，请等它结束后再试', { publicCode: 'eval-busy' });

export const canManageSpace = (p: Principal, spaceId: string): boolean => holdsTenantAdminRole(p) || ownsSpace(p, spaceId);
/** The spaces whose evaluation and feedback the caller manages: every space for the tenant admin ('all'), else owned ones. */
export const managedSpaces = (p: Principal): 'all' | string[] => (holdsTenantAdminRole(p) ? 'all' : [...p.spaceRoles.keys()].filter((id) => ownsSpace(p, id)));

export class EvaluationService {
  private readonly d: EvaluationDeps;
  private readonly tx: Transactor;
  private readonly clock: Clock;
  private readonly log: (e: Record<string, unknown>) => void;
  /** Runs executing in this process (a `running` row outside it was cut off by a restart). */
  private readonly active = new Map<string, { setId: string; job: Promise<void> }>();
  /** Sessions of runs executing here whose result is not recorded yet (so they are hidden from the list right away). */
  private readonly openSessions = new Set<string>();

  constructor(deps: EvaluationDeps) {
    this.d = deps;
    this.tx = deps.tx ?? directTransactor;
    this.clock = deps.clock ?? systemClock;
    this.log = deps.log ?? (() => undefined);
  }

  private async record(p: Principal, type: string, target: string, after: Record<string, unknown>): Promise<void> {
    try {
      await this.d.audit.record({ type, tenantId: p.tenantId, actor: p.memberId, target, after });
    } catch {
      throw auditFailed();
    }
  }

  private async assertSpace(p: Principal, spaceId: string): Promise<void> {
    if (!canManageSpace(p, spaceId)) throw forbidden();
    const space = await this.d.spaceOf(p.tenantId, spaceId);
    if (space === undefined) throw notFound('空间');
  }

  /** A set the caller manages; another space's set is a 404 (its existence is not disclosed). */
  private async managedSet(p: Principal, setId: string): Promise<EvalSetRecord> {
    const set = await this.d.store.getSet(p.tenantId, setId);
    if (set === undefined || !canManageSpace(p, set.spaceId)) throw notFound('评测集');
    return set;
  }

  async listSets(p: Principal, spaceId: string): Promise<EvalSetRecord[]> {
    await this.assertSpace(p, spaceId);
    return this.d.store.listSets(p.tenantId, spaceId);
  }

  async getSet(p: Principal, setId: string): Promise<{ set: EvalSetRecord; cases: EvalCase[] }> {
    const set = await this.managedSet(p, setId);
    return { set, cases: await this.d.store.cases(p.tenantId, setId) };
  }

  private static name(name: string): string {
    const n = name.trim();
    if (n === '' || n.length > 100) throw new DomainError('invalid', '评测集名称应为 1–100 个字符', { publicCode: 'invalid' });
    assertNoSensitive(n);
    return n;
  }

  async createSet(p: Principal, spaceId: string, input: { name: string; cases: EvalCaseInput[] }): Promise<{ set: EvalSetRecord; cases: EvalCase[] }> {
    await this.assertSpace(p, spaceId);
    const name = EvaluationService.name(input.name);
    if (input.cases.some((c) => c.id !== undefined)) throw new DomainError('invalid', '新评测集的用例不能带 id', { publicCode: 'invalid' });
    const cases = normaliseCases(input.cases).map(({ id: _id, ...c }) => c);
    const set = await this.tx.inTenant(p.tenantId, async () => {
      const created = await this.d.store.createSet(p.tenantId, { spaceId, name, createdBy: p.memberId, cases });
      await this.record(p, 'eval.set-created', created.id, { setId: created.id, spaceId, cases: cases.length });
      return created;
    });
    return { set, cases: await this.d.store.cases(p.tenantId, set.id) };
  }

  async updateSet(p: Principal, setId: string, input: { name: string; cases: EvalCaseInput[] }): Promise<{ set: EvalSetRecord; cases: EvalCase[] }> {
    const set = await this.managedSet(p, setId);
    const name = EvaluationService.name(input.name);
    const cases = normaliseCases(input.cases);
    const existing = new Set((await this.d.store.cases(p.tenantId, setId)).map((c) => c.id));
    if (cases.some((c) => c.id !== undefined && !existing.has(c.id))) throw new DomainError('invalid', '用例不属于该评测集', { publicCode: 'invalid' });
    await this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'eval.set-updated', setId, { setId, spaceId: set.spaceId, cases: cases.length });
      await this.d.store.updateSet(p.tenantId, setId, { name, cases });
    });
    return this.getSet(p, setId);
  }

  async deleteSet(p: Principal, setId: string): Promise<void> {
    const set = await this.managedSet(p, setId);
    if ([...this.active.values()].some((a) => a.setId === setId)) throw new DomainError('conflict', '该评测集正在运行，请等运行结束后再删除', { publicCode: 'eval-busy' });
    await this.tx.inTenant(p.tenantId, async () => {
      await this.record(p, 'eval.set-deleted', setId, { setId, spaceId: set.spaceId });
      if (!(await this.d.store.deleteSet(p.tenantId, setId))) throw notFound('评测集');
    });
  }

  /**
   * Starts a run of the set (background). The target is the space default or a published space preset; the session
   * service decides the model (its routes), access and egress exactly as for a member's own session.
   */
  async startRun(p: Principal, setId: string, input: { preset?: string; purpose?: Purpose } = {}): Promise<EvalRunRecord> {
    const set = await this.managedSet(p, setId);
    if (input.preset !== undefined && !PRESET.test(input.preset)) throw new DomainError('invalid', 'preset 名称无效', { publicCode: 'invalid' });
    const purpose = input.purpose ?? 'clinical';
    if (!PURPOSES.includes(purpose)) throw new DomainError('invalid', '用途不正确', { publicCode: 'invalid' });
    if (!(await this.d.canEnterSpace(p, set.spaceId))) {
      throw new DomainError('forbidden', '评测以发起人身份在该空间新建会话：你需要是该空间的成员', { publicCode: 'forbidden' });
    }
    const cases = await this.d.store.cases(p.tenantId, setId);
    if (cases.length === 0) throw new DomainError('invalid', '评测集没有用例', { publicCode: 'invalid' });
    await this.clearStale(p.tenantId);
    const run = await this.tx.inTenant(p.tenantId, async () => {
      const inserted = await this.d.store.insertRun(p.tenantId, { setId, spaceId: set.spaceId, startedBy: p.memberId, targetPreset: input.preset ?? null, purpose, total: cases.length });
      if (inserted === undefined) throw busy();
      await this.record(p, 'eval.run-started', inserted.id, { runId: inserted.id, setId, spaceId: set.spaceId, cases: cases.length, ...(input.preset === undefined ? {} : { preset: input.preset }) });
      return inserted;
    });
    const job = this.execute(p, run, cases).finally(() => this.active.delete(run.id));
    this.active.set(run.id, { setId, job });
    return run;
  }

  /** A `running` row this process is not executing was cut off by a restart: it is marked failed (`interrupted`). */
  private async clearStale(tenantId: string): Promise<void> {
    const running = await this.d.store.runningRun(tenantId);
    if (running !== undefined && !this.active.has(running.id)) await this.d.store.finishRun(tenantId, running.id, 'failed', 'interrupted');
  }

  /** Test hook and graceful shutdown: resolves when the run (if executing here) has finished. */
  async settled(runId: string): Promise<void> {
    await this.active.get(runId)?.job;
  }

  private async execute(p: Principal, run: EvalRunRecord, cases: readonly EvalCase[]): Promise<void> {
    let done = 0;
    let passed = 0;
    let model: string | null = null;
    const timeoutMs = this.d.caseTimeoutMs ?? 120_000;
    try {
      for (const c of cases) {
        const started = this.clock.now().getTime();
        let sessionId: string | null = null;
        let outcome: { reply: string } | { failure: TurnFailure };
        try {
          const opened = await this.d.sessions.open(p, { spaceId: run.spaceId, purpose: run.purpose, ...(run.targetPreset === null ? {} : { preset: run.targetPreset }) });
          sessionId = opened.sessionId;
          this.openSessions.add(opened.sessionId);
          model ??= opened.model;
          outcome = await this.d.sessions.ask(p, opened.sessionId, c.prompt, timeoutMs);
        } catch {
          outcome = { failure: 'session-failed' };
        } finally {
          if (sessionId !== null) await this.d.sessions.close(p, sessionId).catch(() => undefined);
        }
        const verdict = 'reply' in outcome ? judge(outcome.reply, c) : { passed: false, reasons: [outcome.failure] };
        done++;
        if (verdict.passed) passed++;
        try {
          await this.d.store.putResult(
            p.tenantId,
            run.id,
            { caseId: c.id, position: c.position, passed: verdict.passed, reasons: verdict.reasons, replyExcerpt: 'reply' in outcome ? excerpt(outcome.reply) : '', sessionId, durationMs: Math.max(0, this.clock.now().getTime() - started) },
            { done, passed, model },
          );
        } finally {
          if (sessionId !== null) this.openSessions.delete(sessionId);
        }
      }
      await this.d.store.finishRun(p.tenantId, run.id, 'completed', null);
      await this.finished(p, run, { status: 'completed', done, passed });
    } catch (error) {
      // A store failure (or the set deleted meanwhile): the run ends as failed; what was recorded stays.
      this.log({ level: 'warn', event: 'eval.run-aborted', tenantId: p.tenantId, runId: run.id, error: String(error).slice(0, 200) });
      await this.d.store.finishRun(p.tenantId, run.id, 'failed', 'store-failed').catch(() => undefined);
      await this.finished(p, run, { status: 'failed', done, passed });
    }
  }

  private async finished(p: Principal, run: EvalRunRecord, after: { status: string; done: number; passed: number }): Promise<void> {
    try {
      await this.d.audit.record({ type: 'eval.run-finished', tenantId: p.tenantId, actor: p.memberId, target: run.id, after: { runId: run.id, setId: run.setId, total: run.total, ...after } });
    } catch {
      // The run already happened; a lost audit row is an operational alert (the start was audited before anything ran).
      this.log({ level: 'alert', event: 'eval.run-finished-audit-failed', tenantId: p.tenantId, runId: run.id });
    }
  }

  /**
   * Spec 056 P1: the member's evaluation sessions, left out of their session list (display only — the sessions stay
   * theirs and readable by link; a failed lookup shows them).
   */
  async hiddenSessions(tenantId: string, memberId: string): Promise<ReadonlySet<string>> {
    const recorded = await this.d.store.evalSessionIds(tenantId, memberId, 500);
    return new Set([...recorded, ...this.openSessions]);
  }

  async listRuns(p: Principal, setId: string): Promise<EvalRunRecord[]> {
    await this.managedSet(p, setId);
    return (await this.d.store.listRuns(p.tenantId, setId, 50)).map((r) => this.liveStatus(r));
  }

  /** A `running` row not executing in this process is shown as failed (`interrupted`) until the next start clears it. */
  private liveStatus(r: EvalRunRecord): EvalRunRecord {
    return r.status === 'running' && !this.active.has(r.id) ? { ...r, status: 'failed', failureCode: 'interrupted' } : r;
  }

  async getRun(p: Principal, runId: string): Promise<EvalRunView> {
    const stored = await this.d.store.getRun(p.tenantId, runId);
    if (stored === undefined || !canManageSpace(p, stored.spaceId)) throw notFound('评测运行');
    const run = this.liveStatus(stored);
    const [results, cases, previous] = await Promise.all([
      this.d.store.results(p.tenantId, runId),
      this.d.store.cases(p.tenantId, run.setId),
      this.d.store.previousCompleted(p.tenantId, run.setId, run.startedAt, run.id),
    ]);
    const before = previous === undefined ? undefined : await this.d.store.results(p.tenantId, previous.id);
    const changes = compareResults(results, before);
    const prompts = new Map(cases.map((c) => [c.id, c.prompt]));
    const views = results
      .toSorted((a, b) => a.position - b.position)
      .map((r): EvalResultView => ({ ...r, ...(prompts.has(r.caseId) ? { prompt: prompts.get(r.caseId)! } : {}), change: changes.get(r.caseId) ?? 'new-case' }));
    return {
      run,
      results: views,
      previousRunId: previous?.id ?? null,
      newFailures: views.filter((v) => v.change === 'new-fail').length,
      newPasses: views.filter((v) => v.change === 'new-pass').length,
    };
  }
}
