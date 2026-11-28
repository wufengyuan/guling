// Profile preparation pipeline of a personal instance (spec 040 design 3.4): runs before `create` / `restart` of any
// launch that carries a new composition, the instance stopped. Records first (the package source's authorised view),
// then rebuild + workspace quarantine when required, preparation (retried once from empty), served-package checks,
// verification against the exact expected row list (on failure: rebuild and prepare once more), and the final record.
// Decisions use host-side facts only (exit codes, the relay's served packages, the launcher's lstat), never the
// sandbox's own report.
import { createHash, randomUUID } from 'node:crypto';
import { PACKAGE_VIEW_URL, type CompositionPolicy, type KernelAdapter, type ProfilePreparation } from '@guling/kernel-port';
import type { AuditSink } from '../audit.ts';
import type { Clock } from '../clock.ts';
import { DomainError } from '../errors.ts';
import { PersonalHostError, type PersonalHosts, type ProfileMount, type PrepareRequest, type PrepareResult } from '../personal-instances.ts';
import type { PluginArchiveRef } from './effective-set.ts';
import { checkServed, compareRows, expectedRows, kernelScopeContent, needsPreparation, needsRebuild, nextPlugins, ownPackagesOf, restrictedArchives, restrictedRowsOf, restrictedVerdict, reviewTaintedOf, servedTriples, type AuthoringRebuildContext, type BuildAdmissionRow, type PreparationRecord, type PreparedPlugin, type QuarantineReport, type RebuildReason, type ServedTriple } from './preparation.ts';

/** Database side of the preparation records (`profile_preparations`, RLS; the newest 20 per instance are kept). */
export interface PreparationStore {
  insert(r: Omit<PreparationRecord, 'outcome' | 'failureCode' | 'finishedAt' | 'durationMs' | 'quarantine' | 'rebuildReason'> & { rebuildReason: RebuildReason | null }): Promise<void>;
  finish(tenantId: string, id: string, patch: { outcome: 'ok' | 'failed' | 'refused'; failureCode?: string | null; served?: unknown; lockDiff?: unknown; rowListSha256?: Buffer | null; rowDiff?: unknown; quarantine?: QuarantineReport | null; builds?: { name: string; version: string; integrity: string }[] | null; durationMs: number }): Promise<void>;
  /** The newest record with outcome `ok`. */
  latestOk(tenantId: string, instanceId: string): Promise<PreparationRecord | undefined>;
  latest(tenantId: string, instanceId: string): Promise<PreparationRecord | undefined>;
  maxGeneration(tenantId: string, instanceId: string): Promise<number>;
  attemptsOf(tenantId: string, instanceId: string, generation: number): Promise<number>;
  /** kernel_instances.profile_generation / capability_policy after a successful preparation. */
  /** The mounted generation, its policy and whether any archive of its record is executable (sticky since the last rebuild). */
  setInstanceProfile(tenantId: string, instanceId: string, generation: number, policy: CompositionPolicy, executableSinceRebuild: boolean): Promise<void>;
  /** Sessions of the instance → interrupted (a rebuilt home cannot resume them); returns their ids. */
  interruptSessions(tenantId: string, instanceId: string): Promise<string[]>;
  prune(tenantId: string, instanceId: string, keep: number): Promise<void>;
}

export type PreparationPhase = 'rebuild' | 'quarantine' | 'prepare' | 'build' | 'verify' | 'start';

export interface PipelineInput {
  tenantId: string;
  instanceId: string;
  hostId: string;
  /** Identity and quota of the instance (the launcher allocates its data on first preparation). */
  allocation: PrepareRequest['allocation'];
  kernelVersion: string;
  policy: CompositionPolicy;
  set: readonly PluginArchiveRef[];
  localTools: boolean;
  compositionHash: Buffer;
  adapter: KernelAdapter;
  /** The plan's environment (dialect `launch.env`) and profile files (patches) of this composition. */
  env: Record<string, string>;
  profileFiles: { name: string; content: string }[];
  /** Extra rebuild reasons (a previous launch reported `mount-type-mismatch`). */
  reasons?: RebuildReason[];
  /** Spec 042 AC6: the member's effective row disables (in the plan's last patch) and the archive of each row. */
  memberDisabledRows?: readonly string[];
  /** Spec 044: data rows disabled in the last layer (expected as disabled by the verify comparison). */
  dataDisabledRows?: readonly string[];
  rowArchive?: ReadonlyMap<string, string>;
  deadline: number;
  /**
   * Spec 043: an authoring instance (policy `authoring`): the member, and the database facts about archives that leave the
   * set (market / platform / review hashes; revoked or security-left hashes) for the draft rebuild exemption. A facts error
   * counts every leaving archive as a security case (no exemption).
   */
  authoring?: { memberId: string; facts(shas: string[]): Promise<{ market: ReadonlySet<string>; security: ReadonlySet<string> }> };
}

