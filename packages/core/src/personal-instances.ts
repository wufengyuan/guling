// Personal instances (spec 039 design 2, ADR-0044): pure domain rules — instance classes, the personal route key, the
// composition and its hash, the "involves patient data" test, the domain-only flag, the ≤ L2 cap and the executor
// return modes allowed for a parent session. No I/O; the pool and the tool bus call these.
import { createHash } from 'node:crypto';
import type { CompositionPolicy, ExecSpec, KernelProfile, StdioChannel } from '@guling/kernel-port';

export type InstanceClass = 'space' | 'trial' | 'personal' | 'authoring' | 'executor';
export type Purpose = 'clinical' | 'qc_audit' | 'research';
export type DataLevel = 'L0' | 'L1' | 'L2' | 'L3';

/** Personal instance sessions are judged at most L2 (a code constant, never taken from the access policy). */
export const PERSONAL_MAX_LEVEL: DataLevel = 'L2';
const LEVELS: readonly DataLevel[] = ['L0', 'L1', 'L2', 'L3'];
export const levelRank = (l: DataLevel): number => LEVELS.indexOf(l);
export const minLevel = (a: DataLevel, b: DataLevel): DataLevel => (levelRank(a) <= levelRank(b) ? a : b);

export interface PersonalKey {
  tenantId: string;
  memberId: string;
  spaceId: string;
  purpose: Purpose;
}

/** SHA-256 over the four key parts only (design 2). */
export function personalRouteKey(k: PersonalKey): string {
  return createHash('sha256').update(JSON.stringify(['personal', k.tenantId, k.memberId, k.spaceId, k.purpose])).digest('hex');
}

/** Spec 043 AC2: SHA-256 over ['authoring', tenant, member, space] (one authoring instance per member and space). */
export function authoringRouteKey(k: { tenantId: string; memberId: string; spaceId: string }): string {
  return createHash('sha256').update(JSON.stringify(['authoring', k.tenantId, k.memberId, k.spaceId])).digest('hex');
}

/** Spec 043: the purpose segment of an authoring instance's workspace (shared by its sessions whatever their purpose, R135). */
export const AUTHORING_WORKSPACE_SEGMENT = 'authoring';

/** Spec 043 AC4: tools of Guling (not data tools) an authoring session sees without the space's allow list. */
export const AUTHORING_GULING_TOOLS: readonly string[] = ['ask_user'];

export interface CompositionInput {
  kernelVersion: string;
  profile: KernelProfile;
  /** Spec 040 AC1 / AC2: baseline (ADR-0014), the personal capability set, or personal without local tools. */
  capabilityPolicy: CompositionPolicy;
  /** The effective plugin set (archive hash and root package). */
  plugins: readonly { sha256: string; name: string; version: string }[];
  /** Spec 040 AC15: instruction hashes of the presets available to this purpose in the space (sorted). */
  presets?: readonly string[];
  domainOnly: boolean;
  executableContent: boolean;
  /** Spec 042 AC6: the member's effective row disables (enters the hash only when non-empty). */
  memberDisabledRows?: readonly string[];
  /** Spec 044 (kernel L1): data rows disabled in the last layer (enter the hash only when non-empty). */
  dataDisabledRows?: readonly string[];
  /** Spec 043 AC9: an authoring instance's trial rows (enter the hash only when non-empty). */
  trials?: readonly { trialId: string; sha256: string; origin: 'draft' | 'review' }[];
  /** Spec 051 revision 2026-11-29: the member's saved plugin settings (enter the hash only when non-empty). */
  pluginConfigs?: readonly { rowId: string; config: Readonly<Record<string, unknown>> }[];
}

const canonical = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(canonical);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.keys(v as object).toSorted().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
};

