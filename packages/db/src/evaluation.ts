// Spec 056 package D (migration 0059): evaluation sets, cases, runs, results and message feedback. Every query runs under the
// tenant's RLS context; core validates values (rules, lengths, identifier detection, who may write) before they reach here.
// Prototype: eval_cases.prompt, eval_results.reply_excerpt and message_feedback.comment are plaintext L2 (synthetic data
// only; envelope encryption before going live).
import type { EvalCase, EvalResultRecord, EvalRunRecord, EvalSetRecord, EvaluationStore, FeedbackListRow, FeedbackRecord, FeedbackStore, Rating } from '../../core/src/evaluation/index.ts';
import type { Purpose } from '@guling/core';
import type { Database, Tx } from './pool.ts';

interface SetRow {
  id: string;
  tenant_id: string;
  space_id: string;
  name: string;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  case_count: number;
}
interface CaseRow {
  id: string;
  position: number;
  prompt: string;
  must_include: string[];
  must_not_include: string[];
  regex: string | null;
}
interface RunRow {
  id: string;
  tenant_id: string;
  set_id: string;
  space_id: string;
  started_by: string;
  target_preset: string | null;
  purpose: Purpose;
  model: string | null;
  status: EvalRunRecord['status'];
  total: number;
  done: number;
  passed: number;
  failure_code: string | null;
  started_at: Date;
  finished_at: Date | null;
}
interface ResultRow {
  case_id: string;
  position: number;
  passed: boolean;
  reasons: string[];
  reply_excerpt: string;
  session_id: string | null;
  duration_ms: number | null;
}

const SET_COLUMNS = 's.id, s.tenant_id, s.space_id, s.name, s.created_by, s.created_at, s.updated_at, (select count(*)::int from eval_cases c where c.tenant_id = s.tenant_id and c.set_id = s.id) as case_count';
const RUN_COLUMNS = 'id, tenant_id, set_id, space_id, started_by, target_preset, purpose, model, status, total, done, passed, failure_code, started_at, finished_at';

const toSet = (r: SetRow): EvalSetRecord => ({ id: r.id, tenantId: r.tenant_id, spaceId: r.space_id, name: r.name, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at, caseCount: r.case_count });
const toCase = (r: CaseRow): EvalCase => ({ id: r.id, position: r.position, prompt: r.prompt, mustInclude: [...r.must_include], mustNotInclude: [...r.must_not_include], regex: r.regex });
const toRun = (r: RunRow): EvalRunRecord => ({
  id: r.id,
  tenantId: r.tenant_id,
  setId: r.set_id,
  spaceId: r.space_id,
  startedBy: r.started_by,
  targetPreset: r.target_preset,
  purpose: r.purpose,
  model: r.model,
  status: r.status,
  total: r.total,
  done: r.done,
  passed: r.passed,
  failureCode: r.failure_code,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});
const toResult = (r: ResultRow): EvalResultRecord => ({ caseId: r.case_id, position: r.position, passed: r.passed, reasons: [...r.reasons], replyExcerpt: r.reply_excerpt, sessionId: r.session_id, durationMs: r.duration_ms });

async function insertCase(tx: Tx, tenantId: string, setId: string, c: Omit<EvalCase, 'id'>): Promise<void> {
  await tx.query('insert into eval_cases (tenant_id, set_id, position, prompt, must_include, must_not_include, regex) values ($1, $2, $3, $4, $5, $6, $7)', [tenantId, setId, c.position, c.prompt, c.mustInclude, c.mustNotInclude, c.regex]);
}