export interface PipelineResult {
  profile: ProfileMount;
  /** Generation that was freshly prepared now (the launcher accepts a restart into it once). */
  prepared: boolean;
  rebuilt: RebuildReason | undefined;
  quarantine: QuarantineReport | null;
  timings: Partial<Record<'prepareMs' | 'verifyMs' | 'quarantineMs' | 'rebuildMs', number>>;
  /** Spec 043 AC9: rows observed for each draft (archive hash → row ids), consistency data only. */
  observedRows: Record<string, string[]>;
}

export const PNPM_RC = { fetchRetries: 0, fetchRetryMintimeout: 100, fetchRetryMaxtimeout: 200, fetchTimeout: 30_000 } as const;
export const REGISTRY_URL = PACKAGE_VIEW_URL;
const STEP_TEXT: Record<string, string> = { rebuild: '重建', quarantine: '工作区隔离', prepare: '安装', build: '依赖构建', verify: '一致性核对', served: '包来源核对', timeout: '超时', reference: '参考行', admission: '启动前复核' };

export class PreparationFailed extends DomainError {
  readonly failureCode: string;
  constructor(step: string, failureCode: string, cause?: unknown) {
    super('unavailable', `插件准备失败（${STEP_TEXT[step] ?? step}），请联系管理员`, { publicCode: 'profile-preparation-failed', cause });
    this.failureCode = failureCode;
  }
}

export class PreparationPipeline {
  private readonly hosts: PersonalHosts;
  private readonly store: PreparationStore;
  private readonly audit: AuditSink;
  private readonly clock: Clock;
  private readonly log: (e: Record<string, unknown>) => void;
  private readonly progress = new Map<string, { phase: PreparationPhase; step: number; total: number }>();
  private readonly onRebuilt: (tenantId: string, instanceId: string, info: { reason: RebuildReason; quarantine: QuarantineReport | null; sessions: string[] }) => Promise<void>;
  /** Present entries reported by the last preparation of each instance's generation (host-side lstat). */
  private readonly present = new Map<string, { generation: number; present: string[] }>();
  /** Spec 041 AC13: `market_build_admission` for every served triple (throws → refused). Absent: no build is ever admitted. */
  private readonly buildAdmission: ((triples: { name: string; version: string; integrity: string }[]) => Promise<BuildAdmissionRow[]>) | undefined;
  /** Spec 041 AC16: `market_generation_admissible` before every start (throws or false → rebuild with a new composition). */
  private readonly admissible: ((tenantId: string, instanceId: string, generation: number) => Promise<boolean>) | undefined;

  constructor(deps: { hosts: PersonalHosts; store: PreparationStore; audit: AuditSink; clock: Clock; log?: (e: Record<string, unknown>) => void; onRebuilt?: PreparationPipeline['onRebuilt']; buildAdmission?: PreparationPipeline['buildAdmission']; admissible?: PreparationPipeline['admissible'] }) {
    this.buildAdmission = deps.buildAdmission;
    this.admissible = deps.admissible;
    this.hosts = deps.hosts;
    this.store = deps.store;
    this.audit = deps.audit;
    this.clock = deps.clock;
    this.log = deps.log ?? (() => undefined);
    this.onRebuilt = deps.onRebuilt ?? (async () => undefined);
  }

  /**
   * Spec 041 AC16 (docs review H1): the start-time check for restarts that do not go through the pipeline (crash recovery
   * and in-place restarts into the mounted generation). No check configured: admitted; an error is not admitted.
   */
  async admit(tenantId: string, instanceId: string, generation: number): Promise<boolean> {
    if (this.admissible === undefined) return true;
    try {
      return await this.admissible(tenantId, instanceId, generation);
    } catch (error) {
      this.log({ level: 'warn', event: 'profile.admission-unavailable', tenantId, instanceId, error: String(error) });
      return false;
    }
  }

