// Data plugin management and orchestration (spec 044 design 2.8, AC2–AC9, AC14, AC15, AC19): the platform allowlist,
// data source registration and refresh, bindings, tool confirmation, role ceilings and narrowings, restart, the
// orchestration of the tenant's statically pinned data runner (installs, sandboxes, tool observation, crash backoff,
// version switch and drain, revocation, credential echo), the intent/result reconciliation and the session evidence.
// Granting actions audit inside their transaction (an audit failure undoes them); protective actions take effect and
// retry the audit (alerting). The runner is only ever told what the database says; nothing here reads a credential.
import { createHash, randomUUID } from 'node:crypto';
import { INTL, type CryptoSuite } from '@guling/crypto';
import { auditOrAlert, canonicalJson, type AuditEvent, type AuditSink, type Transactor } from '../audit.ts';
import { can, holdsTenantAdminRole, ownsSpace, type Principal } from '../authz.ts';
import type { Clock } from '../clock.ts';
import { DomainError } from '../errors.ts';
import type { GuardOptions } from '../injection-guard.ts';
import { reviewToolMetadata } from '../review-guard.ts';
import { sensitiveFindings } from '../workspace.ts';
import { allowlistEntryProblem, deniedSet, judgeResolution, parseIp, sandboxPortOf, validHostname, type AllowlistEntry, type ResolutionReason } from './addresses.ts';
import { carriesOver, confirmationProblem, effectiveRoles, nextSpaceRoles, observedToolProblem, TOOL_ROLE_NAME, TOOL_ROLES_MAX, toolEffectiveRoles, toolSignature, type Confirmation, type ObservedTool } from './confirmation.ts';
import type { DataDeclaration, DataServerDecl, DataToolDecl } from './declaration.ts';
import { dataSandboxIdOf, installSandboxIdOf, SANDBOX_TIERS, sandboxKeyOf, type SandboxTier } from './mounts.ts';
import { dataRunnerVerdict, type DataRunnerVerdict, type SupervisorVerdict } from './verdict.ts';

// ── Rows and ports ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface AllowlistRow { id: string; tenantId: string; cidr: string; ports: number[]; hostSuffix: string | null; note: string; createdAt: Date }
export type SourceState = 'active' | 'disabled';
export type SourceDisabledReason = ResolutionReason | 'allowlist-removed';
export interface DataSourceRow {
  id: string; name: string; protocol: 'postgresql' | 'https' | 'tls'; hostname: string; port: number; state: SourceState;
  disabledReason: SourceDisabledReason | null; pinned: string[]; pinnedAt: Date; allowlistEntryId: string | null; bindings: number;
}
export interface BindingRow { id: string; installId: string; server: string; source: string; dataSourceId: string; credentialRef: string; createdAt: Date }
export type ToolState = 'pending' | 'confirmed' | 'blocked' | 'write-unsupported';
export interface DataToolRow {
  installId: string; archiveSha256: string; versionSource: 'platform' | 'tenant'; versionId: string; server: string; tool: string;
  declared: DataToolDecl; observed: ObservedTool | null; observedSignature: string | null; state: ToolState; blockedReason: 'tool-blocked' | 'tool-metadata-too-large' | null;
  confirmed: Confirmation | null; confirmedSignature: string | null; confirmedBy: string | null; confirmedAt: Date | null;
}
export type RuntimeState = 'installing' | 'starting' | 'ready' | 'exited' | 'draining' | 'stopped' | 'disabled';
export type RuntimeDisabledReason = 'crash-loop' | 'credential-leak' | 'revoked' | 'source-disabled';
export interface RuntimeRow {
  sandboxKey: string; installId: string; archiveSha256: string; server: string; runnerId: string; state: RuntimeState; failures: number;
  failureTimes: Date[]; nextAttemptAt: Date | null; lastFailureCode: string | null; disabledReason: RuntimeDisabledReason | null;
  credentialLeaks: number; leakedRefs: string[]; specSha256: string | null; retireAfter: Date | null;
  /** Security review L5: when the data plane reported a credential echo (read-only here; cleared by a restart). */
  leakReportedAt?: Date | null;
  /** Spec 024 AC28: the tier the sandbox serves (absent = personal). */
  tier?: SandboxTier;
}
export interface SpaceRolesRow { ceiling: string[] | null; roles: string[] | null }
export interface EvidenceRow { at: Date; callId: string | null; installId: string | null; entryId: string | null; archiveSha256: string | null; server: string | null; tool: string | null; decision: string | null; reason: string | null; level: string | null; redacted: number; handles: number; undeclared: number; resultBytes: number; durationMs: number; kernelVersion: string | null }

/** One data plugin install as the service sees it: the install row joined with its catalog version. */
export interface DataInstall {
  installId: string; scope: 'tenant' | 'space'; spaceId: string | null; source: 'platform' | 'tenant'; entryId: string; versionId: string; archiveSha256: string;
  packageName: string; title: string; declaration: DataDeclaration; versionState: 'published' | 'withdrawn' | 'revoked'; installSuspended: boolean;
  /** The pinned version's version string (spec 045 space view). */
  version?: string;
}

export interface DataPluginRepository {
  allowlistList(actor: string, tenantId: string): Promise<AllowlistRow[]>;
  allowlistPut(actor: string, tenantId: string, e: { cidr: string; ports: number[]; hostSuffix: string | null; note: string }): Promise<AllowlistRow>;
  /** undefined: no such entry. */
  allowlistDelete(actor: string, id: string): Promise<{ tenantId: string; cidr: string; ports: number[] } | undefined>;
  /** The tenant's own entries (no note). */
  allowlistFor(tenantId: string): Promise<AllowlistEntry[]>;
  /** Records the first tenant a runner reports and returns the recorded one. */
  runnerPin(runnerId: string, tenantId: string): Promise<string>;
  sources(tenantId: string): Promise<DataSourceRow[]>;
  insertSource(tenantId: string, s: { id: string; name: string; protocol: string; hostname: string; port: number; pinned: string[]; allowlistEntryId: string; createdBy: string }): Promise<void>;
  updateSource(tenantId: string, id: string, patch: { state: SourceState; disabledReason: SourceDisabledReason | null; pinned?: string[]; allowlistEntryId?: string | null }): Promise<void>;
  /** false: still bound. */
  deleteSource(tenantId: string, id: string): Promise<boolean>;
  bindings(tenantId: string, installId?: string): Promise<BindingRow[]>;
  /** Replaces the install's bindings and credential reference ownership; throws `credential-shared` when a reference belongs to another install. */
  replaceBindings(tenantId: string, installId: string, bindings: readonly { server: string; source: string; dataSourceId: string; credentialRef: string }[], actor: string): Promise<BindingRow[]>;
  tools(tenantId: string, installId: string): Promise<DataToolRow[]>;
  upsertTool(tenantId: string, row: DataToolRow): Promise<void>;
  /** Every confirmed tool of the install back to pending; returns the reopened rows. */
  reopenTools(tenantId: string, installId: string): Promise<DataToolRow[]>;
  spaceRoles(tenantId: string, installId: string, spaceId: string): Promise<SpaceRolesRow | undefined>;
  /** Spec 045: every space's ceiling and narrowing of one install (spaces without a row are absent). */
  spaceRolesOf?(tenantId: string, installId: string): Promise<Map<string, SpaceRolesRow>>;
  /** Spec 056 P1: the install's per-tool role rules (`${server}/${tool}` → roles; absent key = no rule). */
  toolRoleRules?(tenantId: string, installId: string): Promise<Map<string, string[]>>;
  /** Spec 056 P1: writes (roles) or removes (null) one tool's role rule. */
  putToolRoleRule?(tenantId: string, installId: string, server: string, tool: string, roles: string[] | null, actor: string): Promise<void>;
  putSpaceRoles(tenantId: string, installId: string, spaceId: string, r: SpaceRolesRow, actor: string): Promise<void>;
  runtime(tenantId: string): Promise<RuntimeRow[]>;
  putRuntime(tenantId: string, r: RuntimeRow): Promise<void>;
  clearLeakReport(tenantId: string, sandboxKey: string): Promise<void>;
  /** Archive bytes of a data install's pinned version (definer function: visible, not revoked). */
  installArchive(tenantId: string, installId: string): Promise<Buffer | undefined>;
  /** Mount rows of live sessions that still point at (install, sha). */
  liveMounts(tenantId: string, installId: string, archiveSha256: string): Promise<number>;
  sandboxesWithArchive(sha256: string): Promise<{ tenantId: string; sandboxKey: string; runnerId: string; installId: string }[]>;
  unmatchedCalls(tenantId: string, since: Date): Promise<{ callId: string; at: Date }[]>;
  evidence(tenantId: string, sessionId: string, memberId: string, from: Date, to: Date): Promise<EvidenceRow[]>;
  callCounts(tenantId: string, installId: string, since: Date): Promise<{ calls: number; denials: number }>;
  activeTenants(): Promise<string[]>;
}

export class DataRunnerError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface RunnerSandboxView {
  sandboxKey: string; state: 'starting' | 'ready' | 'exited'; restarts: number; credentialLeaks: number;
  /** Spec 046 (security L8): the transport the runner runs the sandbox with (absent = stdio; anything else `unknown`). */
  transport?: 'stdio' | 'http' | 'unknown';
  /** Spec 046: the first termination reason of an exited sandbox. */
  exitReason?: 'process' | 'session-lost' | 'tunnel-abuse';
}
export interface RunnerStateView {
  runnerId: string; tenantId: string; bootNonce: string; interfaceAddresses: string[]; controlSubnets: string[]; sandboxes: RunnerSandboxView[];
  /** Spec 046 AC11: the server transports the runner supports (absent = `['stdio']`). */
  transports?: ('stdio' | 'http')[];
}
export interface SandboxSpec {
  installId: string; tenantId: string; archiveSha256: string; server: string; rootPackage: string; launch: DataServerDecl['launch'];
  env: Record<string, string>; sources: { index: number; hostname: string; port: number; pins: string[] }[]; credentials: { env: string; ref: string }[]; claimsKeys: Record<string, string>;
  /** Spec 046: only for an HTTP server (a stdio spec carries neither field, so its digest is unchanged). */
  transport?: 'http';
  http?: { port: number; path: string };
}

/** server → data runner (data-plugin-runner.yaml); the adapter checks the certificate's tenant and never follows redirects. */
export interface DataRunnerControl {
  state(runnerId: string): Promise<RunnerStateView>;
  resolve(runnerId: string, hostname: string): Promise<{ a: string[]; aaaa: string[] }>;
  install(runnerId: string, archiveSha256: string, bytes: Buffer): Promise<void>;
  putSandbox(runnerId: string, sandboxKey: string, spec: SandboxSpec): Promise<RunnerSandboxView>;
  deleteSandbox(runnerId: string, sandboxKey: string): Promise<void>;
  putPins(runnerId: string, sandboxKey: string, sources: { index: number; pins: string[] }[]): Promise<void>;
  /** Throws DataRunnerError('credential-leak') when the runner refused the list. */
  tools(runnerId: string, sandboxKey: string): Promise<(ObservedTool & { signatureSha256: string; tooLarge: boolean })[]>;
  recycle(runnerId: string): Promise<void>;
}