export class PgEvaluationStore implements EvaluationStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async listSets(tenantId: string, spaceId: string): Promise<EvalSetRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SetRow>(`select ${SET_COLUMNS} from eval_sets s where s.tenant_id = $1 and s.space_id = $2 order by s.updated_at desc limit 200`, [tenantId, spaceId]));
    return rows.map(toSet);
  }

  async getSet(tenantId: string, setId: string): Promise<EvalSetRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<SetRow>(`select ${SET_COLUMNS} from eval_sets s where s.tenant_id = $1 and s.id = $2`, [tenantId, setId]));
    return rows[0] === undefined ? undefined : toSet(rows[0]);
  }

  async cases(tenantId: string, setId: string): Promise<EvalCase[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<CaseRow>('select id, position, prompt, must_include, must_not_include, regex from eval_cases where tenant_id = $1 and set_id = $2 order by position', [tenantId, setId]),
    );
    return rows.map(toCase);
  }

  async createSet(tenantId: string, input: { spaceId: string; name: string; createdBy: string; cases: Omit<EvalCase, 'id'>[] }): Promise<EvalSetRecord> {
    const id = await this.db.withTenant(tenantId, async (tx) => {
      const { rows } = await tx.query<{ id: string }>('insert into eval_sets (tenant_id, space_id, name, created_by) values ($1, $2, $3, $4) returning id', [tenantId, input.spaceId, input.name, input.createdBy]);
      const setId = rows[0]!.id;
      for (const c of input.cases) await insertCase(tx, tenantId, setId, c);
      return setId;
    });
    return (await this.getSet(tenantId, id))!;
  }

  async updateSet(tenantId: string, setId: string, input: { name: string; cases: (Omit<EvalCase, 'id'> & { id?: string })[] }): Promise<void> {
    await this.db.withTenant(tenantId, async (tx) => {
      await tx.query('update eval_sets set name = $3, updated_at = now() where tenant_id = $1 and id = $2', [tenantId, setId, input.name]);
      const keep = input.cases.flatMap((c) => (c.id === undefined ? [] : [c.id]));
      await tx.query('delete from eval_cases where tenant_id = $1 and set_id = $2 and not (id = any($3::uuid[]))', [tenantId, setId, keep]);
      // Positions are unique per set (deferred until commit), so cases can swap places within this transaction.
      for (const c of input.cases) {
        if (c.id === undefined) await insertCase(tx, tenantId, setId, c);
        else {
          await tx.query('update eval_cases set position = $4, prompt = $5, must_include = $6, must_not_include = $7, regex = $8 where tenant_id = $1 and set_id = $2 and id = $3', [
            tenantId,
            setId,
            c.id,
            c.position,
            c.prompt,
            c.mustInclude,
            c.mustNotInclude,
            c.regex,
          ]);
        }
      }
    });
  }

  async deleteSet(tenantId: string, setId: string): Promise<boolean> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) => tx.query('delete from eval_sets where tenant_id = $1 and id = $2', [tenantId, setId]));
    return (rowCount ?? 0) > 0;
  }

  async insertRun(tenantId: string, run: Pick<EvalRunRecord, 'setId' | 'spaceId' | 'startedBy' | 'targetPreset' | 'purpose' | 'total'>): Promise<EvalRunRecord | undefined> {
    // The partial unique index allows one running run per tenant: a conflict inserts nothing (no error that would abort
    // the surrounding audit transaction).
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<RunRow>(
        `insert into eval_runs (tenant_id, set_id, space_id, started_by, target_preset, purpose, total) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (tenant_id) where status = 'running' do nothing returning ${RUN_COLUMNS}`,
        [tenantId, run.setId, run.spaceId, run.startedBy, run.targetPreset, run.purpose, run.total],
      ),
    );
    return rows[0] === undefined ? undefined : toRun(rows[0]);
  }

  async runningRun(tenantId: string): Promise<EvalRunRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<RunRow>(`select ${RUN_COLUMNS} from eval_runs where tenant_id = $1 and status = 'running'`, [tenantId]));
    return rows[0] === undefined ? undefined : toRun(rows[0]);
  }

  async getRun(tenantId: string, runId: string): Promise<EvalRunRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<RunRow>(`select ${RUN_COLUMNS} from eval_runs where tenant_id = $1 and id = $2`, [tenantId, runId]));
    return rows[0] === undefined ? undefined : toRun(rows[0]);
  }

  async listRuns(tenantId: string, setId: string, limit: number): Promise<EvalRunRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<RunRow>(`select ${RUN_COLUMNS} from eval_runs where tenant_id = $1 and set_id = $2 order by started_at desc limit $3`, [tenantId, setId, limit]));
    return rows.map(toRun);
  }

  async previousCompleted(tenantId: string, setId: string, before: Date, excludeRunId: string): Promise<EvalRunRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<RunRow>(`select ${RUN_COLUMNS} from eval_runs where tenant_id = $1 and set_id = $2 and status = 'completed' and started_at < $3 and id <> $4 order by started_at desc limit 1`, [tenantId, setId, before, excludeRunId]),
    );
    return rows[0] === undefined ? undefined : toRun(rows[0]);
  }

  async results(tenantId: string, runId: string): Promise<EvalResultRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ResultRow>('select case_id, position, passed, reasons, reply_excerpt, session_id, duration_ms from eval_results where tenant_id = $1 and run_id = $2 order by position', [tenantId, runId]),
    );
    return rows.map(toResult);
  }

  async putResult(tenantId: string, runId: string, r: EvalResultRecord, counters: { done: number; passed: number; model: string | null }): Promise<void> {
    await this.db.withTenant(tenantId, async (tx) => {
      await tx.query(
        `insert into eval_results (tenant_id, run_id, case_id, position, passed, reasons, reply_excerpt, session_id, duration_ms) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (tenant_id, run_id, case_id) do update set passed = excluded.passed, reasons = excluded.reasons, reply_excerpt = excluded.reply_excerpt, session_id = excluded.session_id, duration_ms = excluded.duration_ms`,
        [tenantId, runId, r.caseId, r.position, r.passed, r.reasons, r.replyExcerpt, r.sessionId, r.durationMs],
      );
      const { rowCount } = await tx.query("update eval_runs set done = $3, passed = $4, model = coalesce(model, $5) where tenant_id = $1 and id = $2 and status = 'running'", [tenantId, runId, counters.done, counters.passed, counters.model]);
      // The run was deleted with its set, or ended meanwhile: stop (the caller ends the run as failed).
      if ((rowCount ?? 0) === 0) throw new Error('eval run is no longer running');
    });
  }

  async evalSessionIds(tenantId: string, memberId: string, limit: number): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ session_id: string }>(
        `select r.session_id from eval_results r join eval_runs u on u.tenant_id = r.tenant_id and u.id = r.run_id
          where r.tenant_id = $1 and u.started_by = $2 and r.session_id is not null order by r.created_at desc limit $3`,
        [tenantId, memberId, limit],
      ),
    );
    return rows.map((r) => r.session_id);
  }

  async finishRun(tenantId: string, runId: string, status: 'completed' | 'failed', failureCode: string | null): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query("update eval_runs set status = $3, failure_code = $4, finished_at = now() where tenant_id = $1 and id = $2 and status = 'running'", [tenantId, runId, status, failureCode]));
  }
}