  progressOf(instanceId: string): { phase: PreparationPhase; step: number; total: number } | undefined {
    return this.progress.get(instanceId);
  }

  setPhase(instanceId: string, phase: PreparationPhase, step = 0, total = 0): void {
    this.progress.set(instanceId, { phase, step, total });
  }

  clearPhase(instanceId: string): void {
    this.progress.delete(instanceId);
  }

  async run(i: PipelineInput): Promise<PipelineResult> {
    const prep = i.adapter.profilePreparation;
    if (prep === undefined || this.hosts.prepare === undefined || this.hosts.verify === undefined || this.hosts.rebuild === undefined || this.hosts.workspaceOp === undefined) throw new PreparationFailed('prepare', 'prepare-failed');
    const t0 = this.clock.now().getTime();
    const timings: PipelineResult['timings'] = {};
    const prev = await this.store.latestOk(i.tenantId, i.instanceId);
    const authoringCtx = await this.authoringContext(i, prev);
    let rebuildReason = needsRebuild(prev, { plugins: i.set.map((r) => ({ sha256: r.sha256 })), kernelVersion: i.kernelVersion, memberDisabledRows: i.memberDisabledRows ?? [], ...(i.rowArchive === undefined ? {} : { rowArchive: i.rowArchive }) }, i.reasons, authoringCtx);
    const noBuilds = i.policy === 'authoring';
    const drafts = i.set.filter((r) => r.trial?.origin === 'draft');
    let observedRows: Record<string, string[]> = {};
    let quarantine: QuarantineReport | null = null;
    let rebuilt: RebuildReason | undefined;
    for (let round = 0; round < 2; round++) {
      const plugins = nextPlugins(i.set, i.localTools, prev, rebuildReason !== undefined || rebuilt !== undefined);
      // A verify-only start takes the generation's next free attempt number (every restart adds one; the 20 most recent
      // records are kept); far past any realistic count a fresh generation is prepared instead.
      const verifyOnlyAttempt = needsPreparation(prev, { plugins, kernelVersion: i.kernelVersion }) || prev === undefined ? undefined : (await this.store.attemptsOf(i.tenantId, i.instanceId, prev.generation)) + 1;
      // Security review M1: a verify-only start carries the generation's fetched packages forward; a record without them
      // (written before spec 050) while the set has a loadable package prepares a new generation instead.
      const servedMissing = (prev?.served ?? []).length === 0 && i.set.some((r) => r.packages.some((p) => p.loadable === true));
      const mustPrepare = rebuildReason !== undefined || rebuilt !== undefined || verifyOnlyAttempt === undefined || verifyOnlyAttempt > 30_000 || servedMissing;
      const generation = mustPrepare ? (await this.store.maxGeneration(i.tenantId, i.instanceId)) + 1 : prev!.generation;
      let attempt = mustPrepare ? 1 : verifyOnlyAttempt!;
      // Spec 043 AC9 condition 3: the taint is computed here from the compositions only (never from any other source).
      const reviewTainted = i.policy === 'authoring' && reviewTaintedOf(prev, plugins, rebuildReason !== undefined || rebuilt !== undefined);
      const record = { id: randomUUID(), tenantId: i.tenantId, instanceId: i.instanceId, generation, attempt, kernelVersion: i.kernelVersion, capabilityPolicy: i.policy, compositionHash: i.compositionHash, plugins, memberDisabledRows: [...(i.memberDisabledRows ?? [])], reviewTainted, rebuilt: rebuildReason !== undefined, rebuildReason: rebuildReason ?? null, startedAt: this.clock.now() };
      await this.store.insert(record);
      let current = record.id;
      // Security review L4: a record that could not be finished stays `preparing` until it times out — alert.
      const finishFailed = (error: unknown) => this.log({ level: 'alert', event: 'profile.preparation-record-failed', tenantId: i.tenantId, instanceId: i.instanceId, error: String(error) });
      // Spec 050 (security review L4): `extra` carries `restrictedArchives` (hashes only) on `kernel-package-row`.
      const fail = async (step: string, code: string, outcome: 'failed' | 'refused' = 'failed', cause?: unknown, extra: Record<string, unknown> = {}): Promise<never> => {
        // The admission check runs on a record already finished `ok` (the generation is simply never mounted).
        if (step !== 'admission') await this.store.finish(i.tenantId, current, { outcome, failureCode: code, durationMs: this.clock.now().getTime() - t0, quarantine }).catch(finishFailed);
        await Promise.resolve(this.audit.record({ type: 'profile.preparation-failed', tenantId: i.tenantId, actor: 'system', target: i.instanceId, after: { instanceId: i.instanceId, generation, attempt, plugins: plugins.map((p) => p.sha256), outcome, failureCode: code, ms: this.clock.now().getTime() - t0, ...extra } })).catch(() => this.log({ level: 'alert', event: 'audit.write-failed', type: 'profile.preparation-failed' }));
        this.log({ level: 'warn', event: 'profile.preparation-failed', tenantId: i.tenantId, instanceId: i.instanceId, step, failureCode: code, generation, attempt });
        throw new PreparationFailed(step, code, cause);
      };
      const checkDeadline = async () => {
        if (this.clock.now().getTime() > i.deadline) await fail('timeout', 'timeout');
      };
      try {
        // Spec 050 AC5.1: an archive of the set carrying a package of the kernel's own scope (package or bundledDependencies
        // name) refuses the composition before anything is prepared, never rebuilt.
        const scoped = i.set.filter((r) => kernelScopeContent([prep], r.packages));
        if (scoped.length > 0) return await fail('verify', 'kernel-package-row', 'refused', undefined, { restrictedArchives: [...new Set(scoped.map((r) => r.sha256))] });
        if (rebuildReason !== undefined) {
          this.setPhase(i.instanceId, 'rebuild');
          const tr = this.clock.now().getTime();
          // A host that does not know the instance (its container was recreated: data lived in its tmpfs) has nothing to
          // rebuild or quarantine — the instance starts from empty homes and workspace anyway.
          // oxlint-disable-next-line unicorn/consistent-function-scoping
          const fresh = (e: unknown) => (e as PersonalHostError | undefined)?.reason === 'not-found';
          let hostFresh = false;
          await this.hosts.rebuild(i.hostId, i.instanceId).catch((e) => (fresh(e) ? void (hostFresh = true) : fail('rebuild', 'host-error', 'failed', e)));
          timings.rebuildMs = this.clock.now().getTime() - tr;
          this.setPhase(i.instanceId, 'quarantine');
          const tq = this.clock.now().getTime();
          const report = hostFresh ? {} : await this.hosts.workspaceOp(i.hostId, i.instanceId, 'quarantine').catch((e: unknown) => fail('quarantine', String((e as PersonalHostError)?.reason ?? '').includes('fallback') ? 'quarantine-fallback-failed' : 'workspace-op-failed', 'failed', e));
          timings.quarantineMs = this.clock.now().getTime() - tq;
          quarantine = { dir: typeof report.dir === 'string' ? report.dir : null, moved: Number(report.moved ?? 0), gitConfigs: Number(report.gitConfigs ?? 0), removedKeys: Number(report.removedKeys ?? 0), fallbackDirs: Number(report.fallbackDirs ?? 0) };
          if (quarantine.fallbackDirs > 0) this.log({ level: 'alert', event: 'workspace.quarantine-fallback', tenantId: i.tenantId, instanceId: i.instanceId, dirs: quarantine.fallbackDirs });
          const sessions = await this.store.interruptSessions(i.tenantId, i.instanceId);
          await this.audit.record({ type: 'instance.rebuilt', tenantId: i.tenantId, actor: 'system', target: i.instanceId, after: { instanceId: i.instanceId, reason: rebuildReason, leftArchives: (prev?.plugins ?? []).filter((p) => !i.set.some((r) => r.sha256 === p.sha256)).map((p) => p.sha256), interruptedSessions: sessions.length } });
          await this.audit.record({ type: 'workspace.quarantined', tenantId: i.tenantId, actor: 'system', target: i.instanceId, after: { instanceId: i.instanceId, dir: quarantine.dir, moved: quarantine.moved, gitConfigs: quarantine.gitConfigs, fallbackDirs: quarantine.fallbackDirs } });
          await this.onRebuilt(i.tenantId, i.instanceId, { reason: rebuildReason, quarantine, sessions });
          rebuilt = rebuildReason;
          rebuildReason = undefined;
        }
        await checkDeadline();
        let present = this.present.get(i.instanceId)?.generation === generation ? this.present.get(i.instanceId)!.present : [];
        let served: { name: string; version: string }[] = [];
        let builds: ServedTriple[] | undefined;
        if (mustPrepare) {
          const runs = this.runsFor(prep, i.set);
          const view = [...new Set(i.set.map((r) => r.sha256))].toSorted();
          const tp = this.clock.now().getTime();
          let result: PrepareResult | undefined;
          for (let a = 0; a < 2; a++) {
            this.setPhase(i.instanceId, 'prepare', 0, runs.length);
            result = await this.hosts.prepare(i.hostId, i.instanceId, { generation, allocation: { ...i.allocation }, runs, env: { ...i.env, ...prep.prepEnv }, pnpmRc: { ...PNPM_RC }, view }).catch(async (e: unknown) => {
              // Placement errors (host restarted and lost its pin, budget, capacity) are not plugin failures: the pool's
              // placement rules handle them (spec 039 security review M2), so they leave the pipeline unchanged.
              if (e instanceof PersonalHostError) {
                await this.store.finish(i.tenantId, current, { outcome: 'failed', failureCode: 'host-error', durationMs: this.clock.now().getTime() - t0 }).catch(finishFailed);
                throw e;
              }
              return { exit: -1, ms: 0, served: [], present: [], report: String(e) } as PrepareResult;
            });
            let buildFailed = false;
            if (result.exit === 0) {
              served = result.served;
              const st = servedTriples(served, i.set);
              let rows: BuildAdmissionRow[] | undefined;
              if (!noBuilds && !st.untraceable && st.triples.some((t) => t.hasInstallScript) && this.buildAdmission !== undefined) {
                // Fail closed: an unreadable approval or registry record refuses the composition (AC13).
                try {
                  rows = await this.buildAdmission(st.triples.map((t) => ({ name: t.name, version: t.version, integrity: t.integrity })));
                } catch (error) {
                  return await fail('served', 'build-not-approved', 'refused', error);
                }
              }
              const s = checkServed(served, i.set, rows, { noBuilds });
              if (s.failure !== undefined) return await fail('served', s.failure, 'refused');
              (record as { lockDiff?: unknown }).lockDiff = s.lockDiff;
              // Spec 043: an authoring generation never reaches the build (checkServed refused any install script).
              if (s.builds === undefined || noBuilds) break;
              this.setPhase(i.instanceId, 'build');
              const packages = s.builds.map((t) => ({ name: t.name, version: t.version, integrity: t.integrity }));
              const built = this.hosts.build === undefined ? false : await this.hosts.build(i.hostId, i.instanceId, { generation, exec: prep.buildCommand(packages), packages }).then(() => true, (e: unknown) => {
                this.log({ level: 'warn', event: 'profile.build-failed', tenantId: i.tenantId, instanceId: i.instanceId, generation, error: e instanceof PersonalHostError ? e.reason : 'error' });
                return false;
              });
              if (built) {
                builds = s.builds;
                break;
              }
              buildFailed = true;
            }
            if (a === 0) {
              // Fresh from empty, same generation, next attempt (design 3.4 step 4; spec 041: a failed build voids the generation alike).
              await this.store.finish(i.tenantId, current, { outcome: 'failed', failureCode: buildFailed ? 'build-failed' : 'prepare-failed', durationMs: this.clock.now().getTime() - t0 }).catch(finishFailed);
              attempt += 1;
              current = randomUUID();
              await this.store.insert({ ...record, id: current, attempt, startedAt: this.clock.now() });
              await checkDeadline();
              continue;
            }
            return await fail(buildFailed ? 'build' : 'prepare', buildFailed ? 'build-failed' : 'prepare-failed');
          }
          timings.prepareMs = this.clock.now().getTime() - tp;
          present = result!.present;
          this.present.set(i.instanceId, { generation, present });
        }
        await checkDeadline();
        const profile: ProfileMount = { generation, profileDir: prep.layout.profileDir, entries: prep.layout.readOnlyEntries.map((e) => ({ ...e })), present, homePatch: prep.layout.homePatch };
        this.setPhase(i.instanceId, 'verify');
        const tv = this.clock.now().getTime();
        const exec = prep.verifyCommand(i.profileFiles.map((f) => `\${INSTANCE_ROOT}/profile/${f.name}`));
        let verdict: { equal: boolean; diff?: unknown; sha?: Buffer; code?: string };
        // Spec 050: the generation's fetched packages — this preparation's, or (verify only) the generation's last record's.
        const generationServed = mustPrepare ? served : (prev?.served ?? []);
        let archives: (string | null)[] = [];
        try {
          const v = await this.hosts.verify(i.hostId, i.instanceId, { generation, exec, profileFiles: i.profileFiles, profile });
          if (v.code !== 0) verdict = { equal: false, code: 'verify-failed' };
          else {
            const rows = prep.parseRowList(v.stdout);
            // Spec 050 AC5: rows loading packages the kernel version does not allow, at every verify of every policy.
            const restricted = restrictedRowsOf(prep, v.stdout, i.policy, ownPackagesOf(i.set, generationServed));
            const restrictedCode = !restricted.checked ? (i.set.length > 0 ? 'kernel-package-row' : undefined) : restrictedVerdict(restricted.rows, rows, new Set(drafts.map((d) => d.root.name)), new Set(i.set.map((r) => r.root.name)));
            const sha = createHash('sha256').update(JSON.stringify(rows.map((r) => [r.id, r.bundle, r.enabled, r.condition ?? null]).toSorted())).digest();
            if (restrictedCode === 'kernel-package-row') {
              // Decided before the reference rows are needed (an archive taken in before spec 050 may lack them).
              archives = restricted.checked ? restrictedArchives(restricted.rows, rows, i.set) : [...new Set(i.set.map((r) => r.sha256))];
              verdict = { equal: false, sha, code: restrictedCode };
            } else {
              // Spec 044: the data rows are disabled in the last layer too (expected rows list them as disabled).
              const expected = expectedRows(prep.baseRows(i.policy), i.set, i.kernelVersion, i.policy, [...(i.memberDisabledRows ?? []), ...(i.dataDisabledRows ?? [])]);
              // Spec 043 AC9: draft rows are judged by the observed-row conditions; a mandatory-disabled check absent → strict.
              const c = compareRows(rows, expected, drafts.length === 0 ? undefined : { roots: new Set(drafts.map((d) => d.root.name)), mandatoryDisabled: prep.mandatoryDisabledRow ?? (() => true) });
              observedRows = Object.fromEntries(drafts.filter((d) => c.observed[d.root.name] !== undefined).map((d) => [d.sha256, c.observed[d.root.name]!]));
              // Spec 050: only draft rows restricted → `draft-row-rejected` (spec 043 rebuild and hint).
              verdict = restrictedCode !== undefined ? { equal: false, diff: c.diff, sha, code: restrictedCode } : { equal: c.equal, diff: c.diff, sha, code: c.equal ? undefined : c.draftRowRejected ? 'draft-row-rejected' : 'row-mismatch' };
            }
          }
        } catch (error) {
          if (error instanceof DomainError && error.publicCode === 'profile-preparation-failed') return await fail('reference', 'reference-missing', 'failed', error);
          verdict = { equal: false, code: error instanceof PersonalHostError && error.reason === 'verify-timeout' ? 'verify-timeout' : 'verify-failed' };
        }
        timings.verifyMs = this.clock.now().getTime() - tv;
        // Spec 050 AC5: decided by the archives' content — refused, never rebuilt (deviation from REQ-KER-011 item 4).
        if (verdict.code === 'kernel-package-row') return await fail('verify', 'kernel-package-row', 'refused', undefined, { restrictedArchives: archives });
        if (!verdict.equal) {
          await this.store.finish(i.tenantId, current, { outcome: 'failed', failureCode: verdict.code ?? 'verify-failed', rowDiff: verdict.diff ?? null, rowListSha256: verdict.sha ?? null, durationMs: this.clock.now().getTime() - t0, quarantine }).catch(finishFailed);
          if (rebuilt === undefined && round === 0) {
            // Design 3.4 step 5: a hard verify failure rebuilds and prepares once more.
            rebuildReason = verdict.code === 'draft-row-rejected' ? 'draft-row-rejected' : 'verify-failed';
            continue;
          }
          return await fail('verify', verdict.code ?? 'verify-failed');
        }
        // Security review M4: the success audit lands before the record and the instance say "prepared"; no audit, no start.
        try {
          await this.audit.record({ type: 'profile.prepared', tenantId: i.tenantId, actor: 'system', target: i.instanceId, after: { instanceId: i.instanceId, generation, attempt, plugins: plugins.map((p: PreparedPlugin) => p.sha256), outcome: 'ok', ms: this.clock.now().getTime() - t0, ...(builds !== undefined ? { builds: builds.map((b) => ({ name: b.name, version: b.version, integrity: b.integrity })) } : {}) } });
        } catch (error) {
          return await fail('prepare', 'host-error', 'failed', error);
        }
        await this.store.finish(i.tenantId, current, { outcome: 'ok', served: generationServed, lockDiff: (record as { lockDiff?: unknown }).lockDiff ?? null, rowListSha256: verdict.sha ?? null, rowDiff: null, quarantine, builds: builds?.map((b) => ({ name: b.name, version: b.version, integrity: b.integrity })) ?? null, durationMs: this.clock.now().getTime() - t0 });
        // Spec 041 AC16: before every start, each archive of the generation must still be visible to the tenant and not
        // revoked (database check on the record just finished). Not admissible: rebuild with a new composition.
        if (this.admissible !== undefined) {
          let ok = false;
          try {
            ok = await this.admissible(i.tenantId, i.instanceId, generation);
          } catch (error) {
            this.log({ level: 'warn', event: 'profile.admission-unavailable', tenantId: i.tenantId, instanceId: i.instanceId, error: String(error) });
          }
          if (!ok) {
            if (rebuilt !== 'archive-inadmissible' && round === 0) {
              rebuildReason = 'archive-inadmissible';
              continue;
            }
            return await fail('admission', 'archive-inadmissible', 'refused');
          }
        }
        await this.store.setInstanceProfile(i.tenantId, i.instanceId, generation, i.policy, plugins.some((p) => p.executable));
        await this.store.prune(i.tenantId, i.instanceId, 20).catch(() => undefined);
        this.setPhase(i.instanceId, 'start');
        return { profile, prepared: mustPrepare, rebuilt, quarantine, timings, observedRows };
      } catch (error) {
        // PersonalHostError only escapes from the prepare call (record already finished as host-error, see there).
        if (error instanceof PreparationFailed || error instanceof PersonalHostError) throw error;
        return await fail('prepare', 'host-error', 'failed', error);
      }
    }
    throw new PreparationFailed('verify', 'verify-failed');
  }