export interface DataPluginServiceDeps {
  repo: DataPluginRepository;
  /** The deployment suite (spec 021 table A A7: tool signatures, compared with the runner's); default intl. */
  suite?: CryptoSuite;
  /** Data installs of the tenant (install rows ⋈ catalog, kind data, scope tenant / space). */
  installs(tenantId: string): Promise<DataInstall[]>;
  /** Configured runners (DATA_RUNNERS); one per tenant. */
  runners: readonly { runnerId: string; tenantId: string }[];
  control: DataRunnerControl;
  supervisors: ReadonlyMap<string, { verify(): Promise<SupervisorVerdict> }>;
  /** OpenBao metadata only: does `guling/data-sources/<tenant>/<ref>` exist (never reads the value). */
  credentialExists(tenantId: string, ref: string): Promise<boolean>;
  /**
   * Prototype P0-2 (spec 044 revision 2026-11-23): writes `guling/data-sources/<tenant>/<ref>` (field `value`, a new KV
   * version) — write-only, never read back; absent: the console entry answers 503. Errors must never carry the value.
   */
  credentialWrite?(tenantId: string, ref: string, value: string): Promise<void>;
  /** The reference names under `guling/data-sources/<tenant>/` (KV metadata list; never a value). */
  credentialRefs?(tenantId: string): Promise<string[]>;
  /** Claims verification public keys (kid → key; non-secret). */
  claimsKeys(): Promise<Record<string, string>>;
  /** DATA_ALWAYS_DENY (explicit service ranges and host addresses). */
  deploymentDenied: readonly string[];
  audit: AuditSink;
  tx: Transactor;
  clock: Clock;
  log?: (e: Record<string, unknown>) => void;
  guard?: GuardOptions;
  /** Spec 022 AC13: the local supervisor on observed tool metadata (per unit: injection); rejects when unavailable. */
  metadataReview?: (units: string[]) => Promise<boolean[]>;
  drainMinutes?: number;
  /** Space roles defined for a space (role names a member may carry there). */
  spaceRoleNames?(tenantId: string, spaceId: string): Promise<string[] | undefined>;
  /** Spec 056 P1: role names defined anywhere in the tenant (`member` plus every space member's roles). */
  tenantRoleNames?(tenantId: string): Promise<string[]>;
  /** Evidence: the session's reported tool call and the adapter of a kernel version. */
  toolCall?(tenantId: string, sessionId: string, toolCallId: string): Promise<{ name: string; startedAt: Date; updatedAt: Date } | undefined>;
  adapter?(kernelVersion: string): { mountedToolName(mount: string, tool: string): string; toolOrigin(name: string): { kind: string; server?: string } } | undefined;
  sessionOwner?(tenantId: string, sessionId: string): Promise<string | undefined>;
  /** Spec 045: the tenant's spaces (all, disabled included, at most `limit`) and its space disables by root package name. */
  /** `limit` caps the spaces and `disablesLimit` the space disables (each read with cap + 1; over the cap 503). */
  spaceDirectory?(tenantId: string, limit: number, disablesLimit: number): Promise<{ spaces: { id: string; name: string; status: 'active' | 'disabled' }[]; disables: { id: string; spaceId: string; packageName: string }[] }>;
}

/** Spec 045 design 2.5: caps of the data plugin space views (read cap + 1, over it 503, never truncated). */
export const DATA_SPACES_CAP = 500;
export const SPACE_DATA_PLUGINS_CAP = 200;
export const SPACE_DATA_TOOLS_CAP = 200;
/** Spec 045 (security review L1): space disables read by the space views. */
export const SPACE_DISABLES_CAP = 2000;
const tooLarge = () => new DomainError('unavailable', '数量超过控制台可显示的上限，请联系运维', { publicCode: 'result-too-large' });
const dataUnavailable = (cause?: unknown) => new DomainError('unavailable', '数据插件暂不可用', { publicCode: 'data-plugins-unavailable', cause });

const BACKOFF_MS = [1_000, 5_000, 30_000, 120_000, 300_000];
const CRASH_WINDOW_MS = 10 * 60_000;
const CRASH_LIMIT = 5;
export const EVIDENCE_NOTE = '实例报告的调用与网关记录按工具名与时间对应，对应关系不可验证；来自个人实例的调用无法区分是成员、模型还是插件代码发起';

const forbidden = () => new DomainError('forbidden', '无权执行此操作', { publicCode: 'data-plugin-forbidden' });
const notFound = () => new DomainError('not-found', '对象不存在', { publicCode: 'not-found' });
const runnerUnavailable = () => new DomainError('unavailable', '本单位的数据插件运行器暂时不可用，数据源未登记或刷新。请稍后重试；持续出现请联系平台管理员在控制台"数据插件运行器"页查看监督判定', { publicCode: 'data-runner-unavailable' });
/** Prototype P0-2 (b): no runner is pinned to the tenant at all — a deployment step, not a transient failure. */
const runnerUnassigned = () => new DomainError('unavailable', '本单位还没有分配数据插件运行器，暂时不能登记数据源。请联系平台管理员为本单位部署并固定一个运行器（运行器按单位静态固定，控制台"数据插件运行器"页可查看）', { publicCode: 'data-runner-unavailable' });
const credentialStoreUnavailable = () => new DomainError('unavailable', '凭据服务暂不可用，凭据未写入；请稍后重试，持续出现请联系运维检查 OpenBao', { publicCode: 'credential-store-unavailable' });
export const CREDENTIAL_REF = /^[a-z0-9][a-z0-9-]{2,62}$/;
/** 8–4096 characters, no whitespace or control characters (the CLI's rule, relaxed in length for real accounts). */
export const credentialValueOk = (v: unknown): v is string => typeof v === 'string' && v.length >= 8 && v.length <= 4096 && !/[\s\p{Cc}\p{Cf}]/u.test(v);
export const CREDENTIAL_REFS_CAP = 500;
const auditFailed = () => new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable' });
const normBindings = (l: readonly { server: string; source: string; dataSourceId: string; credentialRef: string }[]) => canonicalJson(l.map((b) => [b.server, b.source, b.dataSourceId, b.credentialRef]).toSorted());
const sha = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');

/** Placeholders `${source:<name>:host|port}` → registered hostname / sandbox port (declaration rules already checked them). */
export function substituteEnv(env: Readonly<Record<string, string>>, sources: ReadonlyMap<string, { hostname: string; port: number }>): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    let bad = false;
    out[k] = v.replace(/\$\{source:([a-z][a-z0-9_-]{0,31}):(host|port)\}/g, (_m, name: string, part: string) => {
      const s = sources.get(name);
      if (s === undefined) {
        bad = true;
        return '';
      }
      return part === 'host' ? s.hostname : String(sandboxPortOf(s.port));
    });
    if (bad || out[k]!.includes('${')) return undefined;
  }
  return out;
}

export class DataPluginService {
  private readonly d: DataPluginServiceDeps;
  private readonly log: (e: Record<string, unknown>) => void;
  /** Runner observations (in memory): the last supervisor instance, the last reported interface addresses and subnets. */
  private readonly runnerSeen = new Map<string, { instance?: string; addresses: string[]; subnets: string[]; verdict: DataRunnerVerdict; pinOk: boolean; sandboxes: number; pinned?: string }>();
  private readonly pendingAudits: AuditEvent[] = [];
  private unmatchedSince: Date;
  private readonly alertedCalls = new Set<string>();
  /** Spec 046: last `data-runner.transport-unsupported` alert per runner (at most hourly). */
  private readonly transportAlerts = new Map<string, number>();

  constructor(d: DataPluginServiceDeps) {
    this.d = d;
    this.log = d.log ?? (() => undefined);
    this.unmatchedSince = new Date(d.clock.now().getTime() - 60 * 60_000);
  }

  // ── Platform: allowlist and runners ─────────────────────────────────────────────────────────────────────────────

  /** Spec 048 (D5): the platform data network actions go through `authz.can`; the public error stays `data-plugin-forbidden`. */
  private requirePlatform(p: Principal, action: 'platform.data.allowlist' | 'platform.data.runners'): void {
    if (!can(p, action)) throw forbidden();
  }

  private denied(runnerId?: string) {
    const seen = runnerId === undefined ? undefined : this.runnerSeen.get(runnerId);
    return deniedSet(this.d.deploymentDenied, seen?.addresses ?? [], seen?.subnets ?? []);
  }

  async listAllowlist(p: Principal, tenantId: string): Promise<AllowlistRow[]> {
    this.requirePlatform(p, 'platform.data.allowlist');
    return this.d.repo.allowlistList(p.memberId, tenantId);
  }

  async createAllowlistEntry(p: Principal, input: { tenantId: string; cidr: string; ports: number[]; hostSuffix?: string; note?: string }): Promise<AllowlistRow> {
    this.requirePlatform(p, 'platform.data.allowlist');
    const entry = { cidr: input.cidr.trim(), ports: [...new Set(input.ports)].toSorted((a, b) => a - b), hostSuffix: input.hostSuffix?.trim().toLowerCase() || null, note: input.note ?? '' };
    const problem = allowlistEntryProblem(entry, this.denied());
    if (problem !== undefined) throw new DomainError('invalid', '允许清单条目不合法', { publicCode: 'allowlist-entry-invalid', details: [problem] });
    if (entry.note !== '' && sensitiveFindings(entry.note).length > 0) throw new DomainError('invalid', '说明中含敏感数据', { publicCode: 'text-sensitive' });
    return this.granting(input.tenantId, async () => {
      const row = await this.d.repo.allowlistPut(p.memberId, input.tenantId, entry).catch((error: unknown) => {
        if (String((error as Error).message).includes('tenant-not-found')) throw notFound();
        throw error;
      });
      await this.d.audit.record({ type: 'data-allowlist.changed', tenantId: input.tenantId, actor: p.memberId, target: row.id, after: { entryId: row.id, cidr: row.cidr, ports: row.ports, op: 'add' } });
      return row;
    });
  }

  async deleteAllowlistEntry(p: Principal, id: string): Promise<void> {
    this.requirePlatform(p, 'platform.data.allowlist');
    const gone = await this.d.repo.allowlistDelete(p.memberId, id);
    if (gone === undefined) throw notFound();
    await this.protective({ type: 'data-allowlist.changed', tenantId: gone.tenantId, actor: p.memberId, target: id, after: { entryId: id, cidr: gone.cidr, ports: gone.ports, op: 'delete' } });
    // Sources no longer covered (judged on their pinned addresses) are disabled at once, their sandboxes stopped.
    const allowlist = await this.d.tx.inTenant(gone.tenantId, () => this.d.repo.allowlistFor(gone.tenantId));
    const runner = this.runnerOf(gone.tenantId);
    for (const s of await this.d.tx.inTenant(gone.tenantId, () => this.d.repo.sources(gone.tenantId))) {
      if (s.state !== 'active') continue;
      const j = judgeResolution(this.split(s.hostname, s.port, s.pinned), allowlist, this.denied(runner?.runnerId));
      if (!j.ok) await this.disableSource(gone.tenantId, s, 'allowlist-removed');
    }
  }