/** Canonical JSON of the composition; the profile enters as its own hash. */
export function compositionOf(c: CompositionInput): string {
  const profileHash = createHash('sha256').update(JSON.stringify(canonical(c.profile))).digest('hex');
  // v2 (spec 040): every 9.1 instance restarts once, idle, with the personal composition.
  return JSON.stringify(canonical({ v: 2, kernelVersion: c.kernelVersion, profileHash, capabilityPolicy: c.capabilityPolicy, plugins: [...c.plugins].toSorted((a, b) => a.sha256.localeCompare(b.sha256)), presets: [...(c.presets ?? [])].toSorted(), domainOnly: c.domainOnly, executableContent: c.executableContent, ...((c.memberDisabledRows ?? []).length > 0 ? { memberDisabledRows: [...new Set(c.memberDisabledRows)].toSorted() } : {}), ...((c.dataDisabledRows ?? []).length > 0 ? { dataDisabledRows: [...new Set(c.dataDisabledRows)].toSorted() } : {}), ...((c.trials ?? []).length > 0 ? { trials: [...c.trials!].map((t) => ({ trialId: t.trialId, sha256: t.sha256, origin: t.origin })).toSorted((a, b) => a.trialId.localeCompare(b.trialId)) } : {}), ...((c.pluginConfigs ?? []).length > 0 ? { pluginConfigs: [...c.pluginConfigs!].map((x) => ({ rowId: x.rowId, config: x.config })).toSorted((a, b) => (a.rowId < b.rowId ? -1 : 1)) } : {}) }));
}

export function compositionHash(c: CompositionInput): Buffer {
  return createHash('sha256').update(compositionOf(c)).digest();
}

/** Port: whether the effective plugin set of a personal key contains executable content (ADR-0047). */
export interface ExecutableContentSource {
  executable(tenantId: string, memberId: string, spaceId: string, purpose: Purpose): Promise<boolean>;
}

/** 9.1: there is no install source, so nothing is executable (9.3 implements the install table). */
export class NoThirdPartyContent implements ExecutableContentSource {
  async executable(): Promise<boolean> {
    return false;
  }
}

export interface ReachableTool {
  level: DataLevel;
  identifiers?: readonly unknown[] | boolean;
  handleParams?: readonly unknown[] | boolean;
}

export interface PatientDataInput {
  /** Connectors, data plugins and knowledge bases bound to the space (9.1: connectors from the space config). */
  boundDataSources: readonly string[] | undefined;
  /** `maxLevel` of every purpose rule of the access policy. */
  purposeMaxLevels: readonly DataLevel[] | undefined;
  /** Tools reachable from the space. */
  tools: readonly ReachableTool[] | undefined;
}

export type PatientDataReason = 'data-source' | 'purpose-level' | 'tool-level' | 'tool-identifiers' | 'tool-handle-params' | 'unavailable';

const declared = (v: readonly unknown[] | boolean | undefined) => (Array.isArray(v) ? v.length > 0 : v === true);

/** ADR-0044 "出域限制": any condition makes the space involve patient data; unknown inputs count as involved. */
export function involvesPatientData(input: PatientDataInput): { involved: boolean; reasons: PatientDataReason[] } {
  const reasons = new Set<PatientDataReason>();
  if (input.boundDataSources === undefined || input.purposeMaxLevels === undefined || input.tools === undefined) reasons.add('unavailable');
  if ((input.boundDataSources ?? []).length > 0) reasons.add('data-source');
  if ((input.purposeMaxLevels ?? []).some((l) => !LEVELS.includes(l) || levelRank(l) > 0)) reasons.add('purpose-level');
  for (const t of input.tools ?? []) {
    if (!LEVELS.includes(t.level) || levelRank(t.level) > 0) reasons.add('tool-level');
    if (declared(t.identifiers)) reasons.add('tool-identifiers');
    if (declared(t.handleParams)) reasons.add('tool-handle-params');
  }
  const order: PatientDataReason[] = ['data-source', 'purpose-level', 'tool-level', 'tool-identifiers', 'tool-handle-params', 'unavailable'];
  return { involved: reasons.size > 0, reasons: order.filter((r) => reasons.has(r)) };
}

/** JSON-RPC methods a personal instance may send to the tool bus outside a turn; inside a turn `tools/call` is added. */
export const PERSONAL_OUTSIDE_TURN_METHODS: readonly string[] = ['initialize', 'notifications/initialized', 'tools/list', 'ping'];