  /** Spec 043 AC9: facts for the draft rebuild exemption (only authoring instances, only for archives leaving the set). */
  private async authoringContext(i: PipelineInput, prev: PreparationRecord | undefined): Promise<AuthoringRebuildContext | undefined> {
    if (i.policy !== 'authoring' || i.authoring === undefined || prev === undefined) return undefined;
    const keep = new Set(i.set.map((r) => r.sha256));
    const leaving = prev.plugins.filter((p) => !keep.has(p.sha256)).map((p) => p.sha256);
    if (leaving.length === 0) return { instanceClass: 'authoring', memberId: i.authoring.memberId, marketShas: new Set(), securityShas: new Set() };
    try {
      const f = await i.authoring.facts(leaving);
      return { instanceClass: 'authoring', memberId: i.authoring.memberId, marketShas: f.market, securityShas: f.security };
    } catch (error) {
      this.log({ level: 'warn', event: 'profile.authoring-facts-unavailable', tenantId: i.tenantId, instanceId: i.instanceId, error: String(error) });
      return { instanceClass: 'authoring', memberId: i.authoring.memberId, marketShas: new Set(), securityShas: new Set(leaving) };
    }
  }

  /** `dsh plugin add` per archive root, sorted by package name; the bootstrap command for an empty set (T001 E9). */
  private runsFor(prep: ProfilePreparation, set: readonly PluginArchiveRef[]) {
    if (set.length === 0) {
      const b = prep.bootstrapCommand();
      return b === undefined ? [] : [b];
    }
    return [...set].toSorted((a, b) => a.root.name.localeCompare(b.root.name)).map((r) => prep.addCommand(r.root, REGISTRY_URL));
  }
}