  async listRunners(p: Principal): Promise<{ runnerId: string; tenantId: string | null; verdict: DataRunnerVerdict; sandboxes: number; pinMatches: boolean }[]> {
    this.requirePlatform(p, 'platform.data.runners');
    const out = [];
    for (const r of this.d.runners) {
      const seen = this.runnerSeen.get(r.runnerId);
      const pinned = seen?.pinned;
      out.push({ runnerId: r.runnerId, tenantId: pinned ?? null, verdict: seen?.verdict ?? 'unavailable', sandboxes: seen?.sandboxes ?? 0, pinMatches: (seen?.pinOk ?? false) && pinned === r.tenantId });
    }
    return out;
  }

  // ── Tenant admin: data sources ──────────────────────────────────────────────────────────────────────────────────

  private requireAdmin(p: Principal): void {
    if (!holdsTenantAdminRole(p)) throw forbidden();
  }

  private runnerOf(tenantId: string) {
    return this.d.runners.find((r) => r.tenantId === tenantId);
  }

  private split(hostname: string, port: number, addrs: readonly string[]) {
    const a: string[] = [];
    const aaaa: string[] = [];
    for (const x of addrs) (parseIp(x)?.family === 6 && x.includes(':') ? aaaa : a).push(x);
    return { hostname, port, a, aaaa };
  }

  // ── Tenant admin: data source credentials (write-only) ──────────────────────────────────────────────────────────

  async listCredentialRefs(p: Principal): Promise<string[]> {
    this.requireAdmin(p);
    if (this.d.credentialRefs === undefined) throw credentialStoreUnavailable();
    let refs: string[];
    try {
      refs = await this.d.credentialRefs(p.tenantId);
    } catch {
      throw credentialStoreUnavailable();
    }
    const valid = refs.filter((r) => CREDENTIAL_REF.test(r)).toSorted();
    if (valid.length > CREDENTIAL_REFS_CAP) throw tooLarge();
    return valid;
  }

  /**
   * Grant (fail closed): the audit row (reference only) and the OpenBao write in one tenant transaction — an audit failure
   * writes nothing, a write failure rolls the audit back. The value never reaches a log, an error or the audit.
   */
  async putCredential(p: Principal, ref: string, value: unknown): Promise<void> {
    this.requireAdmin(p);
    if (!CREDENTIAL_REF.test(ref) || !credentialValueOk(value)) throw new DomainError('invalid', '凭据引用或凭据值不合法：引用为 3–63 位小写字母、数字或连字符；值为 8–4096 个字符，不含空格、换行等空白或控制字符', { publicCode: 'credential-invalid' });
    const write = this.d.credentialWrite;
    if (write === undefined) throw credentialStoreUnavailable();
    await this.granting(p.tenantId, async () => {
      await this.d.audit.record({ type: 'data-credential.written', tenantId: p.tenantId, actor: p.memberId, target: ref, after: { credentialRef: ref } });
      try {
        await write(p.tenantId, ref, value);
      } catch {
        throw credentialStoreUnavailable();
      }
    });
    this.log({ event: 'data-credential.written', tenantId: p.tenantId, credentialRef: ref });
  }

  async listSources(p: Principal): Promise<DataSourceRow[]> {
    this.requireAdmin(p);
    return this.d.tx.inTenant(p.tenantId, () => this.d.repo.sources(p.tenantId));
  }

  /** The runner's DNS answer judged by the server (design 2.2); failures and refusals only as reason codes. */
  private async resolveAndJudge(tenantId: string, hostname: string, port: number): Promise<{ ok: true; entryId: string; pins: string[] } | { ok: false; reason: ResolutionReason } | 'runner-unavailable'> {
    const runner = this.runnerOf(tenantId);
    if (runner === undefined) return 'runner-unavailable';
    let answer: { a: string[]; aaaa: string[] };
    try {
      // The runner's interface addresses join the denied set (refreshed on every state read). Security review L3: a runner
      // whose pin or supervisor verdict is not usable never answers a DNS question for the server.
      const seen = await this.observeRunner(runner);
      if (!seen.usable) return 'runner-unavailable';
      answer = await this.d.control.resolve(runner.runnerId, hostname);
    } catch {
      return 'runner-unavailable';
    }
    const allowlist = await this.d.tx.inTenant(tenantId, () => this.d.repo.allowlistFor(tenantId));
    return judgeResolution({ hostname, port, a: answer.a, aaaa: answer.aaaa }, allowlist, this.denied(runner.runnerId));
  }

  async registerSource(p: Principal, input: { name: string; protocol: 'postgresql' | 'https' | 'tls'; hostname: string; port: number }): Promise<DataSourceRow> {
    this.requireAdmin(p);
    const hostname = input.hostname.trim().toLowerCase();
    if (!validHostname(hostname)) throw new DomainError('invalid', '主机名不合法', { publicCode: 'hostname-invalid' });
    if (input.name.trim() === '' || sensitiveFindings(input.name).length > 0) throw new DomainError('invalid', '名称不合法', { publicCode: 'invalid' });
    const existing = await this.d.tx.inTenant(p.tenantId, () => this.d.repo.sources(p.tenantId));
    if (existing.some((s) => s.hostname === hostname && s.port === input.port)) throw new DomainError('conflict', '该数据源已登记', { publicCode: 'source-exists' });
    if (existing.some((s) => s.name === input.name)) throw new DomainError('conflict', '名称已被使用', { publicCode: 'source-exists' });
    if (this.runnerOf(p.tenantId) === undefined) throw runnerUnassigned();
    const j = await this.resolveAndJudge(p.tenantId, hostname, input.port);
    if (j === 'runner-unavailable') throw runnerUnavailable();
    if (!j.ok) {
      // Security L11: the caller sees the generic code; the specific reason only in the audit (protective).
      await this.protective({ type: 'data-source.rejected', tenantId: p.tenantId, actor: p.memberId, target: hostname, after: { hostname, port: input.port, reason: j.reason } });
      throw new DomainError('unprocessable', '该数据源不在允许范围内', { publicCode: 'source-not-allowed' });
    }
    const id = randomUUID();
    await this.granting(p.tenantId, async () => {
      await this.d.repo.insertSource(p.tenantId, { id, name: input.name, protocol: input.protocol, hostname, port: input.port, pinned: j.pins, allowlistEntryId: j.entryId, createdBy: p.memberId });
      await this.d.audit.record({ type: 'data-source.registered', tenantId: p.tenantId, actor: p.memberId, target: id, after: { sourceId: id, hostname, port: input.port, pinned: j.pins } });
    });
    return (await this.d.tx.inTenant(p.tenantId, () => this.d.repo.sources(p.tenantId))).find((s) => s.id === id)!;
  }

  async deleteSource(p: Principal, id: string): Promise<void> {
    this.requireAdmin(p);
    const s = (await this.d.tx.inTenant(p.tenantId, () => this.d.repo.sources(p.tenantId))).find((x) => x.id === id);
    if (s === undefined) throw notFound();
    if (!(await this.d.tx.inTenant(p.tenantId, () => this.d.repo.deleteSource(p.tenantId, id)))) throw new DomainError('conflict', '数据源仍被绑定', { publicCode: 'source-in-use' });
    await this.protective({ type: 'data-source.deleted', tenantId: p.tenantId, actor: p.memberId, target: id, after: { sourceId: id, hostname: s.hostname, port: s.port } });
  }

  async refreshSource(p: Principal, id: string): Promise<DataSourceRow> {
    this.requireAdmin(p);
    const s = (await this.d.tx.inTenant(p.tenantId, () => this.d.repo.sources(p.tenantId))).find((x) => x.id === id);
    if (s === undefined) throw notFound();
    if (this.runnerOf(p.tenantId) === undefined) throw runnerUnassigned();
    if ((await this.refreshOne(p.tenantId, s, p.memberId)) === 'runner-unavailable') throw runnerUnavailable();
    return (await this.d.tx.inTenant(p.tenantId, () => this.d.repo.sources(p.tenantId))).find((x) => x.id === id)!;
  }

  /** Scheduled refresh (DATA_SOURCE_REFRESH_MINUTES): every source of every tenant with a runner. */
  async refreshAll(): Promise<void> {
    for (const r of this.d.runners) {
      const sources = await this.d.tx.inTenant(r.tenantId, () => this.d.repo.sources(r.tenantId)).catch(() => []);
      for (const s of sources) await this.refreshOne(r.tenantId, s, 'system').catch((error: unknown) => this.log({ level: 'warn', event: 'data-source.refresh-failed', tenantId: r.tenantId, sourceId: s.id, error: String(error).slice(0, 200) }));
    }
  }

  private async refreshOne(tenantId: string, s: DataSourceRow, actor: string): Promise<'ok' | 'disabled' | 'runner-unavailable'> {
    const j = await this.resolveAndJudge(tenantId, s.hostname, s.port);
    if (j === 'runner-unavailable') {
      // Pins kept, the source stays as it is (AC3).
      this.log({ level: 'alert', event: 'data-source.refresh-unavailable', tenantId, sourceId: s.id });
      return 'runner-unavailable';
    }
    if (!j.ok) {
      if (s.state === 'active') await this.disableSource(tenantId, s, j.reason, actor);
      return 'disabled';
    }
    const changed = canonicalJson(j.pins) !== canonicalJson([...s.pinned].toSorted());
    if (!changed && s.state === 'active') return 'ok';
    await this.d.tx.inTenant(tenantId, () => this.d.repo.updateSource(tenantId, s.id, { state: 'active', disabledReason: null, pinned: j.pins, allowlistEntryId: j.entryId }));
    await this.protective({ type: 'data-source.repinned', tenantId, actor, target: s.id, after: { sourceId: s.id, hostname: s.hostname, port: s.port, pinned: j.pins, reenabled: s.state !== 'active' } });
    if (changed) await this.pushPins(tenantId, s.id, j.pins);
    return 'ok';
  }

  /** New pins to every sandbox bound to the source (new connections use them at once). */
  private async pushPins(tenantId: string, sourceId: string, pins: string[]): Promise<void> {
    const runtime = await this.d.tx.inTenant(tenantId, () => this.d.repo.runtime(tenantId));
    const bindings = await this.d.tx.inTenant(tenantId, () => this.d.repo.bindings(tenantId));
    for (const r of runtime.filter((x) => x.state === 'ready' || x.state === 'draining')) {
      const mine = this.sourceIndexes(bindings.filter((b) => b.installId === r.installId && b.server === r.server));
      const index = mine.get(sourceId);
      if (index === undefined) continue;
      await this.d.control.putPins(r.runnerId, r.sandboxKey, [{ index, pins }]).catch((error: unknown) => this.log({ level: 'warn', event: 'data-source.pins-push-failed', tenantId, sandboxKey: r.sandboxKey, error: String(error).slice(0, 120) }));
    }
  }