interface FeedbackRow {
  session_id: string;
  seq: string;
  space_id: string;
  member_id: string;
  rating: Rating;
  comment: string | null;
  created_at: Date;
  updated_at: Date;
}
const toFeedback = (r: FeedbackRow): FeedbackRecord => ({ sessionId: r.session_id, seq: Number(r.seq), spaceId: r.space_id, memberId: r.member_id, rating: r.rating, comment: r.comment, createdAt: r.created_at, updatedAt: r.updated_at });
const FEEDBACK_COLUMNS = 'f.session_id, f.seq, f.space_id, f.member_id, f.rating, f.comment, f.created_at, f.updated_at';

export class PgFeedbackStore implements FeedbackStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  async upsert(tenantId: string, r: Omit<FeedbackRecord, 'createdAt' | 'updatedAt'>): Promise<FeedbackRecord> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<FeedbackRow>(
        `insert into message_feedback as f (tenant_id, session_id, seq, space_id, member_id, rating, comment) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (tenant_id, session_id, seq) do update set rating = excluded.rating, comment = excluded.comment, updated_at = now()
           where f.member_id = excluded.member_id
         returning ${FEEDBACK_COLUMNS}`,
        [tenantId, r.sessionId, r.seq, r.spaceId, r.memberId, r.rating, r.comment],
      ),
    );
    if (rows[0] === undefined) throw new Error('feedback row belongs to another member');
    return toFeedback(rows[0]);
  }

  async remove(tenantId: string, sessionId: string, seq: number): Promise<boolean> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) => tx.query('delete from message_feedback where tenant_id = $1 and session_id = $2 and seq = $3', [tenantId, sessionId, seq]));
    return (rowCount ?? 0) > 0;
  }

  async listBySession(tenantId: string, sessionId: string): Promise<FeedbackRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<FeedbackRow>(`select ${FEEDBACK_COLUMNS} from message_feedback f where f.tenant_id = $1 and f.session_id = $2 order by f.seq`, [tenantId, sessionId]));
    return rows.map(toFeedback);
  }

  async list(tenantId: string, filter: { spaceIds: 'all' | readonly string[]; rating?: Rating; limit: number }): Promise<FeedbackListRow[]> {
    const all = filter.spaceIds === 'all';
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<FeedbackRow & { login: string; display_name: string }>(
        `select ${FEEDBACK_COLUMNS}, m.login, m.display_name from message_feedback f join members m on m.tenant_id = f.tenant_id and m.id = f.member_id
          where f.tenant_id = $1 and ($2::boolean or f.space_id = any($3::uuid[])) and ($4::text is null or f.rating = $4)
          order by f.updated_at desc limit $5`,
        [tenantId, all, all ? [] : [...filter.spaceIds], filter.rating ?? null, filter.limit],
      ),
    );
    return rows.map((r) => ({ ...toFeedback(r), memberLogin: r.login, memberName: r.display_name }));
  }
}