export const domainOnlyRequired = (patientData: boolean, executable: boolean): boolean => patientData && executable;

/** Tools refused with `egress-flag-stale` when the flag should be on but the instance runs without it (AC8). */
export function staleFlagBlocks(tool: ReachableTool): boolean {
  return levelRank(tool.level) >= levelRank('L2') || declared(tool.identifiers) || declared(tool.handleParams);
}

export type ReturnMode = 'A' | 'B' | 'B2' | 'C';

export interface ExecutorReturnPolicy {
  /** The executor handed out L3 values. */
  handedL3: boolean;
  /** The parent session's model route stays in the domain. */
  parentRouteDomainOnly: boolean;
  /** Access policy flag `l3FreeTextToEgressParent` (ADR-0029). */
  l3FreeTextToEgressParent: boolean;
}

/**
 * ADR-0029 as revised by ADR-0044: a parent in a personal (or, from 9.5, authoring) instance only ever gets
 * structured results (mode C) and the policy flag has no effect there. Other classes keep ADR-0029.
 */
export function allowedExecutorReturnModes(parentClass: InstanceClass, policy: ExecutorReturnPolicy): ReturnMode[] {
  if (parentClass === 'personal' || parentClass === 'authoring') return ['C'];
  if (!policy.handedL3) return ['A', 'C'];
  if (policy.parentRouteDomainOnly) return ['B', 'C'];
  if (policy.l3FreeTextToEgressParent) return ['B2', 'C'];
  return ['C'];
}

/** Session level cap of a personal or authoring instance session: min(purpose rule, L2) (spec 043 AC4 for authoring). */
export function personalLevelCap(purposeMax: DataLevel, instanceClass: InstanceClass | undefined): DataLevel {
  return instanceClass === 'personal' || instanceClass === 'authoring' ? minLevel(purposeMax, PERSONAL_MAX_LEVEL) : purposeMax;
}

/** Spec 043 AC2: an authoring instance always uses domain models only (the gateway derives it from the instance class too). */
export const domainOnlyFor = (instanceClass: InstanceClass, computed: boolean): boolean => instanceClass === 'authoring' || computed;

export type PersonalHostForm = 'dev' | 'production';

export interface PersonalHostState {
  hostId: string;
  /** Usable for new instances: healthy, sandbox available, not draining, form accepted. */
  usable: boolean;
  pinnedTenant: string | null;
  running: number;
  retained: number;
  capacity: number;
}

/**
 * Host choice (design 2 step 5): 1. pinned to this tenant with room; 2. no running instance and no retained data;
 * 3. no running instance but another tenant's retained data (lost on recycle). Never a host running another
 * tenant's instances. `exclude` skips hosts that already lost a pin race this request.
 */
export function chooseHosts(hosts: readonly PersonalHostState[], tenantId: string, exclude: ReadonlySet<string> = new Set()): { hostId: string; recycle: boolean }[] {
  const usable = hosts.filter((h) => h.usable && !exclude.has(h.hostId));
  const pinned = usable.filter((h) => h.pinnedTenant === tenantId && h.running < h.capacity).toSorted((a, b) => a.running - b.running);
  const empty = usable.filter((h) => h.pinnedTenant !== tenantId && h.running === 0 && h.retained === 0);
  const retainedOther = usable.filter((h) => h.pinnedTenant !== tenantId && h.running === 0 && h.retained > 0).toSorted((a, b) => a.retained - b.retained);
  return [...pinned.map((h) => ({ hostId: h.hostId, recycle: false })), ...empty.map((h) => ({ hostId: h.hostId, recycle: true })), ...retainedOther.map((h) => ({ hostId: h.hostId, recycle: true }))];
}

/** Idle rule (design 2): no turn marker on any session and coalesce(last turn end, start) older than the idle time. */
export function isIdle(i: { lastTurnEndedAt: Date | null; startedAt: Date; anyTurnActive: boolean }, idleMinutes: number, now: Date): boolean {
  if (i.anyTurnActive) return false;
  const since = (i.lastTurnEndedAt ?? i.startedAt).getTime();
  return now.getTime() - since >= idleMinutes * 60_000;
}