  private async disableSource(tenantId: string, s: DataSourceRow, reason: SourceDisabledReason, actor = 'system'): Promise<void> {
    await this.d.tx.inTenant(tenantId, () => this.d.repo.updateSource(tenantId, s.id, { state: 'disabled', disabledReason: reason }));
    await this.protective({ type: 'data-source.disabled', tenantId, actor, target: s.id, after: { sourceId: s.id, hostname: s.hostname, port: s.port, reason } });
    this.log({ level: 'alert', event: 'data-source.disabled', tenantId, sourceId: s.id, reason });
    // Stop every sandbox bound to it (protective; the next reconcile keeps them stopped while the source is disabled).
    const bindings = await this.d.tx.inTenant(tenantId, () => this.d.repo.bindings(tenantId));
    const affected = new Set(bindings.filter((b) => b.dataSourceId === s.id).map((b) => `${b.installId}\u0000${b.server}`));
    for (const r of await this.d.tx.inTenant(tenantId, () => this.d.repo.runtime(tenantId))) {
      if (affected.has(`${r.installId}\u0000${r.server}`) && r.state !== 'stopped' && r.state !== 'disabled') await this.stopSandbox(tenantId, r, 'source-disabled');
    }
  }

  // ── Tenant admin: plugins, bindings, confirmation, roles, restart ───────────────────────────────────────────────

  private async install(tenantId: string, installId: string): Promise<DataInstall> {
    const i = (await this.d.installs(tenantId)).find((x) => x.installId === installId);
    if (i === undefined) throw notFound();
    return i;
  }

  private sourceIndexes(bindings: readonly BindingRow[]): Map<string, number> {
    const out = new Map<string, number>();
    for (const b of [...bindings].toSorted((x, y) => x.source.localeCompare(y.source))) if (!out.has(b.dataSourceId)) out.set(b.dataSourceId, out.size);
    return out;
  }

  private bindingsComplete(i: DataInstall, bindings: readonly BindingRow[], server?: string): boolean {
    return i.declaration.servers.filter((s) => server === undefined || s.serverName === server).every((s) => s.sources.every((src) => bindings.some((b) => b.installId === i.installId && b.server === s.serverName && b.source === src.name)));
  }

  async listPlugins(p: Principal): Promise<Record<string, unknown>[]> {
    this.requireAdmin(p);
    const out = [];
    for (const i of await this.d.installs(p.tenantId)) out.push(await this.summary(p.tenantId, i));
    return out;
  }

  private async summary(tenantId: string, i: DataInstall): Promise<Record<string, unknown>> {
    const [bindings, tools, runtime, counts] = await this.d.tx.inTenant(tenantId, async () => [
      await this.d.repo.bindings(tenantId, i.installId), await this.d.repo.tools(tenantId, i.installId), await this.d.repo.runtime(tenantId),
      await this.d.repo.callCounts(tenantId, i.installId, new Date(this.d.clock.now().getTime() - 24 * 3600_000)),
    ] as const);
    const current = tools.filter((t) => t.archiveSha256 === i.archiveSha256);
    const rt = runtime.filter((r) => r.installId === i.installId && r.archiveSha256 === i.archiveSha256);
    const disabled = rt.find((r) => r.state === 'disabled');
    const sandbox = rt.length === 0 ? 'none' : disabled !== undefined ? 'disabled' : rt.every((r) => r.state === 'ready') ? 'ready' : (rt.find((r) => r.state !== 'ready')?.state ?? 'none');
    return {
      installId: i.installId, entryId: i.entryId, title: i.title, versionId: i.versionId, archiveSha256: i.archiveSha256, scope: i.scope, ...(i.spaceId === null ? {} : { spaceId: i.spaceId }),
      bindingsComplete: this.bindingsComplete(i, bindings),
      tools: { pending: current.filter((t) => t.state === 'pending').length, confirmed: current.filter((t) => t.state === 'confirmed').length, blocked: current.filter((t) => t.state === 'blocked').length, writeUnsupported: current.filter((t) => t.state === 'write-unsupported').length },
      sandbox, ...(disabled?.disabledReason ? { disabledReason: disabled.disabledReason } : {}), calls24h: counts.calls, denials24h: counts.denials,
    };
  }

  async getPlugin(p: Principal, installId: string): Promise<Record<string, unknown>> {
    this.requireAdmin(p);
    const i = await this.install(p.tenantId, installId);
    const s = await this.summary(p.tenantId, i);
    const [tools, bindings] = await this.d.tx.inTenant(p.tenantId, async () => [await this.d.repo.tools(p.tenantId, installId), await this.d.repo.bindings(p.tenantId, installId)] as const);
    const toolList = i.declaration.servers.flatMap((srv) => srv.tools.map((decl) => {
      const t = tools.find((x) => x.archiveSha256 === i.archiveSha256 && x.server === srv.serverName && x.tool === decl.name);
      return {
        server: srv.serverName, tool: decl.name, state: t?.state ?? (decl.kind === 'write' ? 'write-unsupported' : 'pending'), declared: decl,
        ...(t?.observedSignature ? { observedSignatureSha256: t.observedSignature } : {}),
        ...(t?.observed?.description === undefined ? {} : { observedDescription: t.observed.description.slice(0, 2048) }),
        ...(t?.observed?.inputSchema !== undefined && typeof t.observed.inputSchema === 'object' && t.observed.inputSchema !== null ? { observedInputSchema: t.observed.inputSchema } : {}),
        ...(t?.confirmed && t.confirmedSignature ? { confirmed: { ...t.confirmed, signatureSha256: t.confirmedSignature } } : {}),
        ...(t?.confirmedAt ? { confirmedAt: t.confirmedAt.toISOString() } : {}),
      };
    }));
    return { ...s, declaration: i.declaration, toolList, bindings: bindings.map((b) => this.bindingDto(b)) };
  }

  private bindingDto(b: BindingRow) {
    return { bindingId: b.id, server: b.server, source: b.source, dataSourceId: b.dataSourceId, credentialRef: b.credentialRef, accountAck: true, createdAt: b.createdAt.toISOString() };
  }

  async putBindings(p: Principal, installId: string, input: readonly { server: string; source: string; dataSourceId: string; credentialRef: string; accountAck: boolean }[]): Promise<Record<string, unknown>[]> {
    this.requireAdmin(p);
    const i = await this.install(p.tenantId, installId);
    if (input.some((b) => b.accountAck !== true)) throw new DomainError('invalid', '请确认该账号为最小权限的只读账号', { publicCode: 'account-ack-required' });
    const seen = new Set<string>();
    for (const b of input) {
      const srv = i.declaration.servers.find((s) => s.serverName === b.server);
      const key = `${b.server}\u0000${b.source}`;
      if (srv === undefined || !srv.sources.some((s) => s.name === b.source) || seen.has(key)) throw new DomainError('invalid', '绑定与数据声明不符', { publicCode: 'invalid', details: [key.replace('\u0000', '/')] });
      seen.add(key);
    }
    const sources = await this.d.tx.inTenant(p.tenantId, () => this.d.repo.sources(p.tenantId));
    for (const b of input) {
      const s = sources.find((x) => x.id === b.dataSourceId);
      if (s === undefined || s.state !== 'active') throw new DomainError('invalid', '数据源不存在或已停用', { publicCode: 'invalid', details: ['dataSourceId'] });
    }
    for (const ref of new Set(input.map((b) => b.credentialRef))) {
      let exists: boolean;
      try {
        exists = await this.d.credentialExists(p.tenantId, ref);
      } catch {
        throw new DomainError('unavailable', '凭据服务暂不可用', { publicCode: 'data-runner-unavailable' });
      }
      if (!exists) throw new DomainError('unprocessable', '凭据引用不存在', { publicCode: 'credential-missing', details: [ref] });
    }
    const before = await this.d.tx.inTenant(p.tenantId, () => this.d.repo.bindings(p.tenantId, installId));
    if (normBindings(before) === normBindings(input)) return before.map((b) => this.bindingDto(b));
    const rows = await this.granting(p.tenantId, async () => {
      const r = await this.d.repo.replaceBindings(p.tenantId, installId, input.map((b) => ({ server: b.server, source: b.source, dataSourceId: b.dataSourceId, credentialRef: b.credentialRef })), p.memberId);
      for (const b of input) await this.d.audit.record({ type: 'data-binding.changed', tenantId: p.tenantId, actor: p.memberId, target: installId, after: { installId, server: b.server, source: b.source, dataSourceId: b.dataSourceId, credentialRef: b.credentialRef } });
      // Security M3: the same tool on another data source returns other data — every confirmation reopens.
      for (const t of await this.d.repo.reopenTools(p.tenantId, installId)) await this.d.audit.record({ type: 'data-tool.reopened', tenantId: p.tenantId, actor: p.memberId, target: installId, after: { installId, archiveSha256: t.archiveSha256, server: t.server, tool: t.tool, signature: t.observedSignature, reason: 'binding-changed' } });
      return r;
    });
    // Rebuild with the new bindings (the next reconcile notices the spec change).
    void i;
    this.kick(p.tenantId);
    return rows.map((b) => this.bindingDto(b));
  }

  async confirmTool(p: Principal, installId: string, server: string, tool: string, input: Confirmation & { signatureSha256: string }): Promise<Record<string, unknown>> {
    this.requireAdmin(p);
    const i = await this.install(p.tenantId, installId);
    const decl = i.declaration.servers.find((s) => s.serverName === server)?.tools.find((t) => t.name === tool);
    if (decl === undefined) throw notFound();
    if (decl.kind === 'write') throw new DomainError('conflict', '写工具暂不支持', { publicCode: 'write-unsupported' });
    const { signatureSha256, ...confirmation } = input;
    const loosened = confirmationProblem(decl, confirmation);
    if (loosened !== undefined) throw new DomainError('invalid', '确认值只能收紧声明', { publicCode: 'confirmation-loosens', details: [loosened] });
    const row = (await this.d.tx.inTenant(p.tenantId, () => this.d.repo.tools(p.tenantId, installId))).find((t) => t.archiveSha256 === i.archiveSha256 && t.server === server && t.tool === tool);
    if (row?.state === 'blocked') throw new DomainError('conflict', '该工具不可确认', { publicCode: row.blockedReason ?? 'tool-blocked' });
    if (row === undefined || row.observedSignature === null || row.observedSignature !== signatureSha256) throw new DomainError('conflict', '工具已变化，请刷新后重新确认', { publicCode: 'signature-changed' });
    const confirmed: Confirmation = { level: confirmation.level, purposes: [...confirmation.purposes].toSorted(), scopeSupport: confirmation.scopeSupport, ...(confirmation.fieldLevels === undefined ? {} : { fieldLevels: confirmation.fieldLevels }), ...(confirmation.identifiers === undefined ? {} : { identifiers: confirmation.identifiers }), ...(confirmation.handleParams === undefined ? {} : { handleParams: confirmation.handleParams }), ...(confirmation.claimsAccepted === true ? { claimsAccepted: true } : {}) };
    const at = this.d.clock.now();
    await this.granting(p.tenantId, async () => {
      await this.d.repo.upsertTool(p.tenantId, { ...row, state: 'confirmed', confirmed, confirmedSignature: signatureSha256, confirmedBy: p.memberId, confirmedAt: at });
      await this.d.audit.record({ type: 'data-tool.confirmed', tenantId: p.tenantId, actor: p.memberId, target: installId, after: { installId, archiveSha256: i.archiveSha256, server, tool, signature: signatureSha256, level: confirmed.level, purposes: confirmed.purposes, scopeSupport: confirmed.scopeSupport, claimsAccepted: confirmed.claimsAccepted === true } });
    });
    return { server, tool, state: 'confirmed', declared: decl, observedSignatureSha256: signatureSha256, confirmed: { ...confirmed, signatureSha256 }, confirmedAt: at.toISOString() };
  }

