// Profile preparation pipeline of a personal instance (spec 040 design 3.4): runs before `create` / `restart` of any
// launch that carries a new composition, the instance stopped. Records first (the package source's authorised view),
// then rebuild + workspace quarantine when required, preparation (retried once from empty), served-package checks,
// verification against the exact expected row list (on failure: rebuild and prepare once more), and the final record.
// Decisions use host-side facts only (exit codes, the relay's served packages, the launcher's lstat), never the
// sandbox's own report.
import { createHash, randomUUID } from 'node:crypto';
import type { CompositionPolicy, KernelAdapter, ProfilePreparation } from '@guling/kernel-port';
import type { AuditSink } from '../audit.ts';
import type { Clock } from '../clock.ts';
import { DomainError } from '../errors.ts';
import { PersonalHostError, type PersonalHosts, type ProfileMount, type PrepareRequest, type PrepareResult } from '../personal-instances.ts';
import type { PluginArchiveRef } from './effective-set.ts';
import { checkServed, compareRows, expectedRows, needsPreparation, needsRebuild, nextPlugins, type PreparationRecord, type PreparedPlugin, type QuarantineReport, type RebuildReason } from './preparation.ts';

/** Database side of the preparation records (`profile_preparations`, RLS; the newest 20 per instance are kept). */
export interface PreparationStore {
  insert(r: Omit<PreparationRecord, 'outcome' | 'failureCode' | 'finishedAt' | 'durationMs' | 'quarantine' | 'rebuildReason'> & { rebuildReason: RebuildReason | null }): Promise<void>;
  finish(tenantId: string, id: string, patch: { outcome: 'ok' | 'failed' | 'refused'; failureCode?: string | null; served?: unknown; lockDiff?: unknown; rowListSha256?: Buffer | null; rowDiff?: unknown; quarantine?: QuarantineReport | null; durationMs: number }): Promise<void>;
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

export type PreparationPhase = 'rebuild' | 'quarantine' | 'prepare' | 'verify' | 'start';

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
  deadline: number;
}

export interface PipelineResult {
  profile: ProfileMount;
  /** Generation that was freshly prepared now (the launcher accepts a restart into it once). */
  prepared: boolean;
  rebuilt: RebuildReason | undefined;
  quarantine: QuarantineReport | null;
  timings: Partial<Record<'prepareMs' | 'verifyMs' | 'quarantineMs' | 'rebuildMs', number>>;
}

