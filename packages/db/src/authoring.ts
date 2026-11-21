// Spec 043 AC8 / AC9 / AC12: drafts, their chunks and an authoring instance's trial rows. Every member-scoped access runs in
// `Database.inMember` (tenant RLS plus the member GUC); the cross-member system tasks (reconciliation, clean-up) use only the
// `authoring_system_*` definer functions (metadata and ids, never chunk contents). Unscanned bytes never reach this module:
// chunks are written only together with the `ready` verdict.
import { DomainError, type AuthoringTrial, type AuthoringTrialSource, type PluginArchiveRef } from '@guling/core';
import type { Database } from './pool.ts';

export const CHUNK_BYTES = 1024 * 1024;

export interface DraftRow {
  id: string;
  tenantId: string;
  memberId: string;
  spaceId: string;
  instanceId: string;
  purpose: 'trial' | 'submit';
  sourcePath: string;
  rootName: string | null;
  rootVersion: string | null;
  sha256: string | null;
  bytes: number | null;
  state: 'packing' | 'scanning' | 'ready' | 'rejected' | 'submitted' | 'discarded';
  codes: string[];
  details: string[];
  findings: unknown[];
  packages: unknown[] | null;
  skills: { name: string; description: string }[] | null;
  hints: unknown[] | null;
  observedRows: Record<string, string[]> | null;
  versionId: string | null;
  createdAt: Date;
  decidedAt: Date | null;
}

interface Raw {
  id: string;
  tenant_id: string;
  member_id: string;
  space_id: string;
  instance_id: string;
  purpose: 'trial' | 'submit';
  source_path: string;
  root_name: string | null;
  root_version: string | null;
  archive_sha256: Buffer | null;
  archive_bytes: number | null;
  state: DraftRow['state'];
  codes: string[];
  details: string[];
  findings: unknown[];
  packages: unknown[] | null;
  skills: DraftRow['skills'];
  hints: unknown[] | null;
  observed_rows: Record<string, string[]> | null;
  version_id: string | null;
  created_at: Date;
  decided_at: Date | null;
}
const rowOf = (r: Raw): DraftRow => ({
  id: r.id, tenantId: r.tenant_id, memberId: r.member_id, spaceId: r.space_id, instanceId: r.instance_id, purpose: r.purpose, sourcePath: r.source_path,
  rootName: r.root_name, rootVersion: r.root_version, sha256: r.archive_sha256?.toString('hex') ?? null, bytes: r.archive_bytes, state: r.state, codes: r.codes, details: r.details,
  findings: r.findings, packages: r.packages, skills: r.skills, hints: r.hints, observedRows: r.observed_rows, versionId: r.version_id, createdAt: r.created_at, decidedAt: r.decided_at,
});

export interface TrialRow {
  id: string;
  instanceId: string;
  spaceId: string;
  origin: 'draft' | 'review';
  draftId: string | null;
  versionId: string | null;
  /** Spec 049: a platform review item's platform version. */
  platformVersionId: string | null;
  rootName: string;
  sha256: string;
  createdAt: Date;
}

interface RawTrial {
  id: string;
  instance_id: string;
  space_id: string;
  origin: 'draft' | 'review';
  draft_id: string | null;
  version_id: string | null;
  platform_version_id: string | null;
  root_name: string;
  archive_sha256: Buffer;
  created_at: Date;
}
const trialOf = (r: RawTrial): TrialRow => ({
  id: r.id, instanceId: r.instance_id, spaceId: r.space_id, origin: r.origin, draftId: r.draft_id, versionId: r.version_id, platformVersionId: r.platform_version_id ?? null,
  rootName: r.root_name, sha256: r.archive_sha256.toString('hex'), createdAt: r.created_at,
});

/** One package entry of a draft or market version (`packages` jsonb). */
interface PkgEntry {
  name: string;
  version: string;
  integrity: string;
  hasInstallScript?: boolean;
}