  async putSpaceRoles(p: Principal, spaceId: string, installId: string, put: { ceilingRoles?: string[] | null; roles?: string[] | null }): Promise<{ installId: string; spaceId: string; ceilingRoles: string[] | null; roles: string[] | null; effectiveRoles: string[] | null }> {
    const admin = holdsTenantAdminRole(p);
    const owner = (p.spaceRoles.get(spaceId) ?? []).includes('space_owner');
    if (!admin && !owner) throw forbidden();
    const i = await this.install(p.tenantId, installId).catch(() => undefined);
    if (i === undefined || (i.scope === 'space' && i.spaceId !== spaceId)) throw notFound();
    const known = await this.d.spaceRoleNames?.(p.tenantId, spaceId);
    if (known === undefined) throw notFound();
    for (const r of [...(put.ceilingRoles ?? []), ...(put.roles ?? [])]) if (!known.includes(r)) throw new DomainError('invalid', '角色不存在于该空间', { publicCode: 'roles-invalid', details: [r] });
    return this.granting(p.tenantId, async () => {
      const current = (await this.d.repo.spaceRoles(p.tenantId, installId, spaceId)) ?? { ceiling: null, roles: null };
      const next = nextSpaceRoles(current, put, admin ? 'tenant-admin' : 'space-owner');
      if ('problem' in next) throw next.problem === 'forbidden' ? forbidden() : new DomainError('invalid', '角色超出租户管理员设定的上限', { publicCode: 'roles-invalid' });
      await this.d.repo.putSpaceRoles(p.tenantId, installId, spaceId, { ceiling: next.ceiling, roles: next.roles }, p.memberId);
      await this.d.audit.record({ type: 'data-plugin.space-roles', tenantId: p.tenantId, actor: p.memberId, target: installId, after: { installId, spaceId, ceilingRoles: next.ceiling, roles: next.roles, ...(next.narrowedByCeiling ? { narrowedBy: 'ceiling' } : {}) } });
      return { installId, spaceId, ceilingRoles: next.ceiling, roles: next.roles, effectiveRoles: effectiveRoles(next.ceiling, next.roles) };
    });
  }

  /**
   * Spec 056 P1: a data tool's role whitelist (tenant admins only). `roles` null removes the rule (the space's effective
   * roles apply unchanged); an array keeps only those roles — intersected with every space's ceiling and narrowing, so it
   * can only narrow. The tool must be declared by the install; roles must be defined in the tenant. Audit in the same
   * transaction (failure refuses the change).
   */
  async putToolRoles(p: Principal, installId: string, server: string, tool: string, roles: string[] | null): Promise<{ installId: string; server: string; tool: string; roles: string[] | null }> {
    this.requireAdmin(p);
    const i = await this.install(p.tenantId, installId).catch(() => undefined);
    if (i === undefined) throw notFound();
    if (i.declaration.servers.find((s) => s.serverName === server)?.tools.some((t) => t.name === tool) !== true) throw notFound();
    if (this.d.repo.putToolRoleRule === undefined || this.d.tenantRoleNames === undefined) throw dataUnavailable();
    let next: string[] | null = null;
    if (roles !== null) {
      if (!Array.isArray(roles) || roles.length > TOOL_ROLES_MAX || !roles.every((r) => typeof r === 'string' && TOOL_ROLE_NAME.test(r))) throw new DomainError('invalid', '角色无效', { publicCode: 'roles-invalid' });
      const known = await this.d.tenantRoleNames(p.tenantId);
      const unknown = roles.filter((r) => !known.includes(r));
      if (unknown.length > 0) throw new DomainError('invalid', '角色不存在于本单位的空间', { publicCode: 'roles-invalid', details: unknown.slice(0, 16) });
      next = [...new Set(roles)].toSorted();
    }
    return this.granting(p.tenantId, async () => {
      await this.d.repo.putToolRoleRule!(p.tenantId, installId, server, tool, next, p.memberId);
      await this.d.audit.record({ type: 'data-tool.roles', tenantId: p.tenantId, actor: p.memberId, target: installId, after: { installId, server, tool, roles: next } });
      return { installId, server, tool, roles: next };
    });
  }

  // ── Spec 045: the console's space views (read only; authorisation before lookup; caps without truncation) ──────────

  private async directory(tenantId: string) {
    if (this.d.spaceDirectory === undefined || this.d.repo.spaceRolesOf === undefined) throw dataUnavailable();
    const dir = await this.d.spaceDirectory(tenantId, DATA_SPACES_CAP + 1, SPACE_DISABLES_CAP + 1);
    if (dir.spaces.length > DATA_SPACES_CAP || dir.disables.length > SPACE_DISABLES_CAP) throw tooLarge();
    return dir;
  }

  private sandboxOf(i: DataInstall, runtime: readonly RuntimeRow[]): string {
    const rt = runtime.filter((r) => r.installId === i.installId && r.archiveSha256 === i.archiveSha256);
    const disabled = rt.find((r) => r.state === 'disabled');
    return rt.length === 0 ? 'none' : disabled !== undefined ? 'disabled' : rt.every((r) => r.state === 'ready') ? 'ready' : (rt.find((r) => r.state !== 'ready')?.state ?? 'none');
  }

  /** The spaces a data install covers with their disables, ceiling, narrowing and effective roles (tenant admins only). */
  async spacesOf(p: Principal, installId: string): Promise<{ installId: string; spaces: { spaceId: string; spaceName: string; spaceStatus: 'active' | 'disabled'; disabled: boolean; disableId: string | null; ceilingRoles: string[] | null; roles: string[] | null; effectiveRoles: string[] | null }[] }> {
    this.requireAdmin(p);
    try {
      const i = await this.install(p.tenantId, installId);
      const dir = await this.directory(p.tenantId);
      const roles = await this.d.tx.inTenant(p.tenantId, () => this.d.repo.spaceRolesOf!(p.tenantId, installId));
      const covered = dir.spaces.filter((s) => i.scope === 'tenant' || s.id === i.spaceId);
      return {
        installId,
        spaces: covered.map((s) => {
          const r = roles.get(s.id) ?? { ceiling: null, roles: null };
          const d = dir.disables.find((x) => x.spaceId === s.id && x.packageName === i.packageName);
          return { spaceId: s.id, spaceName: s.name, spaceStatus: s.status, disabled: d !== undefined, disableId: d?.id ?? null, ceilingRoles: r.ceiling, roles: r.roles, effectiveRoles: effectiveRoles(r.ceiling, r.roles) };
        }),
      };
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw dataUnavailable(error);
    }
  }

  /**
   * The data plugins covering one space (tenant admin, or the owner of that space; others 403 before any lookup): confirmed
   * tools whose signature still matches (name, level, purposes only), disable, ceiling, narrowing and effective roles.
   */
  async forSpace(p: Principal, spaceId: string): Promise<Record<string, unknown>[]> {
    const admin = holdsTenantAdminRole(p);
    // Security review L3: `authz.ownsSpace` semantics (regular membership only), before any lookup.
    if (!admin && !ownsSpace(p, spaceId)) throw forbidden();
    try {
      const dir = await this.directory(p.tenantId);
      if (!dir.spaces.some((s) => s.id === spaceId)) throw new DomainError('not-found', '空间不存在', { publicCode: 'space-not-found' });
      const installs = (await this.d.installs(p.tenantId)).filter((i) => i.scope === 'tenant' || i.spaceId === spaceId);
      if (installs.length > SPACE_DATA_PLUGINS_CAP) throw tooLarge();
      const runtime = await this.d.tx.inTenant(p.tenantId, () => this.d.repo.runtime(p.tenantId));
      const out: Record<string, unknown>[] = [];
      for (const i of installs) {
        const [tools, bindings, roles, rules] = await this.d.tx.inTenant(p.tenantId, async () => [await this.d.repo.tools(p.tenantId, i.installId), await this.d.repo.bindings(p.tenantId, i.installId), await this.d.repo.spaceRolesOf!(p.tenantId, i.installId), await this.toolRules(p.tenantId, i.installId)] as const);
        const confirmed = tools.filter((t) => t.archiveSha256 === i.archiveSha256 && t.state === 'confirmed' && t.confirmed !== null && t.confirmedSignature !== null && t.confirmedSignature === t.observedSignature);
        if (confirmed.length > SPACE_DATA_TOOLS_CAP) throw tooLarge();
        const r = roles.get(spaceId) ?? { ceiling: null, roles: null };
        const d = dir.disables.find((x) => x.spaceId === spaceId && x.packageName === i.packageName);
        out.push({
          installId: i.installId, entryId: i.entryId, title: i.title === '' ? null : i.title, versionId: i.versionId, version: i.version ?? '', scope: i.scope,
          bindingsComplete: this.bindingsComplete(i, bindings), sandbox: this.sandboxOf(i, runtime),
          tools: confirmed.map((t) => {
            const rule = rules.get(`${t.server}/${t.tool}`) ?? null;
            // A malformed rule (undefined) shows as "no role" (the gateway refuses it the same way); null stays "any role".
            const eff = toolEffectiveRoles(effectiveRoles(r.ceiling, r.roles), rule);
            return { server: t.server, tool: t.tool, level: t.confirmed!.level, purposes: [...t.confirmed!.purposes], toolRoles: rule, effectiveRoles: eff === undefined ? [] : eff };
          }),
          disabled: d !== undefined, disableId: d?.id ?? null, ceilingRoles: r.ceiling, roles: r.roles, effectiveRoles: effectiveRoles(r.ceiling, r.roles),
        });
      }
      return out;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw dataUnavailable(error);
    }
  }

  /** Spec 056 P1: the install's tool rules; a deployment without the table reads none (no rule = current behaviour). */
  private async toolRules(tenantId: string, installId: string): Promise<Map<string, string[]>> {
    return this.d.repo.toolRoleRules === undefined ? new Map() : this.d.repo.toolRoleRules(tenantId, installId);
  }