export const PNPM_RC = { fetchRetries: 0, fetchRetryMintimeout: 100, fetchRetryMaxtimeout: 200, fetchTimeout: 30_000 } as const;
export const REGISTRY_URL = 'http://127.0.0.1:18082/';
const STEP_TEXT: Record<string, string> = { rebuild: '重建', quarantine: '工作区隔离', prepare: '安装', verify: '一致性核对', served: '包来源核对', timeout: '超时', reference: '参考行' };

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

  constructor(deps: { hosts: PersonalHosts; store: PreparationStore; audit: AuditSink; clock: Clock; log?: (e: Record<string, unknown>) => void; onRebuilt?: PreparationPipeline['onRebuilt'] }) {
    this.hosts = deps.hosts;
    this.store = deps.store;
    this.audit = deps.audit;
    this.clock = deps.clock;
    this.log = deps.log ?? (() => undefined);
    this.onRebuilt = deps.onRebuilt ?? (async () => undefined);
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
    let rebuildReason = needsRebuild(prev, { plugins: i.set.map((r) => ({ sha256: r.sha256 })), kernelVersion: i.kernelVersion }, i.reasons);
    let quarantine: QuarantineReport | null = null;
    let rebuilt: RebuildReason | undefined;
    for (let round = 0; round < 2; round++) {
      const plugins = nextPlugins(i.set, i.localTools, prev, rebuildReason !== undefined || rebuilt !== undefined);
      // A verify-only start takes the generation's next free attempt number (every restart adds one; the 20 most recent
      // records are kept); far past any realistic count a fresh generation is prepared instead.
      const verifyOnlyAttempt = needsPreparation(prev, { plugins, kernelVersion: i.kernelVersion }) || prev === undefined ? undefined : (await this.store.attemptsOf(i.tenantId, i.instanceId, prev.generation)) + 1;
      const mustPrepare = rebuildReason !== undefined || rebuilt !== undefined || verifyOnlyAttempt === undefined || verifyOnlyAttempt > 30_000;
      const generation = mustPrepare ? (await this.store.maxGeneration(i.tenantId, i.instanceId)) + 1 : prev!.generation;
      let attempt = mustPrepare ? 1 : verifyOnlyAttempt!;
      const record = { id: randomUUID(), tenantId: i.tenantId, instanceId: i.instanceId, generation, attempt, kernelVersion: i.kernelVersion, capabilityPolicy: i.policy, compositionHash: i.compositionHash, plugins, rebuilt: rebuildReason !== undefined, rebuildReason: rebuildReason ?? null, startedAt: this.clock.now() };
      await this.store.insert(record);
      let current = record.id;
      // Security review L4: a record that could not be finished stays `preparing` until it times out — alert.
      const finishFailed = (error: unknown) => this.log({ level: 'alert', event: 'profile.preparation-record-failed', tenantId: i.tenantId, instanceId: i.instanceId, error: String(error) });
      const fail = async (step: string, code: string, outcome: 'failed' | 'refused' = 'failed', cause?: unknown): Promise<never> => {
        await this.store.finish(i.tenantId, current, { outcome, failureCode: code, durationMs: this.clock.now().getTime() - t0, quarantine }).catch(finishFailed);
        await Promise.resolve(this.audit.record({ type: 'profile.preparation-failed', tenantId: i.tenantId, actor: 'system', target: i.instanceId, after: { instanceId: i.instanceId, generation, attempt, plugins: plugins.map((p) => p.sha256), outcome, failureCode: code, ms: this.clock.now().getTime() - t0 } })).catch(() => this.log({ level: 'alert', event: 'audit.write-failed', type: 'profile.preparation-failed' }));
        this.log({ level: 'warn', event: 'profile.preparation-failed', tenantId: i.tenantId, instanceId: i.instanceId, step, failureCode: code, generation, attempt });
        throw new PreparationFailed(step, code, cause);
      };
      const checkDeadline = async () => {
        if (this.clock.now().getTime() > i.deadline) await fail('timeout', 'timeout');
      };
      try {
        if (rebuildReason !== undefined) {
          this.setPhase(i.instanceId, 'rebuild');
          const tr = this.clock.now().getTime();
          await this.hosts.rebuild(i.hostId, i.instanceId).catch((e) => fail('rebuild', 'host-error', 'failed', e));
          timings.rebuildMs = this.clock.now().getTime() - tr;
          this.setPhase(i.instanceId, 'quarantine');
          const tq = this.clock.now().getTime();
          const report = await this.hosts.workspaceOp(i.hostId, i.instanceId, 'quarantine').catch((e: unknown) => fail('quarantine', String((e as PersonalHostError)?.reason ?? '').includes('fallback') ? 'quarantine-fallback-failed' : 'workspace-op-failed', 'failed', e));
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
        if (mustPrepare) {
          const runs = this.runsFor(prep, i.set);
          const view = [...new Set(i.set.map((r) => r.sha256))].toSorted();
          const tp = this.clock.now().getTime();
          let result: PrepareResult | undefined;
          for (let a = 0; a < 2; a++) {
            this.setPhase(i.instanceId, 'prepare', 0, runs.length);
            result = await this.hosts.prepare(i.hostId, i.instanceId, { generation, allocation: { ...i.allocation }, runs, env: { ...i.env, npm_config_update_notifier: 'false' }, pnpmRc: { ...PNPM_RC }, view }).catch(async (e: unknown) => {
              // Placement errors (host restarted and lost its pin, budget, capacity) are not plugin failures: the pool's
              // placement rules handle them (spec 039 security review M2), so they leave the pipeline unchanged.
              if (e instanceof PersonalHostError) {
                await this.store.finish(i.tenantId, current, { outcome: 'failed', failureCode: 'host-error', durationMs: this.clock.now().getTime() - t0 }).catch(finishFailed);
                throw e;
              }
              return { exit: -1, ms: 0, served: [], present: [], report: String(e) } as PrepareResult;
            });
            if (result.exit === 0) break;
            if (a === 0) {
              // Fresh from empty, same generation, next attempt (design 3.4 step 4).
              await this.store.finish(i.tenantId, current, { outcome: 'failed', failureCode: 'prepare-failed', durationMs: this.clock.now().getTime() - t0 }).catch(finishFailed);
              attempt += 1;
              current = randomUUID();
              await this.store.insert({ ...record, id: current, attempt, startedAt: this.clock.now() });
              await checkDeadline();
            }
          }
          timings.prepareMs = this.clock.now().getTime() - tp;
          if (result!.exit !== 0) return await fail('prepare', 'prepare-failed');
          served = result!.served;
          const s = checkServed(served, i.set);
          if (s.failure !== undefined) return await fail('served', s.failure, 'refused');
          present = result!.present;
          this.present.set(i.instanceId, { generation, present });
          (record as { lockDiff?: unknown }).lockDiff = s.lockDiff;
        }
        await checkDeadline();
        const profile: ProfileMount = { generation, profileDir: prep.layout.profileDir, entries: prep.layout.readOnlyEntries.map((e) => ({ ...e })), present, homePatch: prep.layout.homePatch };
        this.setPhase(i.instanceId, 'verify');
        const tv = this.clock.now().getTime();
        const exec = prep.verifyCommand(i.profileFiles.map((f) => `\${INSTANCE_ROOT}/profile/${f.name}`));
        let verdict: { equal: boolean; diff?: unknown; sha?: Buffer; code?: string };
        try {
          const v = await this.hosts.verify(i.hostId, i.instanceId, { generation, exec, profileFiles: i.profileFiles, profile });
          if (v.code !== 0) verdict = { equal: false, code: 'verify-failed' };
          else {
            const rows = prep.parseRowList(v.stdout);
            const expected = expectedRows(prep.baseRows(i.policy), i.set, i.kernelVersion, i.policy);
            const c = compareRows(rows, expected);
            verdict = { equal: c.equal, diff: c.diff, sha: createHash('sha256').update(JSON.stringify(rows.map((r) => [r.id, r.bundle, r.enabled, r.condition ?? null]).toSorted())).digest(), code: c.equal ? undefined : 'row-mismatch' };
          }
        } catch (error) {
          if (error instanceof DomainError && error.publicCode === 'profile-preparation-failed') return await fail('reference', 'reference-missing', 'failed', error);
          verdict = { equal: false, code: error instanceof PersonalHostError && error.reason === 'verify-timeout' ? 'verify-timeout' : 'verify-failed' };
        }
        timings.verifyMs = this.clock.now().getTime() - tv;
        if (!verdict.equal) {
          await this.store.finish(i.tenantId, current, { outcome: 'failed', failureCode: verdict.code ?? 'verify-failed', rowDiff: verdict.diff ?? null, rowListSha256: verdict.sha ?? null, durationMs: this.clock.now().getTime() - t0, quarantine }).catch(finishFailed);
          if (rebuilt === undefined && round === 0) {
            // Design 3.4 step 5: a hard verify failure rebuilds and prepares once more.
            rebuildReason = 'verify-failed';
            continue;
          }
          return await fail('verify', verdict.code ?? 'verify-failed');
        }
        // Security review M4: the success audit lands before the record and the instance say "prepared"; no audit, no start.
        try {
          await this.audit.record({ type: 'profile.prepared', tenantId: i.tenantId, actor: 'system', target: i.instanceId, after: { instanceId: i.instanceId, generation, attempt, plugins: plugins.map((p: PreparedPlugin) => p.sha256), outcome: 'ok', ms: this.clock.now().getTime() - t0 } });
        } catch (error) {
          return await fail('prepare', 'host-error', 'failed', error);
        }
        await this.store.finish(i.tenantId, current, { outcome: 'ok', served, lockDiff: (record as { lockDiff?: unknown }).lockDiff ?? null, rowListSha256: verdict.sha ?? null, rowDiff: null, quarantine, durationMs: this.clock.now().getTime() - t0 });
        await this.store.setInstanceProfile(i.tenantId, i.instanceId, generation, i.policy, plugins.some((p) => p.executable));
        await this.store.prune(i.tenantId, i.instanceId, 20).catch(() => undefined);
        this.setPhase(i.instanceId, 'start');
        return { profile, prepared: mustPrepare, rebuilt, quarantine, timings };
      } catch (error) {
        // PersonalHostError only escapes from the prepare call (record already finished as host-error, see there).
        if (error instanceof PreparationFailed || error instanceof PersonalHostError) throw error;
        return await fail('prepare', 'host-error', 'failed', error);
      }
    }
    throw new PreparationFailed('verify', 'verify-failed');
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