export class PgDraftRepository implements AuthoringTrialSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  /** The member transaction (`app.member_id` from the authenticated principal only). */
  inMember<T>(tenantId: string, memberId: string, fn: () => Promise<T>): Promise<T> {
    return this.db.inMember(tenantId, memberId, fn);
  }

  private one<T>(tenantId: string, memberId: string, fn: (q: <R extends object>(sql: string, params: unknown[]) => Promise<R[]>) => Promise<T>): Promise<T> {
    return this.db.inMember(tenantId, memberId, () => this.db.withTenant(tenantId, (tx) => fn(async <R extends object>(sql: string, params: unknown[]) => (await tx.query<R & import('pg').QueryResultRow>(sql, params)).rows as R[])));
  }

  /**
   * Spec 049 AC4 (security L6, review M1): the draft is review-tainted when the instance's mounted generation is, or its
   * workspace ever was (sticky until a workspace reset); an unreadable instance row counts as tainted, a failing read fails the insert.
   */
  async insert(d: { id: string; tenantId: string; memberId: string; spaceId: string; instanceId: string; purpose: 'trial' | 'submit'; sourcePath: string }): Promise<void> {
    await this.one(d.tenantId, d.memberId, (q) => q(`insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path, review_tainted) values ($1, $2, $3, $4, $5, $6, $7,
      coalesce((select i.workspace_review_tainted
                       or coalesce((select p.review_tainted from profile_preparations p where p.tenant_id = i.tenant_id and p.instance_id = i.id and p.generation = i.profile_generation and p.outcome = 'ok'
                                    order by p.attempt desc limit 1), false)
                  from kernel_instances i where i.id = $5), true))`, [d.id, d.tenantId, d.memberId, d.spaceId, d.instanceId, d.purpose, d.sourcePath]));
  }

  async scanning(tenantId: string, memberId: string, id: string, sha256: string, bytes: number, rootName: string | null, rootVersion: string | null): Promise<void> {
    await this.one(tenantId, memberId, (q) => q("update authoring_drafts set state = 'scanning', archive_sha256 = $2, archive_bytes = $3, root_name = $4, root_version = $5, last_used_at = now() where id = $1 and state = 'packing'", [id, Buffer.from(sha256, 'hex'), bytes, rootName, rootVersion]));
  }

  /** Rejected: reason codes, placeholder findings and the hash only (content columns stay empty, AC8). */
  async reject(tenantId: string, memberId: string, id: string, codes: string[], details: string[], findings: unknown[]): Promise<void> {
    await this.one(tenantId, memberId, (q) => q("update authoring_drafts set state = 'rejected', codes = $2, details = $3, findings = $4, packages = null, skills = null, hints = null, observed_rows = null, decided_at = now() where id = $1 and state in ('packing', 'scanning')", [id, codes.length > 0 ? codes : ['pack-failed'], details.slice(0, 200), JSON.stringify(findings.slice(0, 10_000))]));
  }

  /**
   * `ready` with its content, its 1 MiB chunks and (for a trial) the trial row replacing any item of the same root name,
   * in ONE member transaction, together with the caller's audit (`record`): no audit, nothing written (grant).
   */
  async ready(tenantId: string, memberId: string, id: string, c: { rootName: string; rootVersion: string; packages: unknown[]; skills: unknown[]; hints: unknown[]; findings: unknown[] }, archive: Buffer, trial: { id: string; instanceId: string; spaceId: string; sha256: string } | undefined, record: () => Promise<void>): Promise<void> {
    await this.db.inMember(tenantId, memberId, async () => {
      await this.db.withTenant(tenantId, async (tx) => {
        const u = await tx.query("update authoring_drafts set state = 'ready', root_name = $2, root_version = $3, packages = $4, skills = $5, hints = $6, findings = $7, decided_at = now(), last_used_at = now() where id = $1 and state = 'scanning'", [id, c.rootName, c.rootVersion, JSON.stringify(c.packages), JSON.stringify(c.skills), JSON.stringify(c.hints), JSON.stringify(c.findings)]);
        if (u.rowCount !== 1) throw new DomainError('conflict', '草稿状态已变化', { publicCode: 'state-conflict' });
        for (let seq = 0; seq * CHUNK_BYTES < archive.length; seq++) {
          await tx.query('insert into authoring_draft_chunks (tenant_id, member_id, draft_id, seq, data) values ($1, $2, $3, $4, $5)', [tenantId, memberId, id, seq, archive.subarray(seq * CHUNK_BYTES, (seq + 1) * CHUNK_BYTES)]);
        }
        if (trial !== undefined) {
          await tx.query('delete from authoring_trials where instance_id = $1 and root_name = $2', [trial.instanceId, c.rootName]);
          await tx.query("insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, draft_id, root_name, archive_sha256) values ($1, $2, $3, $4, $5, 'draft', $6, $7, $8)", [trial.id, tenantId, memberId, trial.spaceId, trial.instanceId, id, c.rootName, Buffer.from(trial.sha256, 'hex')]);
        }
      });
      await record();
    });
  }

  async get(tenantId: string, memberId: string, id: string): Promise<DraftRow | undefined> {
    return this.one(tenantId, memberId, async (q) => (await q<Raw>('select * from authoring_drafts where id = $1', [id])).map(rowOf)[0]);
  }

  /** A ready draft of this member with exactly this hash (submission reuse). */
  async readyBySha(tenantId: string, memberId: string, sha256: string): Promise<DraftRow | undefined> {
    return this.one(tenantId, memberId, async (q) => (await q<Raw>("select * from authoring_drafts where archive_sha256 = $1 and state in ('ready', 'submitted') order by created_at desc limit 1", [Buffer.from(sha256, 'hex')])).map(rowOf)[0]);
  }

  async listForInstance(tenantId: string, memberId: string, instanceId: string, limit = 50): Promise<DraftRow[]> {
    return this.one(tenantId, memberId, async (q) => (await q<Raw>("select * from authoring_drafts where instance_id = $1 and state <> 'discarded' order by created_at desc limit $2", [instanceId, limit])).map(rowOf));
  }

  /** In-flight drafts of an instance (one packing task per instance). */
  async inFlight(tenantId: string, memberId: string, instanceId: string): Promise<number> {
    return this.one(tenantId, memberId, async (q) => Number((await q<{ n: string }>("select count(*) n from authoring_drafts where instance_id = $1 and state in ('packing', 'scanning')", [instanceId]))[0]?.n ?? 0));
  }

  /**
   * Packs of a member in the last hour (AUTHORING_PACKS_PER_HOUR), counted from the `authoring.draft-packed` audits
   * (security review L2): deleting or discarding drafts does not reset the limit. The audit table is append-only.
   */
  async packsLastHour(tenantId: string, memberId: string): Promise<number> {
    return this.db.withTenant(tenantId, async (tx) => Number((await tx.query<{ n: string }>("select count(*) n from audit_events where tenant_id = $1 and type = 'authoring.draft-packed' and actor = $2 and created_at > now() - interval '1 hour'", [tenantId, memberId])).rows[0]?.n ?? 0));
  }

  /** The draft's bytes from its chunks (submission; only ready / submitted drafts have chunks). */
  async bytes(tenantId: string, memberId: string, id: string): Promise<Buffer | undefined> {
    return this.one(tenantId, memberId, async (q) => {
      const rows = await q<{ data: Buffer }>('select data from authoring_draft_chunks where draft_id = $1 order by seq', [id]);
      return rows.length === 0 ? undefined : Buffer.concat(rows.map((r) => r.data));
    });
  }

  /**
   * Inside `inMember` only (joins the member transaction; outside it the member GUC is unset and nothing is visible): the
   * draft row's hash and size and its chunks in order, for the submission's re-join check (design 2.4, security L1).
   */
  async storedArchive(tenantId: string, id: string): Promise<{ sha256: string | null; bytes: number | null; chunks: Buffer[] } | undefined> {
    return this.db.withTenant(tenantId, async (tx) => {
      const d = (await tx.query<{ archive_sha256: Buffer | null; archive_bytes: number | null }>("select archive_sha256, archive_bytes from authoring_drafts where id = $1 and state in ('ready', 'submitted')", [id])).rows[0];
      if (d === undefined) return undefined;
      const rows = (await tx.query<{ seq: number; data: Buffer }>('select seq, data from authoring_draft_chunks where draft_id = $1 order by seq', [id])).rows;
      // a gap in the sequence is a mismatch too
      if (rows.some((r, i) => r.seq !== i)) return { sha256: d.archive_sha256?.toString('hex') ?? null, bytes: d.archive_bytes, chunks: [] };
      return { sha256: d.archive_sha256?.toString('hex') ?? null, bytes: d.archive_bytes, chunks: rows.map((r) => r.data) };
    });
  }

  async markSubmitted(tenantId: string, memberId: string, id: string, versionId: string): Promise<void> {
    await this.one(tenantId, memberId, (q) => q("update authoring_drafts set state = 'submitted', version_id = $2, last_used_at = now() where id = $1 and state in ('ready', 'submitted')", [id, versionId]));
  }

  /** Security review L3: a submission draft's chunks are deleted once its submission finished (success or failure). */
  async dropSubmitChunks(tenantId: string, memberId: string, id: string): Promise<void> {
    await this.one(tenantId, memberId, (q) => q("delete from authoring_draft_chunks c using authoring_drafts d where d.id = c.draft_id and d.tenant_id = c.tenant_id and d.id = $1 and d.purpose = 'submit'", [id]));
  }

  /** Discard: the draft leaves its trial rows (cascade) and loses its bytes (state guard). */
  async discard(tenantId: string, memberId: string, id: string): Promise<boolean> {
    return this.one(tenantId, memberId, async (q) => {
      await q('delete from authoring_trials where draft_id = $1', [id]);
      const r = await q<{ id: string }>("update authoring_drafts set state = 'discarded', packages = null, skills = null, hints = null, observed_rows = null where id = $1 and state <> 'discarded' returning id", [id]);
      return r.length > 0;
    });
  }

  async setObservedRows(tenantId: string, memberId: string, sha256: string, rows: Record<string, string[]>): Promise<void> {
    await this.one(tenantId, memberId, (q) => q("update authoring_drafts set observed_rows = $2 where archive_sha256 = $1 and state in ('ready', 'submitted')", [Buffer.from(sha256, 'hex'), JSON.stringify(rows)]));
  }

  // ── trial rows ──

  async trialRows(tenantId: string, memberId: string, instanceId: string): Promise<TrialRow[]> {
    return this.one(tenantId, memberId, async (q) => (await q<RawTrial>('select * from authoring_trials where instance_id = $1 order by created_at', [instanceId])).map(trialOf));
  }

  /**
   * One member transaction: the row of the same root name is replaced, the new review row (exactly one of the tenant version
   * and the platform version; the definer trigger re-checks admissibility, platform rows under `for share`) and the caller's
   * grant audit (`record`) — no audit, no row. A trigger refusal is `review-trial-forbidden`.
   */
  async addReviewTrial(tenantId: string, memberId: string, t: { id: string; instanceId: string; spaceId: string; versionId?: string; platformVersionId?: string; rootName: string; sha256: string }, record: () => Promise<void>): Promise<void> {
    if ((t.versionId === undefined) === (t.platformVersionId === undefined)) throw new DomainError('invalid', '审核试用项须且只能引用一个版本', { publicCode: 'invalid' });
    try {
      await this.db.inMember(tenantId, memberId, async () => {
        await this.db.withTenant(tenantId, async (tx) => {
          await tx.query('delete from authoring_trials where instance_id = $1 and root_name = $2', [t.instanceId, t.rootName]);
          await tx.query("insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, version_id, platform_version_id, root_name, archive_sha256) values ($1, $2, $3, $4, $5, 'review', $6, $7, $8, $9)",
            [t.id, tenantId, memberId, t.spaceId, t.instanceId, t.versionId ?? null, t.platformVersionId ?? null, t.rootName, Buffer.from(t.sha256, 'hex')]);
        });
        await record();
      });
    } catch (error) {
      if ((error as { code?: string; message?: string }).code === '42501' && /review-trial-forbidden/.test(String((error as Error).message))) throw new DomainError('forbidden', '只有被分配的审核人可以试用待审版本', { publicCode: 'review-trial-forbidden', cause: error });
      throw error;
    }
  }

  /** A tenant market version as a review-trial candidate: admissibility from the database (`market_review_trial_admissible`). */
  async reviewVersion(tenantId: string, memberId: string, versionId: string): Promise<{ rootName: string; sha256: string; admissible: boolean; buildRequired: boolean } | undefined> {
    return this.one(tenantId, memberId, async (q) => (await q<{ package_name: string; archive_sha256: Buffer; admissible: boolean; packages: PkgEntry[] | null }>(
      'select e.package_name, v.archive_sha256, coalesce(market_review_trial_admissible($2, v.id), false) admissible, v.packages from market_versions v join market_entries e on e.tenant_id = v.tenant_id and e.id = v.entry_id where v.id = $1', [versionId, memberId]))
      .map((r) => ({ rootName: r.package_name, sha256: r.archive_sha256.toString('hex'), admissible: r.admissible, buildRequired: (r.packages ?? []).some((p) => p.hasInstallScript === true) }))[0]);
  }

  async removeTrialById(tenantId: string, memberId: string, trialId: string): Promise<TrialRow | undefined> {
    return this.one(tenantId, memberId, async (q) => (await q<RawTrial>('delete from authoring_trials where id = $1 returning *', [trialId])).map(trialOf)[0]);
  }

  /**
   * `AuthoringTrialSource`: the instance's trial rows with their archives (drafts: the member's own ready drafts; review
   * items: the version as recorded at intake) and the database's admissibility of each (`market_review_trial_admissible`).
   */
  async trials(tenantId: string, memberId: string, instanceId: string, kernelVersion?: string): Promise<AuthoringTrial[]> {
    return this.one(tenantId, memberId, async (q) => {
      const rows = await q<{ id: string; origin: 'draft' | 'review'; root_name: string; archive_sha256: Buffer; draft_id: string | null; version_id: string | null; platform_version_id: string | null; d_member: string | null; d_state: string | null; d_packages: PkgEntry[] | null; d_skills: { name: string; description: string }[] | null; d_version: string | null; v_packages: PkgEntry[] | null; v_skills: { name: string; description: string }[] | null; v_has_skills: boolean | null; v_exec: boolean | null; v_rows: PluginArchiveRef['referenceRows'] | null; v_kernels: string[] | null; v_version: string | null; e_kind: 'dsh' | 'data' | null; admissible_review: boolean | null }>(
        `select t.id, t.origin, t.root_name, t.archive_sha256, t.draft_id, t.version_id, t.platform_version_id,
                d.member_id d_member, d.state d_state, d.packages d_packages, d.skills d_skills, d.root_version d_version,
                v.packages v_packages, v.skills v_skills, v.has_skills v_has_skills, v.executable_static v_exec, v.reference_rows v_rows, v.kernel_versions v_kernels, v.version v_version, e.kind e_kind,
                case when t.origin = 'review' and t.version_id is not null then market_review_trial_admissible($2, t.version_id) end admissible_review
           from authoring_trials t
           left join authoring_drafts d on d.tenant_id = t.tenant_id and d.id = t.draft_id
           left join market_versions v on v.tenant_id = t.tenant_id and v.id = t.version_id
           left join market_entries e on e.tenant_id = v.tenant_id and e.id = v.entry_id
          where t.instance_id = $1 order by t.created_at`, [instanceId, memberId]);
      return rows.map((r): AuthoringTrial => {
        const sha256 = r.archive_sha256.toString('hex');
        if (r.origin === 'draft') {
          const ok = r.d_state === 'ready' || r.d_state === 'submitted';
          return {
            trialId: r.id, origin: 'draft', rootName: r.root_name, sha256, admissible: ok, ...(r.d_member === null ? {} : { draftOwner: r.d_member }),
            ...(ok && r.d_packages !== null ? { ref: { sha256, label: `draft:${r.draft_id}`, root: { name: r.root_name, version: r.d_version ?? '0.0.0' }, executableStatic: true, hasSkills: (r.d_skills ?? []).length > 0, skills: r.d_skills ?? [], packages: r.d_packages.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, hasInstallScript: p.hasInstallScript === true })), referenceRows: {}, ...(kernelVersion === undefined ? {} : { kernelVersions: [kernelVersion] }) } } : {}),
          };
        }
        // Spec 049: a platform review item — its archive and admissibility come from `platform_market_trial_ref`, completed by
        // the composition root (this module calls no platform function); until then it is not admissible.
        if (r.platform_version_id !== null) return { trialId: r.id, origin: 'review', rootName: r.root_name, sha256, admissible: false, reviewSource: 'platform', platformVersionId: r.platform_version_id };
        const ok = r.admissible_review === true;
        return {
          trialId: r.id, origin: 'review', rootName: r.root_name, sha256, admissible: ok, reviewSource: 'tenant',
          ...(ok && r.v_packages !== null ? { ref: { sha256, label: `review:${r.version_id}`, root: { name: r.root_name, version: r.v_version ?? '0.0.0' }, executableStatic: r.v_exec !== false, hasSkills: r.v_has_skills === true, skills: r.v_skills ?? [], packages: r.v_packages.map((p) => ({ name: p.name, version: p.version, integrity: p.integrity, hasInstallScript: p.hasInstallScript === true })), referenceRows: r.v_rows ?? {}, kernelVersions: r.v_kernels ?? [], ...(r.e_kind === 'data' ? { kind: 'data' as const } : {}) } } : {}),
        };
      });
    });
  }

  async remove(tenantId: string, memberId: string, trialId: string, _reason: string): Promise<void> {
    await this.removeTrialById(tenantId, memberId, trialId);
  }

  // ── facts for the draft decision ──

  async dependencyTriples(tenantId: string, memberId: string, triples: { name: string; version: string; integrity: string }[]): Promise<{ name: string; version: string; integrity: string; inView: boolean; accepted: boolean }[]> {
    if (triples.length === 0) return [];
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<{ name: string; version: string; integrity: string; in_view: boolean; accepted: boolean }>('select * from authoring_dependency_triples($1, $2)', [memberId, JSON.stringify(triples)])).rows.map((r) => ({ name: r.name, version: r.version, integrity: r.integrity, inView: r.in_view, accepted: r.accepted })));
  }

  async reservedNames(tenantId: string, names: string[]): Promise<string[]> {
    if (names.length === 0) return [];
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<{ n: string }>('select authoring_reserved_names($1) n', [names])).rows.map((r) => r.n));
  }

  // ── system tasks (authoring-service.ts only): metadata and ids, corrections only ──

  async systemDrafts(staleBefore: Date | null): Promise<{ tenantId: string; memberId: string; spaceId: string; instanceId: string; draftId: string; state: string; createdAt: Date; lastUsedAt: Date; decidedAt: Date | null; inTrial: boolean; memberInSpace: boolean }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; member_id: string; space_id: string; instance_id: string; draft_id: string; state: string; created_at: Date; last_used_at: Date; decided_at: Date | null; in_trial: boolean; member_in_space: boolean }>('select * from authoring_system_drafts($1)', [staleBefore]));
    return rows.map((r) => ({ tenantId: r.tenant_id, memberId: r.member_id, spaceId: r.space_id, instanceId: r.instance_id, draftId: r.draft_id, state: r.state, createdAt: r.created_at, lastUsedAt: r.last_used_at, decidedAt: r.decided_at, inTrial: r.in_trial, memberInSpace: r.member_in_space }));
  }

  async systemTrials(): Promise<{ tenantId: string; memberId: string; instanceId: string; trialId: string; origin: string; admissible: boolean; platform: boolean }[]> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ tenant_id: string; member_id: string; instance_id: string; trial_id: string; origin: string; admissible: boolean; platform: boolean }>('select * from authoring_system_trials()', []));
    return rows.map((r) => ({ tenantId: r.tenant_id, memberId: r.member_id, instanceId: r.instance_id, trialId: r.trial_id, origin: r.origin, admissible: r.admissible, platform: r.platform === true }));
  }

  async systemCleanup(action: 'delete-draft' | 'reject-draft' | 'delete-trial' | 'orphan-chunks', tenantId: string, id: string, code?: 'pack-interrupted' | 'pack-timeout'): Promise<boolean> {
    const { rows } = await this.db.withPlatform((tx) => tx.query<{ ok: boolean }>('select authoring_system_cleanup($1, $2, $3, $4) ok', [action, tenantId, id, code ?? null]));
    return rows[0]?.ok === true;
  }
}