  async restart(p: Principal, installId: string): Promise<void> {
    this.requireAdmin(p);
    const i = await this.install(p.tenantId, installId);
    const [runtime, bindings, sources] = await this.d.tx.inTenant(p.tenantId, async () => [await this.d.repo.runtime(p.tenantId), await this.d.repo.bindings(p.tenantId, installId), await this.d.repo.sources(p.tenantId)] as const);
    if (!this.bindingsComplete(i, bindings) || bindings.some((b) => sources.find((s) => s.id === b.dataSourceId)?.state !== 'active')) throw new DomainError('conflict', '绑定不完整或数据源已停用', { publicCode: 'state-conflict' });
    const mine = runtime.filter((r) => r.installId === installId && r.archiveSha256 === i.archiveSha256);
    // Security review L5: a data-plane leak report not yet handled by the reconciliation (no leaked refs recorded yet).
    if (mine.some((r) => (r.leakReportedAt ?? null) !== null && r.disabledReason !== 'credential-leak')) throw new DomainError('conflict', '凭据回显正在处理，请稍后再试', { publicCode: 'state-conflict' });
    const leaked = mine.filter((r) => r.disabledReason === 'credential-leak');
    // Security M4: every binding must use a reference other than those recorded when the echo disabled it.
    const stale = leaked.flatMap((r) => bindings.filter((b) => b.server === r.server && r.leakedRefs.includes(b.credentialRef)).map((b) => b.credentialRef));
    if (stale.length > 0) throw new DomainError('conflict', '请先轮换凭据引用', { publicCode: 'credential-rotation-required' });
    const rotated = leaked.flatMap((r) => bindings.filter((b) => b.server === r.server).map((b) => b.credentialRef));
    await this.granting(p.tenantId, async () => {
      for (const r of mine.filter((x) => x.state === 'disabled' || x.state === 'stopped' || x.state === 'exited')) {
        await this.d.repo.putRuntime(p.tenantId, { ...r, state: 'starting', disabledReason: null, failures: 0, failureTimes: [], nextAttemptAt: null, specSha256: null });
        if ((r.leakReportedAt ?? null) !== null) await this.d.repo.clearLeakReport(p.tenantId, r.sandboxKey);
      }
      await this.d.audit.record({ type: 'data-plugin.restarted', tenantId: p.tenantId, actor: p.memberId, target: installId, after: { installId, archiveSha256: i.archiveSha256, ...(rotated.length > 0 ? { rotatedRefs: rotated } : {}) } });
    });
    this.kick(p.tenantId);
  }

  // ── Evidence (AC15) ─────────────────────────────────────────────────────────────────────────────────────────────

  async evidence(p: Principal, sessionId: string, toolCallId?: string): Promise<{ association: 'tool-name-and-time' | 'session'; note: string; records: Record<string, unknown>[] }> {
    const owner = await this.d.sessionOwner?.(p.tenantId, sessionId).catch(() => undefined);
    if (owner === undefined || owner !== p.memberId) throw new DomainError('not-found', '会话不存在', { publicCode: 'session-not-found' });
    const titles = new Map((await this.d.installs(p.tenantId).catch(() => [])).map((i) => [i.installId, i.title]));
    const dto = (r: EvidenceRow) => ({
      at: r.at.toISOString(), entryTitle: titles.get(r.installId ?? '') ?? '', archiveSha256Prefix: (r.archiveSha256 ?? '').slice(0, 12).padEnd(12, '0'), server: r.server ?? '', tool: r.tool ?? '',
      ...(r.callId === null ? {} : { callId: r.callId }), decision: r.decision === 'allow' || r.decision === 'redact' ? r.decision : 'deny', reason: r.reason ?? r.decision ?? 'deny',
      level: r.level ?? 'L0', redacted: r.redacted, handles: r.handles, undeclared: r.undeclared, resultBytes: r.resultBytes, durationMs: r.durationMs, origin: 'personal-instance',
    });
    if (toolCallId === undefined) {
      const rows = await this.d.tx.inTenant(p.tenantId, () => this.d.repo.evidence(p.tenantId, sessionId, p.memberId, new Date(0), new Date(this.d.clock.now().getTime() + 60_000)));
      return { association: 'session', note: EVIDENCE_NOTE, records: rows.filter((r) => r.server !== null && r.tool !== null).map(dto) };
    }
    const call = await this.d.toolCall?.(p.tenantId, sessionId, toolCallId);
    if (call === undefined) return { association: 'tool-name-and-time', note: EVIDENCE_NOTE, records: [] };
    const rows = await this.d.tx.inTenant(p.tenantId, () => this.d.repo.evidence(p.tenantId, sessionId, p.memberId, new Date(call.startedAt.getTime() - 5_000), new Date(call.updatedAt.getTime() + 5_000)));
    // Kernel M3: the reported name is judged with the adapter of the kernel version recorded in the audit row.
    const matching = rows.filter((r) => {
      if (r.server === null || r.tool === null || r.kernelVersion === null) return false;
      const a = this.d.adapter?.(r.kernelVersion);
      if (a === undefined) return false;
      const o = a.toolOrigin(call.name);
      return o.kind === 'mcp' && o.server === r.server && a.mountedToolName(r.server, r.tool) === call.name;
    });
    return { association: 'tool-name-and-time', note: EVIDENCE_NOTE, records: matching.map(dto) };
  }

  // ── Orchestration ───────────────────────────────────────────────────────────────────────────────────────────────

  private kicks = new Set<string>();
  /** A change that needs the runner: the next reconcile handles the tenant (callers never wait on the runner). */
  private kick(tenantId: string): void {
    this.kicks.add(tenantId);
  }

  /** Runner state + supervisor verdict + pin check; false = do not use the runner now. */
  private async observeRunner(runner: { runnerId: string; tenantId: string }, known?: ReadonlySet<string>): Promise<{ usable: boolean; state?: RunnerStateView; verdict: DataRunnerVerdict }> {
    const prev = this.runnerSeen.get(runner.runnerId);
    let state: RunnerStateView;
    try {
      state = await this.d.control.state(runner.runnerId);
    } catch {
      this.runnerSeen.set(runner.runnerId, { ...(prev ?? { addresses: [], subnets: [], sandboxes: 0, pinOk: false }), verdict: 'unavailable' });
      return { usable: false, verdict: 'unavailable' };
    }
    // Security review L3: the pin is recorded with the CONFIGURED tenant only (a runner reporting another tenant never
    // pins it); a mismatch reads the recorded pin without writing.
    const recorded = state.tenantId === runner.tenantId ? await this.d.repo.runnerPin(runner.runnerId, runner.tenantId).catch(() => undefined) : undefined;
    const pinOk = state.tenantId === runner.tenantId && recorded === runner.tenantId && state.runnerId === runner.runnerId;
    if (!pinOk) {
      if (prev?.pinOk !== false) {
        this.log({ level: 'alert', event: 'data-runner.pin-mismatch', runnerId: runner.runnerId });
        await this.protective({ type: 'data-runner.pin-mismatch', tenantId: runner.tenantId, actor: 'system', target: runner.runnerId, after: { runnerId: runner.runnerId, reported: state.tenantId, certificate: runner.tenantId, recorded: recorded ?? null } });
      }
      this.runnerSeen.set(runner.runnerId, { addresses: state.interfaceAddresses, subnets: state.controlSubnets, sandboxes: state.sandboxes.length, pinOk: false, verdict: prev?.verdict ?? 'unavailable', ...(recorded === undefined ? {} : { pinned: recorded }), ...(prev?.instance === undefined ? {} : { instance: prev.instance }) });
      return { usable: false, verdict: prev?.verdict ?? 'unavailable' };
    }
    let verdict: DataRunnerVerdict = 'unavailable';
    let instance = prev?.instance;
    const sup = this.d.supervisors.get(runner.runnerId);
    if (sup !== undefined) {
      try {
        const v = await sup.verify();
        verdict = dataRunnerVerdict(v, known ?? new Set(state.sandboxes.map((s) => dataSandboxIdOf(s.sandboxKey))), prev?.instance);
        instance = v.runnerInstance;
      } catch {
        verdict = 'unavailable';
      }
    }
    this.runnerSeen.set(runner.runnerId, { addresses: state.interfaceAddresses, subnets: state.controlSubnets, sandboxes: state.sandboxes.length, pinOk: true, verdict, pinned: recorded!, ...(instance === undefined ? {} : { instance }) });
    return { usable: verdict === 'ok' || verdict === 'restarted', state, verdict };
  }

  /** Every minute (and right after a change): each tenant with a configured runner. */
  async reconcile(): Promise<void> {
    this.kicks.clear();
    for (const r of this.d.runners) await this.reconcileTenant(r).catch((error: unknown) => this.log({ level: 'alert', event: 'data-plugin.reconcile-failed', tenantId: r.tenantId, error: String(error).slice(0, 200) }));
    for (const a of this.pendingAudits.splice(0)) await this.protective(a);
  }

  /** Whether a change asked for a reconcile since the last one (the scheduler runs one sooner). */
  pending(): boolean {
    return this.kicks.size > 0;
  }

  private async reconcileTenant(runner: { runnerId: string; tenantId: string }): Promise<void> {
    const tenantId = runner.tenantId;
    const now = this.d.clock.now();
    const [installs, runtime, bindings, sources] = await Promise.all([
      this.d.installs(tenantId),
      this.d.tx.inTenant(tenantId, () => this.d.repo.runtime(tenantId)),
      this.d.tx.inTenant(tenantId, () => this.d.repo.bindings(tenantId)),
      this.d.tx.inTenant(tenantId, () => this.d.repo.sources(tenantId)),
    ]);
    // Sandboxes the server may still have running: live states, and those only marked exited because the runner was
    // unusable (they keep running; their cgroups are not residue).
    const known = new Set(runtime.filter((r) => r.runnerId === runner.runnerId && (['starting', 'ready', 'draining', 'installing'].includes(r.state) || (r.state === 'exited' && r.lastFailureCode === 'runner-unavailable'))).flatMap((r) => [dataSandboxIdOf(r.sandboxKey), installSandboxIdOf(r.archiveSha256)]));
    const seen = await this.observeRunner(runner, known);
    if (!seen.usable || seen.state === undefined) {
      // Not usable: every live sandbox of the runner counts as not ready (mounts refuse data-plugin-unavailable).
      for (const r of runtime.filter((x) => x.runnerId === runner.runnerId && (x.state === 'ready' || x.state === 'draining' || x.state === 'starting'))) await this.d.tx.inTenant(tenantId, () => this.d.repo.putRuntime(tenantId, { ...r, state: 'exited', lastFailureCode: 'runner-unavailable', nextAttemptAt: now }));
      if (seen.verdict === 'residue') {
        this.log({ level: 'alert', event: 'data-runner.residue', runnerId: runner.runnerId });
        await this.d.control.recycle(runner.runnerId).catch(() => undefined);
      }
      return;
    }
    const live = new Map(seen.state.sandboxes.map((s) => [s.sandboxKey, s]));
    if (seen.verdict === 'restarted') this.log({ level: 'warn', event: 'data-runner.restarted', runnerId: runner.runnerId });
    // Credential echoes reported by the runner: the first one disables the install (security M4).
    for (const r of runtime) {
      const v = live.get(r.sandboxKey);
      if (v !== undefined && v.credentialLeaks > r.credentialLeaks && r.state !== 'disabled') await this.credentialLeak(tenantId, r, 'call', v.credentialLeaks, bindings);
      // Security review L5: an echo the data plane observed and recorded (durable across runner restarts).
      else if ((r.leakReportedAt ?? null) !== null && r.disabledReason !== 'credential-leak') await this.credentialLeak(tenantId, r, 'call', Math.max(r.credentialLeaks + 1, v?.credentialLeaks ?? 0), bindings);
    }
    const fresh = await this.d.tx.inTenant(tenantId, () => this.d.repo.runtime(tenantId));
    // Spec 024 AC28 (coordinator decision 3): every server runs one sandbox per tier — a process that served an executor
    // (possibly L3) never serves a personal-instance session.
    const desired = new Map<string, { i: DataInstall; server: DataServerDecl; tier: SandboxTier }>();
    for (const i of installs) {
      for (const server of i.declaration.servers) for (const tier of SANDBOX_TIERS) desired.set(sandboxKeyOf(i.installId, i.archiveSha256, server.serverName, tier), { i, server, tier });
    }
    // Old versions and removed installs: drain, then stop.
    for (const r of fresh) {
      if (desired.has(r.sandboxKey) || r.state === 'stopped' || r.state === 'disabled') continue;
      const stillInstalled = installs.some((i) => i.installId === r.installId);
      if (!stillInstalled) {
        await this.stopSandbox(tenantId, r, 'uninstalled');
        continue;
      }
      const retire = r.retireAfter ?? new Date(now.getTime() + (this.d.drainMinutes ?? 30) * 60_000);
      const mounts = await this.d.tx.inTenant(tenantId, () => this.d.repo.liveMounts(tenantId, r.installId, r.archiveSha256)).catch(() => 1);
      if (retire.getTime() <= now.getTime() || mounts === 0) await this.stopSandbox(tenantId, r, 'drained');
      else if (r.state !== 'draining' || r.retireAfter === null) await this.d.tx.inTenant(tenantId, () => this.d.repo.putRuntime(tenantId, { ...r, state: 'draining', retireAfter: retire }));
    }
    for (const [key, { i, server, tier }] of desired) {
      const row = fresh.find((r) => r.sandboxKey === key);
      try {
        await this.reconcileSandbox(tenantId, runner.runnerId, key, i, server, row, live.get(key), bindings, sources, now, tier);
      } catch (error) {
        this.log({ level: 'warn', event: 'data-plugin.sandbox-reconcile-failed', tenantId, sandboxKey: key, error: String(error).slice(0, 200) });
      }
    }
  }