/** LRU eviction (design 2 "宿主预算驱逐"): the same tenant's retained instance on the host updated longest ago. */
export function evictionCandidate<T extends { id: string; tenantId: string; hostId: string; dataRetained: boolean; status: string; updatedAt: Date }>(rows: readonly T[], tenantId: string, hostId: string): T | undefined {
  return rows.filter((r) => r.tenantId === tenantId && r.hostId === hostId && r.dataRetained && r.status === 'stopped').toSorted((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())[0];
}

// ── Ports of the personal pool (spec 039 design 2, 3.5, 3.6) ────────────────────────────────────────────────────

/** Typed launch parameters (`PersonalLaunch`, runtime-host API). The host never receives OCI, paths or command lines. */
export interface PersonalLaunchSpec {
  instanceId: string;
  /** Spec 043 AC2: bound to the host class by the launcher. */
  instanceClass?: 'personal' | 'authoring';
  capabilityPolicy?: CompositionPolicy;
  kernelVersion: string;
  tenantId: string;
  spaceId: string;
  memberId: string;
  /** `authoring` is the workspace segment of an authoring instance (spec 043, R135). */
  purpose: Purpose | 'authoring';
  quotaMiB: number;
  limits: { memoryMiB: number; pids: number; cpus: number };
  exec: { entry: string; args: string[]; env: Record<string, string> };
  /** The kernel plan's directories, state directories and launch directory (launcher allowlist, kernel review 2). */
  dirs: string[];
  stateDirs: string[];
  launchDir: string;
  instanceSecrets: Record<string, string>;
  files: InstructionFile[];
  profileFiles: { name: string; content: string }[];
  /** Spec 040 AC6: the prepared profile generation mounted entry by entry (personal compositions). */
  profile?: ProfileMount;
  /** Spec 040 AC15: preset instruction hashes of the composition. */
  presets?: string[];
}

export interface ProfileMount {
  generation: number;
  profileDir: string;
  entries: { name: string; kind: 'file' | 'dir' }[];
  present: string[];
  homePatch: string;
}

export interface PrepareRequest {
  generation: number;
  /** Identity and quota: a launcher that does not know the instance yet (first start prepares before it creates) allocates its data. */
  allocation: { spaceId: string; memberId: string; purpose: Purpose | 'authoring'; quotaMiB: number };
  runs: ExecSpec[];
  env: Record<string, string>;
  pnpmRc: Record<string, number>;
  /** The view of this preparation (archive hashes, sorted, unique). */
  view: string[];
}

export interface PrepareResult {
  exit: number;
  ms: number;
  served: { name: string; version: string }[];
  /** Profile entries the launcher found (by lstat) in the prepared generation. */
  present: string[];
  report: string;
}

export type WorkspaceOp = 'quarantine' | 'index-skills' | 'export' | 'reset';

export interface InstructionFile {
  /** Relative to the instance's instruction root, starting with the tenant id. */
  path: string;
  content: string;
}

export type PersonalHostErrorCode = 'budget' | 'conflict' | 'unavailable' | 'invalid' | 'not-found';
export class PersonalHostError extends Error {
  readonly code: PersonalHostErrorCode;
  /** The host's own error code (`host-pinned-elsewhere`, `exists`, `already-pinned`, `host-not-empty`, …), when known. */
  readonly reason: string | undefined;
  constructor(code: PersonalHostErrorCode, message: string, reason?: string) {
    super(message);
    this.name = 'PersonalHostError';
    this.code = code;
    this.reason = reason;
  }
}

export interface PersonalHostHealth {
  sandbox: 'available' | 'unavailable';
  form: PersonalHostForm;
  checks: { userns: boolean; yama: boolean; nsdelegate: boolean };
  draining: boolean;
  pinnedTenant: string | null;
  stampKeyId?: string;
  stampPublicKey?: string;
  instances: number;
}

export interface PersonalHostInfo {
  hostId: string;
  kernelVersion: string;
  /** Spec 043 AC2: `personal-nonprod` hosts take authoring instances only (absent: `personal`). */
  hostClass?: 'personal' | 'personal-nonprod';
}

/** runtime-host (`HOST_CLASS=personal`) client and its external supervisor. */
export interface PersonalHosts {
  hosts(): PersonalHostInfo[];
  /** Spec 043 AC7: packs a workspace directory of an authoring instance (bytes in memory only; served = relay facts). */
  authoringPack?(hostId: string, instanceId: string, dir: string, limits: { files: number; bytes: number }, timeoutMs: number): Promise<{ ok: true; bytes: Buffer; served: { name: string; version: string }[] } | { ok: false; code: string; items: string[] }>;
  /** Spec 043 AC13: the workspace's plugin directories (`index-plugins`, read-only). */
  indexPlugins?(hostId: string, instanceId: string): Promise<{ dirs: { path: string; name: string; version: string }[]; partial: boolean }>;
  health(hostId: string): Promise<PersonalHostHealth>;
  /** The stamp key is registered from this authenticated response (never from the unauthenticated health check). */
  pin(hostId: string, tenantId: string): Promise<{ stampKeyId: string; stampPublicKey: string }>;
  recycle(hostId: string): Promise<void>;
  launch(hostId: string, spec: PersonalLaunchSpec): Promise<StdioChannel>;
  restart(hostId: string, instanceId: string, spec: PersonalLaunchSpec | undefined): Promise<StdioChannel>;
  remove(hostId: string, instanceId: string, keepData: boolean): Promise<void>;
  /**
   * Security re-review NL1: deletes the retained data of a stopped instance; a running instance is refused (409
   * `instance-running`, thrown as a `conflict`) and left untouched. An unknown instance counts as removed.
   */
  removeRetained(hostId: string, instanceId: string): Promise<void>;
  instructions(hostId: string, instanceId: string, files: InstructionFile[]): Promise<void>;
  /** Supervisor verdict of the host container (spec 038 `SUP_MODE: host`). */
  supervisor(hostId: string): Promise<{ instance: string; clean: boolean }>;
  /** Spec 040 AC5: prepare a generation in the profile preparation sandbox (instance stopped). Non-zero exit → result. */
  prepare?(hostId: string, instanceId: string, r: PrepareRequest): Promise<PrepareResult>;
  /** Spec 040 AC5: `--dump-config` in the verify sandbox (60 s hard limit; `invalid` with reason `verify-timeout`). */
  verify?(hostId: string, instanceId: string, r: { generation: number; exec: ExecSpec; profileFiles: { name: string; content: string }[]; profile: ProfileMount }): Promise<{ code: number; stdout: string; ms: number }>;
  /** Spec 040 AC7: delete and recreate dsh-home, home and agents-home (instance stopped). */
  rebuild?(hostId: string, instanceId: string): Promise<void>;
  /**
   * Spec 041 AC13: approved dependency builds of a prepared generation in a sandbox without network, upstream or credentials
   * (300 s). `exec` is the adapter's fixed-shape command for exactly `packages`; failure → `invalid` with reason `build-failed`.
   */
  build?(hostId: string, instanceId: string, r: { generation: number; exec: ExecSpec; packages: { name: string; version: string; integrity: string }[] }): Promise<{ ms: number }>;
  /** Spec 040 AC8 / AC12: a workspace sandbox operation; JSON result (export streams separately). */
  workspaceOp?(hostId: string, instanceId: string, op: Exclude<WorkspaceOp, 'export'>, cwd?: string): Promise<Record<string, unknown>>;
  /** Spec 042 AC10: `read-skill` in the workspace sandbox (workspace and preset directories only, read-only). */
  readSkill?(hostId: string, instanceId: string, cwd: string, name: string): Promise<unknown>;
  /** Spec 040 AC8: workspace tar stream. */
  workspaceExport?(hostId: string, instanceId: string): Promise<ReadableStream<Uint8Array>>;
  dropGenerations?(hostId: string, instanceId: string, keep: number): Promise<void>;
  /** Instance ids the host holds, with retained data or running (startup reconciliation, admin views). */
  list(hostId: string): Promise<{ instanceId: string; dataRetained: boolean; memoryCurrentBytes?: number; dataUsedBytes?: number }[]>;
}

export interface PersonalSettings {
  tenantMax: number;
  memberMax: number;
  idleMinutes: number;
  diskQuotaMiB: number;
}

export interface ReserveRequest {
  /** Spec 043: `authoring` reserves by (tenant, member, space) under the authoring quotas. Default `personal`. */
  instanceClass?: 'personal' | 'authoring';
  key: PersonalKey;
  kernelVersion: string;
  routeKey: string;
  dialect: string;
  compositionHash: Buffer;
  domainOnly: boolean;
  executableContent: boolean;
  /** Usable hosts with their capacity (from health); the store recounts under its locks. */
  hosts: { hostId: string; capacity: number }[];
  /**
   * Kernel review: every configured host serving `kernelVersion` (usable or not). Retained data is only reused when
   * its instance ran this version on one of these hosts; otherwise a new instance is placed.
   */
  versionHosts: readonly string[];
  exclude: ReadonlySet<string>;
  tenantMaxDefault: number;
  diskQuotaDefaultMiB: number;
}

export type ReserveResult =
  | { kind: 'reserved'; instanceId: string; hostId: string; reused: boolean; quotaMiB: number; settings: PersonalSettings }
  | { kind: 'needs-pin'; hostId: string; recycle: boolean };

export interface PersonalIdleState {
  idleMinutes: number;
  lastTurnEndedAt: Date | null;
  startedAt: Date;
  anyTurnActive: boolean;
}

/** Database side of the personal pool (transactions, locks, definer functions). */
export interface PersonalStore {
  /** Tenant row lock, quota counts, host advisory lock and the insert / reuse of the instance row (design 2). */
  reserve(r: ReserveRequest): Promise<ReserveResult>;
  /** Cross-tenant occupancy (`personal_capacity_overview`). */
  overview(): Promise<{ hostId: string; pinnedTenant: string | null; supervisorInstance: string | null; running: number; retained: number }[]>;
  registerPin(hostId: string, tenantId: string, publicKeyPem: string, keyId: string, supervisorInstance: string, hostClass?: 'personal' | 'personal-nonprod'): Promise<void>;
  /**
   * `personal_host_release`: after the host confirmed the wipe, drops the previous tenant's rows and registration. Refuses
   * (throws) when the registration is not the expected one or an instance on the host is live.
   */
  release(hostId: string, expectedTenant: string | null, expectedSupervisor: string | null): Promise<number>;
  /** `runtime_host_unpin`: the host restarted. Refuses unless the registration is the expected one. */
  unpin(hostId: string, expectedTenant: string | null, expectedSupervisor: string | null): Promise<number>;
  markStopped(tenantId: string, instanceId: string, dataRetained: boolean): Promise<void>;
  setPendingComposition(tenantId: string, instanceId: string, pending: boolean): Promise<void>;
  /** Re-reads the composition columns written at a restart with a new composition. */
  setComposition(tenantId: string, instanceId: string, compositionHash: Buffer, domainOnly: boolean, executableContent: boolean): Promise<void>;
  idleState(tenantId: string, instanceId: string): Promise<PersonalIdleState | undefined>;
  /** Same-tenant retained instances on the host, oldest first (LRU eviction). */
  retainedOnHost(tenantId: string, hostId: string): Promise<{ id: string; updatedAt: Date }[]>;
  /** Data evicted: data_retained = false, sessions interrupted, audit `instance.data-evicted`. */
  evicted(tenantId: string, instanceId: string): Promise<void>;
  /** Live personal instances across tenants (startup reconciliation). */
  liveAcrossTenants(): Promise<{ tenantId: string; id: string; hostId: string }[]>;
}