  private specOf(tenantId: string, i: DataInstall, server: DataServerDecl, bindings: readonly BindingRow[], sources: readonly DataSourceRow[], claimsKeys: Record<string, string>): SandboxSpec | undefined {
    const mine = bindings.filter((b) => b.installId === i.installId && b.server === server.serverName);
    const indexes = this.sourceIndexes(mine);
    const byName = new Map<string, { hostname: string; port: number }>();
    for (const src of server.sources) {
      const b = mine.find((x) => x.source === src.name);
      const s = b === undefined ? undefined : sources.find((x) => x.id === b.dataSourceId);
      if (s === undefined) return undefined;
      byName.set(src.name, { hostname: s.hostname, port: s.port });
    }
    const env = substituteEnv(server.env, byName);
    if (env === undefined) return undefined;
    const credentials = server.credentials.map((c) => ({ env: c.env, ref: mine.find((b) => b.source === c.source)?.credentialRef ?? '' }));
    if (credentials.some((c) => c.ref === '')) return undefined;
    const usesClaims = server.tools.some((t) => t.scopeSupport === 'claims');
    return {
      installId: i.installId, tenantId, archiveSha256: i.archiveSha256, server: server.serverName, rootPackage: i.packageName, launch: server.launch, env,
      sources: [...indexes].map(([id, index]) => {
        const s = sources.find((x) => x.id === id)!;
        return { index, hostname: s.hostname, port: s.port, pins: [...s.pinned].toSorted() };
      }).toSorted((a, b) => a.index - b.index),
      credentials, claimsKeys: usesClaims ? claimsKeys : {},
      // Spec 046: the endpoint comes from the declaration only (never from anywhere else).
      ...(server.transport === 'http' && server.http !== undefined ? { transport: 'http' as const, http: { port: server.http.port, path: server.http.path } } : {}),
    };
  }

  private async reconcileSandbox(tenantId: string, runnerId: string, key: string, i: DataInstall, server: DataServerDecl, row: RuntimeRow | undefined, live: RunnerSandboxView | undefined, bindings: readonly BindingRow[], sources: readonly DataSourceRow[], now: Date, tier: SandboxTier = 'personal'): Promise<void> {
    if (row?.state === 'disabled') {
      if (live !== undefined && live.state !== 'exited') await this.d.control.deleteSandbox(runnerId, key).catch(() => undefined);
      return;
    }
    const mine = bindings.filter((b) => b.installId === i.installId && b.server === server.serverName);
    const complete = this.bindingsComplete(i, bindings, server.serverName);
    const sourcesActive = mine.every((b) => sources.find((s) => s.id === b.dataSourceId)?.state === 'active');
    const usable = complete && sourcesActive && i.versionState !== 'revoked' && !i.installSuspended;
    const base: RuntimeRow = row ?? { sandboxKey: key, installId: i.installId, archiveSha256: i.archiveSha256, server: server.serverName, runnerId, state: 'starting', failures: 0, failureTimes: [], nextAttemptAt: null, lastFailureCode: null, disabledReason: null, credentialLeaks: 0, leakedRefs: [], specSha256: null, retireAfter: null, ...(tier === 'personal' ? {} : { tier }) };
    if (!usable) {
      const reason = i.versionState === 'revoked' ? 'revoked' : i.installSuspended ? 'suspended' : sourcesActive ? 'unbound' : 'source-disabled';
      if (row !== undefined && row.state !== 'stopped') await this.stopSandbox(tenantId, row, reason);
      return;
    }
    const spec = this.specOf(tenantId, i, server, bindings, sources, await this.d.claimsKeys().catch(() => ({})));
    if (spec === undefined) return;
    // Spec 046 (security L8): a running sandbox whose reported transport differs from the declaration's is stopped.
    if (live !== undefined && live.state !== 'exited' && (live.transport ?? 'stdio') !== server.transport) {
      await this.d.control.deleteSandbox(runnerId, key).catch(() => undefined);
      this.log({ level: 'alert', event: 'data-runner.transport-mismatch', tenantId, runnerId, sandboxKey: key });
      await this.crashed(tenantId, { ...base, state: 'ready' }, now, 'transport-mismatch');
      return;
    }
    const { sources: pinnedSources, ...withoutPins } = spec;
    const specSha = sha({ ...withoutPins, sources: pinnedSources.map(({ pins: _p, ...s }) => s) });
    const running = live !== undefined && live.state === 'ready';
    if (running && row?.state === 'ready' && row.specSha256 === specSha) {
      // Tool observation (and confirmation signatures) from the personal tier only; each call still compares the serving
      // sandbox's live list with the confirmed signature.
      if (tier === 'personal') await this.observeTools(tenantId, runnerId, key, i, server, row, bindings);
      return;
    }
    if (row?.state === 'ready' && !running) {
      // Crashed (the runner reports exited or lost it): backoff, crash loop disables the install. Spec 046: a lost HTTP
      // session or tunnel abuse counts the same way under its own code.
      await this.crashed(tenantId, base, now, live === undefined ? 'lost' : live.exitReason === 'session-lost' || live.exitReason === 'tunnel-abuse' ? live.exitReason : 'exited');
      return;
    }
    if (base.nextAttemptAt !== null && base.nextAttemptAt.getTime() > now.getTime() && base.state === 'exited') return;
    // (Re)build: install (re-checking the version is still installable), then start; a changed spec replaces the sandbox.
    if (live !== undefined && live.state !== 'exited' && row?.specSha256 !== specSha) await this.d.control.deleteSandbox(runnerId, key).catch(() => undefined);
    const current = (await this.d.installs(tenantId)).find((x) => x.installId === i.installId);
    if (current === undefined || current.archiveSha256 !== i.archiveSha256 || current.versionState === 'revoked' || current.installSuspended) return;
    // Spec 046 AC11 (security L8): an HTTP sandbox only for a runner that reports `http`, read afresh right before (never
    // from the reconcile's cached state). Otherwise it is not dispatched and not counted as a failure.
    if (server.transport === 'http') {
      const fresh = await this.d.control.state(runnerId).catch(() => undefined);
      if (fresh === undefined || !(fresh.transports ?? ['stdio']).includes('http')) {
        await this.d.tx.inTenant(tenantId, () => this.d.repo.putRuntime(tenantId, { ...base, state: 'starting', lastFailureCode: 'runner-transport-unsupported', nextAttemptAt: null, retireAfter: null }));
        const last = this.transportAlerts.get(runnerId) ?? 0;
        if (now.getTime() - last >= 60 * 60_000) {
          this.transportAlerts.set(runnerId, now.getTime());
          this.log({ level: 'alert', event: 'data-runner.transport-unsupported', tenantId, runnerId, transport: 'http' });
        }
        return;
      }
    }
    await this.d.tx.inTenant(tenantId, () => this.d.repo.putRuntime(tenantId, { ...base, state: 'installing', retireAfter: null }));
    try {
      const bytes = await this.d.tx.inTenant(tenantId, () => this.d.repo.installArchive(tenantId, i.installId));
      if (bytes === undefined || createHash('sha256').update(bytes).digest('hex') !== i.archiveSha256) throw new DataRunnerError('archive-unavailable');
      await this.d.control.install(runnerId, i.archiveSha256, bytes);
      await this.d.tx.inTenant(tenantId, () => this.d.repo.putRuntime(tenantId, { ...base, state: 'starting', retireAfter: null }));
      const v = await this.d.control.putSandbox(runnerId, key, spec);
      if (v.state !== 'ready') throw new DataRunnerError('start-failed');
    } catch (error) {
      await this.crashed(tenantId, { ...base, state: 'ready' }, now, error instanceof DataRunnerError ? error.code : 'runner-error');
      return;
    }
    const ready: RuntimeRow = { ...base, state: 'ready', specSha256: specSha, nextAttemptAt: null, lastFailureCode: null, retireAfter: null };
    await this.d.tx.inTenant(tenantId, () => this.d.repo.putRuntime(tenantId, ready));
    await this.protective({ type: 'data-plugin.sandbox-started', tenantId, actor: 'system', target: key, after: { sandboxKey: key, installId: i.installId, archiveSha256: i.archiveSha256, server: server.serverName, reason: row === undefined ? 'new' : 'rebuild', ...(tier === 'personal' ? {} : { tier }) } });
    if (tier === 'personal') await this.observeTools(tenantId, runnerId, key, i, server, ready, bindings);
  }

  private async crashed(tenantId: string, r: RuntimeRow, now: Date, code: string): Promise<void> {
    const times = [...r.failureTimes.filter((t) => now.getTime() - t.getTime() < CRASH_WINDOW_MS), now].slice(-16);
    const failures = r.failures + 1;
    if (times.length >= CRASH_LIMIT) {
      await this.d.tx.inTenant(tenantId, () => this.d.repo.putRuntime(tenantId, { ...r, state: 'disabled', disabledReason: 'crash-loop', failures, failureTimes: times, lastFailureCode: code.slice(0, 40), nextAttemptAt: null }));
      await this.d.control.deleteSandbox(r.runnerId, r.sandboxKey).catch(() => undefined);
      await this.protective({ type: 'data-plugin.disabled', tenantId, actor: 'system', target: r.installId, after: { sandboxKey: r.sandboxKey, installId: r.installId, archiveSha256: r.archiveSha256, server: r.server, reason: 'crash-loop' } });
      this.log({ level: 'alert', event: 'data-plugin.crash-loop', tenantId, sandboxKey: r.sandboxKey });
      return;
    }
    const wait = BACKOFF_MS[Math.min(times.length - 1, BACKOFF_MS.length - 1)]!;
    await this.d.tx.inTenant(tenantId, () => this.d.repo.putRuntime(tenantId, { ...r, state: 'exited', failures, failureTimes: times, lastFailureCode: code.slice(0, 40).replace(/[^a-z0-9-]/g, '-'), nextAttemptAt: new Date(now.getTime() + wait) }));
    this.log({ level: 'warn', event: 'data-plugin.sandbox-failed', tenantId, sandboxKey: r.sandboxKey, code: code.slice(0, 40), retryInMs: wait });
  }

  /** The running server's tool list → observed rows; signature changes reopen; carry-over within one install. */
  private async observeTools(tenantId: string, runnerId: string, key: string, i: DataInstall, server: DataServerDecl, row: RuntimeRow, bindings: readonly BindingRow[]): Promise<void> {
    let listed: Awaited<ReturnType<DataRunnerControl['tools']>>;
    try {
      listed = await this.d.control.tools(runnerId, key);
    } catch (error) {
      if (error instanceof DataRunnerError && error.code === 'credential-leak') await this.credentialLeak(tenantId, row, 'tools', row.credentialLeaks + 1, bindings);
      return;
    }
    // Spec 022 AC13: the supervisor after the rules; a failed review keeps the previous observation this round
    // (confirmed tools stay as they are), a flagged tool is blocked like a rule hit.
    let supervised = new Set<string>();
    if (this.d.metadataReview !== undefined) {
      try {
        supervised = await reviewToolMetadata(listed.filter((t) => server.tools.some((d) => d.name === t.name) && t.tooLarge !== true), this.d.metadataReview);
      } catch {
        this.log({ level: 'warn', event: 'data-tool.review-failed', tenantId, installId: i.installId });
        return;
      }
    }
    const existing = await this.d.tx.inTenant(tenantId, () => this.d.repo.tools(tenantId, i.installId));
    for (const decl of server.tools) {
      const prev = existing.find((t) => t.archiveSha256 === i.archiveSha256 && t.server === server.serverName && t.tool === decl.name);
      const obs = listed.find((t) => t.name === decl.name);
      const observed: ObservedTool | null = obs === undefined ? null : { name: obs.name, ...(obs.description === undefined ? {} : { description: obs.description }), ...(obs.inputSchema === undefined ? {} : { inputSchema: obs.inputSchema }) };
      const signature = observed === null ? null : toolSignature(observed, (this.d.suite ?? INTL).hash);
      const blocked = observed === null ? undefined : obs?.tooLarge ? 'tool-metadata-too-large' as const : (observedToolProblem(observed, this.d.guard) ?? (supervised.has(decl.name) ? 'tool-blocked' as const : undefined));
      const base: DataToolRow = prev ?? { installId: i.installId, archiveSha256: i.archiveSha256, versionSource: i.source, versionId: i.versionId, server: server.serverName, tool: decl.name, declared: decl, observed: null, observedSignature: null, state: 'pending', blockedReason: null, confirmed: null, confirmedSignature: null, confirmedBy: null, confirmedAt: null };
      let next: DataToolRow = { ...base, observed, observedSignature: signature };
      let event: { type: string; reason?: string } | undefined;
      if (decl.kind === 'write') next = { ...next, state: 'write-unsupported', blockedReason: null };
      else if (blocked !== undefined) {
        next = { ...next, state: 'blocked', blockedReason: blocked };
        if (base.state !== 'blocked') event = { type: 'data-tool.blocked', reason: blocked };
      } else if (base.state === 'blocked') next = { ...next, state: 'pending', blockedReason: null };
      else if (base.state === 'confirmed' && base.confirmedSignature !== signature) {
        if (signature !== null) {
          next = { ...next, state: 'pending' };
          event = { type: 'data-tool.reopened', reason: 'signature-changed' };
        }
      } else if (prev === undefined && signature !== null) {
        // Carry-over (design 2.3): the same install's previous version, same declaration and signature.
        const older = existing.filter((t) => t.archiveSha256 !== i.archiveSha256 && t.server === server.serverName && t.tool === decl.name && t.state === 'confirmed').at(-1);
        if (older !== undefined && carriesOver({ installId: older.installId, declared: older.declared, signature: older.confirmedSignature, confirmed: older.confirmed }, { installId: i.installId, declared: decl, signature })) {
          next = { ...next, state: 'confirmed', confirmed: older.confirmed, confirmedSignature: signature, confirmedBy: older.confirmedBy, confirmedAt: this.d.clock.now() };
          event = { type: 'data-tool.carried' };
        }
      }
      const changed = prev === undefined || canonicalJson([prev.observedSignature, prev.state, prev.blockedReason, prev.confirmedSignature]) !== canonicalJson([next.observedSignature, next.state, next.blockedReason, next.confirmedSignature]) || canonicalJson(prev.observed) !== canonicalJson(next.observed);
      if (!changed) continue;
      await this.d.tx.inTenant(tenantId, () => this.d.repo.upsertTool(tenantId, next));
      if (event !== undefined) await this.protective({ type: event.type, tenantId, actor: 'system', target: i.installId, after: { installId: i.installId, archiveSha256: i.archiveSha256, server: server.serverName, tool: decl.name, signature, ...(event.reason === undefined ? {} : { reason: event.reason }) } });
    }
  }

  private async credentialLeak(tenantId: string, r: RuntimeRow, where: 'call' | 'tools' | 'error', leaks: number, bindings: readonly BindingRow[]): Promise<void> {
    const refs = bindings.filter((b) => b.installId === r.installId && b.server === r.server).map((b) => b.credentialRef).slice(0, 16);
    await this.d.tx.inTenant(tenantId, () => this.d.repo.putRuntime(tenantId, { ...r, state: 'disabled', disabledReason: 'credential-leak', credentialLeaks: leaks, leakedRefs: refs, nextAttemptAt: null }));
    await this.d.control.deleteSandbox(r.runnerId, r.sandboxKey).catch(() => undefined);
    this.log({ level: 'alert', event: 'data.credential-leak', tenantId, sandboxKey: r.sandboxKey, where });
    await this.protective({ type: 'data.credential-leak', tenantId, actor: 'system', target: r.installId, after: { installId: r.installId, archiveSha256: r.archiveSha256, server: r.server, where } });
    await this.protective({ type: 'data-plugin.disabled', tenantId, actor: 'system', target: r.installId, after: { sandboxKey: r.sandboxKey, installId: r.installId, archiveSha256: r.archiveSha256, server: r.server, reason: 'credential-leak' } });
  }

  private async stopSandbox(tenantId: string, r: RuntimeRow, reason: string): Promise<void> {
    await this.d.control.deleteSandbox(r.runnerId, r.sandboxKey).catch((error: unknown) => this.log({ level: 'warn', event: 'data-plugin.stop-failed', tenantId, sandboxKey: r.sandboxKey, error: String(error).slice(0, 120) }));
    const disabled = reason === 'revoked' || reason === 'source-disabled';
    await this.d.tx.inTenant(tenantId, () => this.d.repo.putRuntime(tenantId, { ...r, state: disabled && reason === 'revoked' ? 'disabled' : 'stopped', disabledReason: reason === 'revoked' ? 'revoked' : null, nextAttemptAt: null }));
    await this.protective({ type: 'data-plugin.sandbox-stopped', tenantId, actor: 'system', target: r.sandboxKey, after: { sandboxKey: r.sandboxKey, installId: r.installId, archiveSha256: r.archiveSha256, server: r.server, reason } });
  }

  /** RevocationListener (spec 041): a security revoke stops the archive's data sandboxes at once (≤ 5 minutes with the sweep). */
  async onRevoked(sha256: string): Promise<void> {
    for (const s of await this.d.repo.sandboxesWithArchive(sha256)) {
      const r = (await this.d.tx.inTenant(s.tenantId, () => this.d.repo.runtime(s.tenantId))).find((x) => x.sandboxKey === s.sandboxKey);
      if (r !== undefined && r.state !== 'disabled') await this.stopSandbox(s.tenantId, r, 'revoked');
    }
  }

  /** Every 5 minutes: `data.calling` without a `data.called` (per active tenant, definer function). */
  async checkUnmatched(): Promise<number> {
    const since = this.unmatchedSince;
    this.unmatchedSince = new Date(this.d.clock.now().getTime() - 15 * 60_000);
    let n = 0;
    for (const tenantId of await this.d.repo.activeTenants()) {
      const rows = await this.d.tx.inTenant(tenantId, () => this.d.repo.unmatchedCalls(tenantId, since)).catch(() => []);
      for (const r of rows) {
        if (this.alertedCalls.has(r.callId)) continue;
        this.alertedCalls.add(r.callId);
        n++;
        this.log({ level: 'alert', event: 'data.call-unmatched', tenantId, callId: r.callId, at: r.at.toISOString() });
      }
    }
    if (this.alertedCalls.size > 10_000) this.alertedCalls.clear();
    return n;
  }

  // ── Audit helpers ───────────────────────────────────────────────────────────────────────────────────────────────

  /** Granting: business change and audit in one transaction; an audit failure undoes it (503). */
  private async granting<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await this.d.tx.inTenant(tenantId, fn);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      const m = String((error as Error).message ?? '');
      if (m.includes('credential-shared') || (error as { code?: string }).code === '23505') throw new DomainError('conflict', '该凭据引用已被另一个安装使用', { publicCode: 'credential-shared' });
      if (m.includes('roles-invalid')) throw new DomainError('invalid', '角色超出租户管理员设定的上限', { publicCode: 'roles-invalid' });
      if (m.includes('audit')) throw auditFailed();
      throw error;
    }
  }

  /** Protective: already in effect; the audit is retried on the next reconcile when it fails (alerting). */
  private async protective(e: AuditEvent): Promise<void> {
    try {
      await this.d.tx.inTenant(e.tenantId, () => Promise.resolve(this.d.audit.record(e)));
    } catch (error) {
      this.log({ level: 'alert', event: 'audit.write-failed', auditType: e.type, tenantId: e.tenantId, error: String(error).slice(0, 200) });
      if (this.pendingAudits.length < 1000) this.pendingAudits.push(e);
    }
  }
}

export { auditOrAlert as dataAuditOrAlert };
