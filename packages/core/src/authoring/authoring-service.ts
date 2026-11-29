// Authoring service (spec 043 design 2.4, 6): creation of authoring sessions, trial requests and submissions — pack in the
// packing sandbox, scan on an intake host, decide (`decideDraft`), then either keep the draft (bytes only after a `ready`
// verdict) and put it into the author's trial set, or create a market version. Unscanned bytes live only in this process's
// memory (`DraftByteBuffer`), never in the database. Grants are audited first (audit failure: no effect); protective
// actions (removal, closing, deletion) proceed even when their audit fails, and the audit is retried.
import { createHash, randomUUID } from 'node:crypto';
import type { ProfilePreparation } from '@guling/kernel-port';
import type { AuditSink } from '../audit.ts';
import type { Principal } from '../authz.ts';
import type { Clock } from '../clock.ts';
import { DomainError } from '../errors.ts';
import { cryptoUnavailable, type TenantHmac } from '../envelope/ports.ts';
import type { PlatformReviewTrialTarget } from '../market/ports.ts';
import type { IntakeReport, Triple } from '../market/types.ts';
import { decideDraft, type DraftFinding } from './draft-decision.ts';
import { packageUnavailable, rootPackageOf, type ExportedPackage } from './package-export.ts';
import { resolveWorkspacePath } from './paths.ts';

export type PackResult = { ok: true; bytes: Buffer; served: { name: string; version: string }[] } | { ok: false; code: string; items: string[] };

/** The authoring session as the service needs it (the caller's own sessions only; anything else is undefined → 404). */
export interface AuthoringSessionRef {
  id: string;
  tenantId: string;
  memberId: string;
  spaceId: string;
  instanceId: string;
  kind: 'standard' | 'authoring';
  status: string;
}

/** Why a trial was rejected, in words the agent can act on (codes are fixed identifiers; no content of the draft). */
const TRIAL_CODE_HINTS: Record<string, string> = {
  'icon-unsafe': '图标不合规：SVG 只允许 svg、g、path、rect、circle、ellipse、line、polyline、polygon、title、desc、defs、linearGradient、radialGradient、stop 元素（不能用 text、image、style、script），属性中不能有 url()（#引用除外）、data:、javascript: 与字符引用；PNG 只能含 IHDR、PLTE、IDAT、IEND、tRNS 块，边长 ≤ 1024',
  'sensitive-root': '包名、版本或文件中命中了敏感数据规则（例如手机号、身份证号）：请只用合成示例数据',
  'icon-sensitive': '图标中的文字或属性值（title、desc、id、aria-label 等）像手机号、身份证号等标识：去掉这些文字或换成不含数字串的名称',
  'readme-sensitive': 'README 中有像手机号、身份证号等标识的内容：只用合成示例，不要写连续的数字串',
  'skill-text-sensitive': 'skill 的名称或描述中有像手机号、身份证号等标识的内容：请改写',
  'pack-dependency-unavailable': '依赖不在内部包源中：请去掉该依赖，或只用内部包源已有的包',
  'pack-forbidden-file': '目录中有不允许打包的文件（例如 .csv 等数据文件）',
  'pack-failed': '打包失败：请检查 package.json（name、version、files、exports）是否完整',
  'pack-dir-missing': '草稿目录不存在（可能在实例重建时被移走）：请确认目录路径，或重新创建草稿',
  'pack-instance-unavailable': '创作实例没有在运行（可能在重新部署后重建）：请在当前创作会话中继续对话，或打开新的创作会话后再试',
};
export function trialRejectedNotice(codes: readonly string[]): string {
  const shown = [...new Set(codes)].slice(0, 8);
  const lines = shown.map((c) => `- ${c}：${Object.hasOwn(TRIAL_CODE_HINTS, c) ? TRIAL_CODE_HINTS[c] : '见草稿面板中的说明'}`);
  return `[古灵试用] 你请求试用的插件没有通过打包或入库扫描，没有加入试用集：\n${lines.join('\n')}\n请按上面的原因修改后，再次用插件管理工具安装该插件目录来请求试用。`;
}

export interface AuthoringPorts {
  /** Creates the authoring session (SessionService: instance class authoring, the space's default purpose). */
  createSession(p: Principal, spaceId: string): Promise<{ sessionId: string; instanceId: string; purpose: string }>;
  session(p: Principal, sessionId: string): Promise<AuthoringSessionRef | undefined>;
  /** Re-computes the authoring instance's composition (pending restart when idle). Never throws. */
  recompose(tenantId: string, memberId: string, spaceId: string, instanceId: string): Promise<void>;
  /** Packs a workspace directory of the instance (runtime host `authoring-pack`). */
  pack(tenantId: string, instanceId: string, dir: string): Promise<PackResult>;
  /** Scans the bytes on an intake host and returns the server-verified report. */
  scan(bytes: Buffer, sha256: string): Promise<IntakeReport>;
  /** Names a draft package must not take: base / patch-layer bundles (no triple) and the effective set's other packages. */
  collisions(tenantId: string, memberId: string, spaceId: string, instanceId: string, rootName: string): Promise<{ name: string; triple?: Triple }[]>;
  /** Base composition bundle names of the instance's kernel (reserved root names besides platform entries). */
  baseBundles(tenantId: string, instanceId: string): Promise<string[]>;
  sensitive(text: string): boolean;
  registeredRules: ReadonlySet<string>;
  /** Spec 050 AC6: preparation ports of the configured kernels with profile preparation (kernel-scope package check). */
  kernelPreps: readonly ProfilePreparation[];
  consumeTrialRequest(tenantId: string, sessionId: string, requestId: string, path: string): boolean;
  /** Spec 053: the member's principal for a trial the agent started (absent: no automatic trial). */
  principal?(tenantId: string, memberId: string): Promise<Principal>;
  appendEvent(tenantId: string, sessionId: string, type: string, payload: Record<string, unknown>): Promise<unknown>;
  /**
   * Prototype period: tells the agent of the authoring session that requested a trial why the trial failed (fixed text with
   * the rejection codes only; delivered like an approval result). Absent: the drafts panel is the only place.
   */
  notifyAgent?(tenantId: string, sessionId: string, text: string): Promise<unknown>;
  /** Read-only index of plugin directories in the instance's workspace (workspace sandbox `index-plugins`). */
  indexPlugins(tenantId: string, instanceId: string): Promise<{ dirs: { path: string; name: string; version: string }[]; partial: boolean }>;
  /** The member's authoring instance in the space (live), if any. */
  authoringInstance(tenantId: string, memberId: string, spaceId: string): Promise<string | undefined>;
  /** Whether a profile preparation of the instance is in progress. */
  preparing(instanceId: string): boolean;
  /** Archive hashes of the running authoring instance's current generation (undefined: not running); a trial in it is effective. */
  currentArchives?(tenantId: string, instanceId: string): Promise<string[] | undefined>;
  /** Live and retained authoring instances whose member is no longer an active member of the instance's space. */
  orphanedInstances?(): Promise<{ tenantId: string; instanceId: string; memberId: string; reason: 'member-removed' | 'tenant-offboarded' }[]>;
  /** A tenant's authoring instances (live or retaining data), optionally of one member and / or space. */
  authoringInstances?(tenantId: string, o: { memberId?: string; spaceId?: string }): Promise<{ instanceId: string; memberId: string; spaceId: string }[]>;
  /** Active (or idle) session ids on the instance. */
  sessionsOn?(tenantId: string, instanceId: string): Promise<string[]>;
  /** Marks a session interrupted with a user-facing reason (session event `session.interrupted`). */
  interruptSession?(tenantId: string, sessionId: string, message: string): Promise<void>;
  /** Live authoring instances whose space has local tools off, with whether a turn runs on them now. */
  localToolsOff?(): Promise<{ tenantId: string; instanceId: string; memberId: string; idle: boolean }[]>;
  /** Stops the instance, data kept (local tools off: the instance is not started again while they stay off). */
  stopInstance?(tenantId: string, instanceId: string): Promise<void>;
  /** Protective: stops the instance and deletes its data on the host (DSH_HOME, HOME, workspace); the row keeps no data. */
  dropInstance?(tenantId: string, instanceId: string): Promise<void>;
  /** The space of a live authoring instance (recomposition after a system correction). */
  instanceSpace?(tenantId: string, instanceId: string): string | undefined;
  /** Stops the instance; its next start rebuilds the kernel home (`member-reset`). */
  reset(tenantId: string, memberId: string, spaceId: string, instanceId: string): Promise<void>;
  // ── Spec 049: platform review trials ──
  /** MarketService.platformReviewTrialTarget: `platform.market.review` and the database judgement (403 `review-trial-forbidden`). */
  platformReviewTarget?(p: Principal, versionId: string): Promise<PlatformReviewTrialTarget>;
  /** The caller may enter the space (403 `authoring-forbidden` otherwise; the platform flag never counts). */
  canEnterSpace?(p: Principal, spaceId: string): Promise<void>;
  /** The kernel version the space's authoring instance runs. */
  spaceKernelVersion?(tenantId: string, spaceId: string): Promise<string>;
  /**
   * "立即重启" of an authoring instance (protective): running turns are interrupted, every session gets `authoring.closed
   * { reason }` and the instance restarts with a newly computed composition.
   */
  restartNow?(tenantId: string, instanceId: string, reason: 'review-item-invalid'): Promise<boolean>;
  /** `platform_market_review_mounted`: running authoring instances holding a platform review item no longer admissible. */
  reviewMounted?(): Promise<{ tenantId: string; memberId: string; instanceId: string; platformVersionId: string; reason: 'consent' | 'role' | 'review' }[]>;
}

export type TrialRowView = { id: string; origin: 'draft' | 'review'; draftId: string | null; versionId: string | null; platformVersionId?: string | null; rootName: string; sha256: string; createdAt: Date };

/** The database side (PgDraftRepository, structural). */
export interface DraftStore {
  inMember<T>(tenantId: string, memberId: string, fn: () => Promise<T>): Promise<T>;
  insert(d: { id: string; tenantId: string; memberId: string; spaceId: string; instanceId: string; purpose: 'trial' | 'submit'; sourcePath: string }): Promise<void>;
  scanning(tenantId: string, memberId: string, id: string, sha256: string, bytes: number, rootName: string | null, rootVersion: string | null): Promise<void>;
  reject(tenantId: string, memberId: string, id: string, codes: string[], details: string[], findings: unknown[]): Promise<void>;
  ready(tenantId: string, memberId: string, id: string, c: { rootName: string; rootVersion: string; packages: unknown[]; skills: unknown[]; hints: unknown[]; findings: unknown[] }, archive: Buffer, trial: { id: string; instanceId: string; spaceId: string; sha256: string } | undefined, record: () => Promise<void>): Promise<void>;
  get(tenantId: string, memberId: string, id: string): Promise<DraftView | undefined>;
  listForInstance(tenantId: string, memberId: string, instanceId: string): Promise<DraftView[]>;
  inFlight(tenantId: string, memberId: string, instanceId: string): Promise<number>;
  packsLastHour(tenantId: string, memberId: string): Promise<number>;
  markSubmitted(tenantId: string, memberId: string, id: string, versionId: string): Promise<void>;
  /** Security review L3: deletes a submission draft's chunks once the submission finished. */
  dropSubmitChunks?(tenantId: string, memberId: string, id: string): Promise<void>;
  /** Inside the member transaction only (joins it): the draft row's hash and size and its chunks in order (L1). */
  storedArchive?(tenantId: string, id: string): Promise<{ sha256: string | null; bytes: number | null; chunks: Buffer[] } | undefined>;
  discard(tenantId: string, memberId: string, id: string): Promise<boolean>;
  /** The draft's stored archive bytes (member scope; undefined when it has none). */
  bytes?(tenantId: string, memberId: string, id: string): Promise<Buffer | undefined>;
  trialRows(tenantId: string, memberId: string, instanceId: string): Promise<TrialRowView[]>;
  dependencyTriples(tenantId: string, memberId: string, triples: Triple[]): Promise<(Triple & { inView: boolean; accepted: boolean })[]>;
  reservedNames(tenantId: string, names: string[]): Promise<string[]>;
  reviewVersion(tenantId: string, memberId: string, versionId: string): Promise<{ rootName: string; sha256: string; admissible: boolean; buildRequired: boolean } | undefined>;
  /** Spec 049: exactly one of `versionId` (tenant market) and `platformVersionId` (platform market). */
  addReviewTrial(tenantId: string, memberId: string, t: { id: string; instanceId: string; spaceId: string; versionId?: string; platformVersionId?: string; rootName: string; sha256: string }, record: () => Promise<void>): Promise<void>;
  /** Cross-member system tasks (metadata and ids only; corrections only). */
  systemDrafts?(staleBefore: Date | null): Promise<{ tenantId: string; memberId: string; spaceId: string; instanceId: string; draftId: string; state: string; createdAt: Date; lastUsedAt: Date; decidedAt: Date | null; inTrial: boolean; memberInSpace: boolean }[]>;
  systemTrials?(): Promise<{ tenantId: string; memberId: string; instanceId: string; trialId: string; origin: string; admissible: boolean; platform?: boolean }[]>;
  systemCleanup?(action: 'delete-draft' | 'reject-draft' | 'delete-trial' | 'orphan-chunks', tenantId: string, id: string, code?: 'pack-interrupted' | 'pack-timeout'): Promise<boolean>;
  removeTrialById(tenantId: string, memberId: string, trialId: string): Promise<{ id: string; instanceId: string; spaceId: string; origin: 'draft' | 'review'; versionId: string | null; platformVersionId?: string | null; sha256: string } | undefined>;
}

export interface DraftView {
  id: string;
  spaceId?: string;
  instanceId?: string;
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
  skills: { name: string; description: string }[] | null;
  hints: unknown[] | null;
  observedRows: Record<string, string[]> | null;
  versionId: string | null;
  createdAt: Date;
  /** The intake package list (with offsets) of a ready / submitted draft; read only by the package export. */
  packages?: unknown[] | null;
}

/** MarketService part (structural). */
export interface AuthoredSubmitter {
  /** Non-terminal authored submissions of the caller (checked again inside the submission transaction). */
  openAuthoredSubmissions?(p: Principal): Promise<number>;
  /** Whether the reviewer value is one of the caller's offered candidates (security review M1; checked before packing). */
  reviewerOffered?(p: Principal, reviewer: string): Promise<boolean>;
  submitAuthoredVersion(p: Principal, memberTx: <T>(fn: () => Promise<T>) => Promise<T>, d: { draftId: string; sha256: string; bytes: Buffer; rootName: string; stored?: () => Promise<{ sha256: string | null; bytes: number | null; chunks: Buffer[] } | undefined> }, entry: { title: string; description: string; categories: string[]; labels: string[] }, reviewer: string, openMax: number): Promise<{ versionId: string; entryId: string; fallback: boolean }>;
}

export interface AuthoringConfig {
  packsPerHour: number;
  scanConcurrency: number;
  openSubmissionsMax: number;
  limits: { files: number; bytes: number };
  /** Resets per member per hour (AUTHORING_RESETS_PER_HOUR, default 6). */
  resetsPerHour?: number;
  /** AUTHORING_PACK_TIMEOUT_MS (in-flight drafts older than 3× are interrupted by reconciliation). */
  packTimeoutMs?: number;
  /** AUTHORING_DRAFTS_PER_INSTANCE (default 10): older drafts outside the trial set are deleted (AC8). */
  draftsPerInstance?: number;
  /** AUTHORING_DRAFT_RETENTION_DAYS (default 30): drafts outside the trial set unused this long are deleted (AC8). */
  draftRetentionDays?: number;
}

/**
 * Unscanned archive bytes, in this process's memory only (≤ 64 MiB each, ≤ AUTHORING_SCAN_CONCURRENCY at once). The
 * buffer is dropped as soon as the verdict is written (ready: the bytes go to chunks in the same transaction).
 */
export class DraftByteBuffer {
  private readonly max: number;
  private readonly held = new Map<string, Buffer>();
  constructor(maxConcurrent: number) {
    this.max = maxConcurrent;
  }
  reserve(id: string): boolean {
    if (this.held.size >= this.max) return false;
    this.held.set(id, Buffer.alloc(0));
    return true;
  }
  put(id: string, bytes: Buffer): void {
    if (!this.held.has(id)) throw new Error('not reserved');
    if (bytes.length > 64 * 1024 * 1024) throw new DomainError('too-large', '草稿归档过大', { publicCode: 'archive-too-large' });
    this.held.set(id, bytes);
  }
  get(id: string): Buffer | undefined {
    return this.held.get(id);
  }
  release(id: string): void {
    const b = this.held.get(id);
    if (b !== undefined) b.fill(0);
    this.held.delete(id);
  }
  size(): number {
    return this.held.size;
  }
}

export type AuthoringClosedReason = 'member-removed' | 'tenant-offboarded' | 'local-tools-off' | 'retention-expired' | 'platform-review-consent-removed' | 'platform-role-removed' | 'review-item-invalid';
const CLOSED_MESSAGES: Record<AuthoringClosedReason, string> = {
  'member-removed': '你已不在该空间，创作会话已关闭',
  'tenant-offboarded': '本单位已停用，创作会话已关闭',
  'local-tools-off': '本空间关闭了本地工具，创作会话已关闭',
  'retention-expired': '创作实例数据已过保留期，创作会话已关闭',
  'platform-review-consent-removed': '本单位已把你移出平台审核试用名单，创作实例已停止',
  'platform-role-removed': '你已不是平台管理员，创作实例已停止',
  'review-item-invalid': '审核项已失效，创作实例已停止，请重新开始创作会话',
};

const reviewTrialForbidden = () => new DomainError('forbidden', '只有被分配的审核人可以试用待审版本', { publicCode: 'review-trial-forbidden' });
const reviewSourceOf = (r: { versionId?: string | null; platformVersionId?: string | null }): 'tenant' | 'platform' => (r.platformVersionId !== undefined && r.platformVersionId !== null ? 'platform' : 'tenant');

const notFound = () => new DomainError('not-found', '会话不存在', { publicCode: 'session-not-found' });
const draftNotFound = () => new DomainError('not-found', '草稿不存在', { publicCode: 'draft-not-found' });
const pathInvalid = () => new DomainError('invalid', '工作区路径无效', { publicCode: 'path-invalid' });
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

export class AuthoringService {
  private readonly ports: AuthoringPorts;
  private readonly drafts: DraftStore;
  private readonly market: AuthoredSubmitter;
  private readonly audit: AuditSink;
  private readonly clock: Clock;
  private readonly cfg: AuthoringConfig;
  private readonly hmac: TenantHmac;
  private readonly log: (e: Record<string, unknown>) => void;
  readonly buffer: DraftByteBuffer;
  /** Background tasks (tests await them). */
  readonly tasks = new Set<Promise<void>>();
  /** Protective audits that failed, retried by `retryAudits` (alerted). */
  private readonly pendingAudits: Parameters<AuditSink['record']>[0][] = [];

  constructor(deps: { ports: AuthoringPorts; drafts: DraftStore; market: AuthoredSubmitter; audit: AuditSink; clock: Clock; config: AuthoringConfig; log?: (e: Record<string, unknown>) => void; /** Spec 021 review M1: the draft-packed audit's `pathMac` (unavailable → refused). */ hmac: TenantHmac }) {
    this.hmac = deps.hmac;
    this.ports = deps.ports;
    this.drafts = deps.drafts;
    this.market = deps.market;
    this.audit = deps.audit;
    this.clock = deps.clock;
    this.cfg = deps.config;
    this.log = deps.log ?? (() => undefined);
    this.buffer = new DraftByteBuffer(deps.config.scanConcurrency);
  }

  /** Grant: audit first, failure means no effect. */
  private async grant(e: Parameters<AuditSink['record']>[0]): Promise<void> {
    try {
      await this.audit.record(e);
    } catch (error) {
      this.log({ level: 'alert', event: 'audit.write-failed', type: e.type });
      throw new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable', cause: error });
    }
  }

  /** Protective: the action already happened; a failed audit is queued for retry and alerted (AC12). */
  async protect(e: Parameters<AuditSink['record']>[0]): Promise<void> {
    try {
      await this.audit.record(e);
    } catch {
      this.log({ level: 'alert', event: 'audit.write-failed', type: e.type, retry: true });
      this.pendingAudits.push(e);
    }
  }

  async retryAudits(): Promise<number> {
    let n = 0;
    for (const e of this.pendingAudits.splice(0)) {
      try {
        await this.audit.record(e);
        n++;
      } catch {
        this.pendingAudits.push(e);
      }
    }
    return n;
  }

  pendingAuditCount(): number {
    return this.pendingAudits.length;
  }

  // ── sessions ──

  async createSession(p: Principal, spaceId: string): Promise<{ sessionId: string; instanceId: string; purpose: string }> {
    const s = await this.ports.createSession(p, spaceId);
    return s;
  }

  /** The caller's own authoring session or 404 (other members, admins and auditors alike). */
  private async ownSession(p: Principal, sessionId: string): Promise<AuthoringSessionRef> {
    const s = await this.ports.session(p, sessionId);
    if (s === undefined || s.memberId !== p.memberId || s.tenantId !== p.tenantId || s.kind !== 'authoring') throw notFound();
    return s;
  }

  // ── names, paths and lists are detected before they are stored or shown ──

  private redact(text: string | null | undefined, placeholder = '<redacted>'): string | null {
    if (text === null || text === undefined) return null;
    return this.ports.sensitive(text) ? placeholder : text;
  }

  private redactList(items: readonly string[]): string[] {
    return items.slice(0, 200).map((x, i) => (this.ports.sensitive(x) ? `<redacted-path-${i + 1}>` : x.slice(0, 512)));
  }

  // ── trial and submission ──

  /** Starts packing `path` for a trial (202 with the draft); progress through `authoring.draft-updated`. */
  async requestTrial(p: Principal, sessionId: string, input: { path: string; requestId?: string }): Promise<DraftView> {
    const s = await this.ownSession(p, sessionId);
    const rel = resolveWorkspacePath('workspace', input.path, '/ws');
    if (!rel.ok) throw pathInvalid();
    if (input.requestId !== undefined && !this.ports.consumeTrialRequest(p.tenantId, sessionId, input.requestId, rel.path)) throw new DomainError('conflict', '试用请求已失效或与路径不符', { publicCode: 'trial-request-invalid' });
    return this.start(p, s, rel.path, 'trial', undefined);
  }

  /**
   * Spec 053 (prototype period, DSH-like): the agent's `plugin_manager install_bundle` starts the trial by itself — pack,
   * scan, then the instance restarts with it when idle; no "试用" click. A pack already running on the instance is waited
   * for (up to about two minutes); a refusal goes to the agent as text. Never throws.
   */
  async autoTrial(tenantId: string, memberId: string, sessionId: string, requestId: string, path: string): Promise<void> {
    if (this.ports.principal === undefined) return;
    let p: Principal;
    try {
      p = await this.ports.principal(tenantId, memberId);
    } catch {
      return;
    }
    const rel = resolveWorkspacePath('workspace', path, '/ws');
    if (!rel.ok || !this.ports.consumeTrialRequest(tenantId, sessionId, requestId, rel.path)) return;
    for (let attempt = 0; ; attempt++) {
      try {
        const s = await this.ownSession(p, sessionId);
        await this.start(p, s, rel.path, 'trial', undefined, true);
        return;
      } catch (error) {
        const code = error instanceof DomainError ? error.publicCode : undefined;
        if (code === 'authoring-busy' && attempt < 24) {
          await new Promise((r) => setTimeout(r, 5_000));
          continue;
        }
        this.log({ level: 'warn', event: 'authoring.auto-trial-refused', tenantId, sessionId, code: code ?? 'error' });
        const text = code === 'rate-limited' ? '打包过于频繁（每小时有上限），请稍后再请求安装' : code === 'authoring-busy' ? '上一次试用仍在打包或扫描，请稍后再请求安装' : '试用暂时无法开始，请稍后再试';
        await this.ports.notifyAgent?.(tenantId, sessionId, `[古灵试用] ${text}。`).catch(() => undefined);
        return;
      }
    }
  }
  /** Spec 053: per draft in progress, what its events carry besides the state (path, started by the agent). */
  private readonly draftInfo = new Map<string, { path: string; auto: boolean }>();

  async submit(p: Principal, input: { sessionId: string; path: string; entry: { title: string; description: string; categories?: string[]; labels?: string[] }; reviewer: string }): Promise<DraftView> {
    const s = await this.ownSession(p, input.sessionId);
    const rel = resolveWorkspacePath('workspace', input.path, '/ws');
    if (!rel.ok) throw pathInvalid();
    const entry = { title: input.entry.title, description: input.entry.description, categories: input.entry.categories ?? [], labels: input.entry.labels ?? [] };
    for (const t of [entry.title, entry.description, ...entry.categories, ...entry.labels]) if (this.ports.sensitive(t)) throw new DomainError('invalid', '条目文本含敏感信息', { publicCode: 'text-sensitive' });
    if (this.market.reviewerOffered !== undefined && !(await this.market.reviewerOffered(p, input.reviewer))) throw new DomainError('invalid', '审核人无效', { publicCode: 'reviewer-invalid' });
    // AC10: the per-member cap answers 429 before anything is packed (re-checked in the submission transaction).
    if (this.market.openAuthoredSubmissions !== undefined && (await this.market.openAuthoredSubmissions(p)) >= this.cfg.openSubmissionsMax) throw new DomainError('rate-limited', '未决的提交过多，请等待审核后再提交', { publicCode: 'submission-quota' });
    return this.start(p, s, rel.path, 'submit', { entry, reviewer: input.reviewer });
  }

  private async start(p: Principal, s: AuthoringSessionRef, path: string, purpose: 'trial' | 'submit', submit: { entry: { title: string; description: string; categories: string[]; labels: string[] }; reviewer: string } | undefined, auto = false): Promise<DraftView> {
    if ((await this.drafts.inFlight(p.tenantId, p.memberId, s.instanceId)) > 0) throw new DomainError('rate-limited', '该创作实例已有打包任务在进行', { publicCode: 'authoring-busy' });
    if ((await this.drafts.packsLastHour(p.tenantId, p.memberId)) >= this.cfg.packsPerHour) throw new DomainError('rate-limited', '打包过于频繁，请稍后再试', { publicCode: 'rate-limited' });
    const id = randomUUID();
    if (!this.buffer.reserve(id)) throw new DomainError('rate-limited', '服务繁忙，请稍后再试', { publicCode: 'authoring-busy' });
    const sourcePath = this.redact(path) ?? '<redacted>';
    try {
      // Spec 021 review M1: the path only as a tenant HMAC (domain `audit-path:`); no HMAC → refused, no keyless digest.
      let pathMac: { mac: Buffer; kekVersion: number };
      try {
        pathMac = await this.hmac.hmac(p.tenantId, Buffer.from(`audit-path:${path}`, 'utf8'));
      } catch (error) {
        throw cryptoUnavailable(error);
      }
      // Audit first: no audit, no draft row and no pack.
      await this.grant({ type: 'authoring.draft-packed', tenantId: p.tenantId, actor: p.memberId, target: id, after: { draftId: id, purpose, pathMac: pathMac.mac.toString('hex'), macVersion: pathMac.kekVersion, phase: 'started' } });
      await this.drafts.insert({ id, tenantId: p.tenantId, memberId: p.memberId, spaceId: s.spaceId, instanceId: s.instanceId, purpose, sourcePath });
    } catch (error) {
      this.buffer.release(id);
      throw error;
    }
    this.draftInfo.set(id, { path: sourcePath, auto });
    const task = this.run(p, s, id, path, purpose, submit).catch((error: unknown) => this.log({ level: 'alert', event: 'authoring.task-failed', tenantId: p.tenantId, draftId: id, error: String(error) })).finally(() => {
      this.buffer.release(id);
      this.draftInfo.delete(id);
      this.tasks.delete(task);
    });
    this.tasks.add(task);
    return (await this.drafts.get(p.tenantId, p.memberId, id))!;
  }

  private async emit(s: AuthoringSessionRef, payload: Record<string, unknown>): Promise<void> {
    const info = typeof payload.draftId === 'string' ? this.draftInfo.get(payload.draftId) : undefined;
    await this.ports.appendEvent(s.tenantId, s.id, 'authoring.draft-updated', info === undefined ? payload : { ...payload, path: info.path, ...(info.auto ? { auto: true } : {}) }).catch(() => undefined);
  }

  private async rejectDraft(p: Principal, s: AuthoringSessionRef, id: string, purpose: string, codes: string[], details: string[], findings: DraftFinding[]): Promise<void> {
    // Protective (the bytes are dropped whatever happens): the row keeps codes, placeholder findings and the hash only.
    await this.drafts.reject(p.tenantId, p.memberId, id, codes, this.redactList(details), findings.map((f) => ({ package: f.package, location: f.location, path: f.location === 'path' || this.ports.sensitive(f.path) ? '<redacted-path>' : f.path.slice(0, 512), rule: f.rule, count: f.count })));
    await this.protect({ type: 'authoring.draft-decided', tenantId: p.tenantId, actor: 'system', target: id, after: { draftId: id, outcome: 'rejected', codes, findings: findings.length } });
    await this.emit(s, { draftId: id, state: 'rejected', phase: 'done', purpose, codes });
    if (purpose === 'trial') await this.ports.notifyAgent?.(p.tenantId, s.id, trialRejectedNotice(codes)).catch(() => undefined);
  }

  private async run(p: Principal, s: AuthoringSessionRef, id: string, path: string, purpose: 'trial' | 'submit', submit: { entry: { title: string; description: string; categories: string[]; labels: string[] }; reviewer: string } | undefined): Promise<void> {
    await this.emit(s, { draftId: id, state: 'packing', phase: 'pack', purpose });
    let packed: PackResult;
    try {
      packed = await this.ports.pack(p.tenantId, s.instanceId, path);
    } catch (error) {
      this.log({ level: 'warn', event: 'authoring.pack-unavailable', tenantId: p.tenantId, draftId: id, error: String(error) });
      return this.rejectDraft(p, s, id, purpose, ['pack-failed'], [], []);
    }
    if (!packed.ok) return this.rejectDraft(p, s, id, purpose, [packed.code], packed.items, []);
    const digest = sha(packed.bytes);
    this.buffer.put(id, packed.bytes);
    let rootName: string | null = null;
    let rootVersion: string | null = null;
    await this.drafts.scanning(p.tenantId, p.memberId, id, digest, packed.bytes.length, null, null);
    await this.emit(s, { draftId: id, state: 'scanning', phase: 'scan', purpose });
    let report: IntakeReport;
    try {
      report = await this.ports.scan(packed.bytes, digest);
    } catch (error) {
      this.log({ level: 'warn', event: 'authoring.scan-failed', tenantId: p.tenantId, draftId: id, error: String(error) });
      return this.rejectDraft(p, s, id, purpose, [String((error as { code?: string }).code ?? 'intake-unavailable').replace(/[^a-z0-9-]/g, '').slice(0, 48) || 'intake-unavailable'], [], []);
    }
    rootName = report.root?.name ?? null;
    rootVersion = report.root?.version ?? null;
    // Facts for the decision, all from the database or the host side.
    const deps = report.packages.filter((x) => x.name !== rootName || x.version !== rootVersion).map((x) => ({ name: x.name, version: x.version, integrity: x.integrity }));
    const facts = await this.drafts.dependencyTriples(p.tenantId, p.memberId, deps);
    const names = rootName === null ? [] : [rootName];
    const reserved = new Set([...(await this.drafts.reservedNames(p.tenantId, names)), ...(await this.ports.baseBundles(p.tenantId, s.instanceId))].map((n) => n.toLowerCase()));
    const collisions = rootName === null ? [] : await this.ports.collisions(p.tenantId, p.memberId, s.spaceId, s.instanceId, rootName);
    const d = decideDraft(report, {
      served: packed.served,
      viewTriples: facts.filter((f) => f.inView),
      acceptedTriples: facts.filter((f) => f.accepted),
      reservedRootNames: reserved,
      collisions,
      registeredRules: this.ports.registeredRules,
      kernelPreps: this.ports.kernelPreps,
    });
    // Names and lists are checked before anything is stored or shown (AC8).
    const safeRoot = this.redact(rootName);
    const safeVersion = this.redact(rootVersion);
    const nameHit = (rootName !== null && safeRoot !== rootName) || (rootVersion !== null && safeVersion !== rootVersion);
    if (d.outcome === 'rejected' || nameHit || safeRoot === null || safeVersion === null) {
      const codes = d.outcome === 'rejected' ? d.codes : ['sensitive-root'];
      return this.rejectDraft(p, s, id, purpose, codes, [], d.findings);
    }
    // Spec 050: `loadable` and `bundled` travel with the draft's packages (own-package rows; kernel-scope check at verify).
    const packages = report.packages.map((x) => ({ name: x.name, version: x.version, integrity: x.integrity, file: x.file, offset: x.offset, length: x.length, hasInstallScript: x.hasInstallScript, dependencies: x.dependencies, bundled: x.bundled, loadable: x.loadable === true, ...(x.engines === undefined ? {} : { engines: x.engines }) }));
    const skills = report.classification.skills.map((x) => ({ name: x.name, description: x.description }));
    const hints = [...new Set(report.hints.map((h) => h.kind))];
    const trialId = purpose === 'trial' ? randomUUID() : undefined;
    try {
      await this.drafts.ready(p.tenantId, p.memberId, id, { rootName: safeRoot, rootVersion: safeVersion, packages, skills, hints, findings: [] }, this.buffer.get(id)!, trialId === undefined ? undefined : { id: trialId, instanceId: s.instanceId, spaceId: s.spaceId, sha256: digest }, async () => {
        await this.grant({ type: 'authoring.draft-decided', tenantId: p.tenantId, actor: 'system', target: id, after: { draftId: id, outcome: 'ready', codes: [], findings: 0, sha256: digest } });
        if (trialId !== undefined) await this.grant({ type: 'authoring.trial-added', tenantId: p.tenantId, actor: p.memberId, target: s.instanceId, after: { instanceId: s.instanceId, origin: 'draft', draftId: id, sha256: digest } });
      });
    } catch (error) {
      this.log({ level: 'alert', event: 'authoring.ready-failed', tenantId: p.tenantId, draftId: id, error: String(error) });
      return this.rejectDraft(p, s, id, purpose, ['pack-failed'], [], []);
    }
    await this.emit(s, { draftId: id, state: 'ready', phase: purpose === 'trial' ? 'done' : 'decide', purpose, rootName: safeRoot });
    if (purpose === 'trial') {
      await this.ports.recompose(p.tenantId, p.memberId, s.spaceId, s.instanceId);
      return;
    }
    try {
      const r = await this.market.submitAuthoredVersion(p, (fn) => this.drafts.inMember(p.tenantId, p.memberId, fn), { draftId: id, sha256: digest, bytes: this.buffer.get(id)!, rootName: safeRoot, ...(this.drafts.storedArchive === undefined ? {} : { stored: () => this.drafts.storedArchive!(p.tenantId, id) }) }, submit!.entry, submit!.reviewer, this.cfg.openSubmissionsMax);
      await this.drafts.markSubmitted(p.tenantId, p.memberId, id, r.versionId);
      await this.emit(s, { draftId: id, state: 'submitted', phase: 'done', purpose, versionId: r.versionId });
    } catch (error) {
      const code = error instanceof DomainError && error.publicCode !== undefined ? error.publicCode : 'submission-failed';
      this.log({ level: 'warn', event: 'authoring.submit-failed', tenantId: p.tenantId, draftId: id, code, error: String((error as { cause?: unknown }).cause ?? error).slice(0, 200) });
      await this.emit(s, { draftId: id, state: 'ready', phase: 'done', purpose, codes: [code] });
    } finally {
      // Protective (L3): the submission's draft bytes are not kept once the version has its own chunks (or failed).
      await this.drafts.dropSubmitChunks?.(p.tenantId, p.memberId, id).catch((error: unknown) => this.log({ level: 'warn', event: 'authoring.chunks-drop-failed', tenantId: p.tenantId, draftId: id, error: String(error).slice(0, 200) }));
    }
  }

  // ── views and removal ──

  async trials(p: Principal, sessionId: string): Promise<{ trials: { id: string; origin: 'draft' | 'review'; draftId?: string; versionId?: string; reviewSource?: 'tenant' | 'platform'; rootName: string; sha256: string; effective: boolean }[]; drafts: DraftView[]; pendingRestart: boolean }> {
    const s = await this.ownSession(p, sessionId);
    const rows = await this.drafts.trialRows(p.tenantId, p.memberId, s.instanceId);
    const drafts = await this.drafts.listForInstance(p.tenantId, p.memberId, s.instanceId);
    // A trial is effective once the running instance's current generation holds its archive (unknown: not effective).
    const current = new Set((await this.ports.currentArchives?.(p.tenantId, s.instanceId).catch(() => undefined)) ?? []);
    const trials = rows.map((r) => {
      const versionId = r.platformVersionId ?? r.versionId;
      return { id: r.id, origin: r.origin, ...(r.draftId === null ? {} : { draftId: r.draftId }), ...(versionId === null || versionId === undefined ? {} : { versionId }), ...(r.origin === 'review' ? { reviewSource: reviewSourceOf(r) } : {}), rootName: r.rootName, sha256: r.sha256, effective: current.has(r.sha256) };
    });
    return { trials, drafts, pendingRestart: trials.some((t) => !t.effective) };
  }

  async draft(p: Principal, draftId: string): Promise<DraftView> {
    const d = await this.drafts.get(p.tenantId, p.memberId, draftId);
    if (d === undefined) throw draftNotFound();
    return d;
  }

  /**
   * "导出插件包" (grant): the author's own ready / submitted draft's root package, sliced from its stored bytes and checked
   * against the draft's hash and the package's integrity (`rootPackageOf`). Audit first; no audit, no export.
   */
  async exportPackage(p: Principal, draftId: string): Promise<ExportedPackage> {
    const d = await this.drafts.get(p.tenantId, p.memberId, draftId);
    if (d === undefined) throw draftNotFound();
    if ((d.state !== 'ready' && d.state !== 'submitted') || d.sha256 === null || d.rootName === null || d.rootVersion === null || this.drafts.bytes === undefined) throw packageUnavailable();
    const archive = await this.drafts.bytes(p.tenantId, p.memberId, draftId);
    if (archive === undefined) throw packageUnavailable();
    const pkg = rootPackageOf(archive, d.sha256, d.packages, d.rootName, d.rootVersion);
    await this.grant({ type: 'authoring.package-exported', tenantId: p.tenantId, actor: p.memberId, target: draftId, after: { source: 'draft', draftId, sha256: d.sha256, integrity: pkg.integrity, bytes: pkg.bytes.length } });
    return pkg;
  }

  /** Protective: the draft leaves the trial set and loses its bytes; the audit never blocks it. */
  async discard(p: Principal, draftId: string): Promise<void> {
    const d = await this.drafts.get(p.tenantId, p.memberId, draftId);
    if (d === undefined) throw draftNotFound();
    await this.drafts.discard(p.tenantId, p.memberId, draftId);
    await this.protect({ type: 'authoring.trial-removed', tenantId: p.tenantId, actor: p.memberId, target: draftId, after: { origin: 'draft', draftId, sha256: d.sha256, reason: 'discarded' } });
    if (d.spaceId !== undefined && d.instanceId !== undefined) await this.ports.recompose(p.tenantId, p.memberId, d.spaceId, d.instanceId);
  }


  // ── plugin directories, reset and review trials ──

  async pluginDirs(p: Principal, sessionId: string): Promise<{ dirs: { path: string; name: string; version: string }[]; partial: boolean }> {
    const s = await this.ownSession(p, sessionId);
    const r = await this.ports.indexPlugins(p.tenantId, s.instanceId);
    // Names, versions and paths are checked before they are shown (placeholders on a hit).
    return { dirs: r.dirs.slice(0, 100).map((d, i) => ({ path: this.redact(d.path, `<redacted-path-${i + 1}>`)!, name: this.redact(d.name)!, version: this.redact(d.version)! })), partial: r.partial || r.dirs.length > 100 };
  }

  private readonly resets = new Map<string, number[]>();

  /** Protective: the reset proceeds even if its audit fails (retried). */
  async reset(p: Principal, sessionId: string, confirm: boolean): Promise<void> {
    if (confirm !== true) throw new DomainError('invalid', '需要确认', { publicCode: 'invalid' });
    const s = await this.ownSession(p, sessionId);
    if ((await this.drafts.inFlight(p.tenantId, p.memberId, s.instanceId)) > 0 || this.ports.preparing(s.instanceId)) throw new DomainError('conflict', '该创作实例正在打包或准备，请稍后再试', { publicCode: 'state-conflict' });
    const now = this.clock.now().getTime();
    const key = `${p.tenantId}|${p.memberId}`;
    const recent = (this.resets.get(key) ?? []).filter((t) => t > now - 3_600_000);
    if (recent.length >= (this.cfg.resetsPerHour ?? 6)) throw new DomainError('rate-limited', '重置过于频繁，请稍后再试', { publicCode: 'rate-limited' });
    this.resets.set(key, [...recent, now]);
    await this.ports.reset(p.tenantId, p.memberId, s.spaceId, s.instanceId);
    await this.protect({ type: 'authoring.reset', tenantId: p.tenantId, actor: p.memberId, target: s.instanceId, after: { instanceId: s.instanceId, sessionId } });
  }

  /**
   * Grant: the assigned reviewer tries a pending-review version in their own authoring instance. `tenant` (spec 043): a
   * version of the caller's tenant market (non-fallback reviewer). `platform` (spec 049): a platform market version, in the
   * caller's own tenant, judged in the order of spec 049 AC2 — the platform identity only answers "is the current reviewer";
   * the space, local tools, host and quota follow the member's tenant roles (spec 048 D4). A failed pre-check creates nothing.
   */
  async reviewTrial(p: Principal, spaceId: string, versionId: string, source: 'tenant' | 'platform' = 'tenant'): Promise<{ id: string; origin: 'review'; versionId: string; reviewSource: 'tenant' | 'platform'; rootName: string; sha256: string; effective: boolean }> {
    if (source === 'platform') return this.platformReviewTrial(p, spaceId, versionId);
    const v = await this.drafts.reviewVersion(p.tenantId, p.memberId, versionId);
    if (v === undefined || !v.admissible) throw reviewTrialForbidden();
    if (v.buildRequired) throw new DomainError('conflict', '该版本需要构建，不能在创作实例中试用', { publicCode: 'review-trial-build-required' });
    let instanceId = await this.ports.authoringInstance(p.tenantId, p.memberId, spaceId);
    if (instanceId === undefined) instanceId = (await this.ports.createSession(p, spaceId)).instanceId;
    const id = randomUUID();
    const target = instanceId;
    await this.drafts.addReviewTrial(p.tenantId, p.memberId, { id, instanceId: target, spaceId, versionId, rootName: v.rootName, sha256: v.sha256 }, () =>
      this.grant({ type: 'authoring.trial-added', tenantId: p.tenantId, actor: p.memberId, target, after: { instanceId: target, origin: 'review', source: 'tenant', versionId, sha256: v.sha256 } }));
    await this.ports.recompose(p.tenantId, p.memberId, spaceId, target);
    return { id, origin: 'review', versionId, reviewSource: 'tenant', rootName: v.rootName, sha256: v.sha256, effective: false };
  }

  private async platformReviewTrial(p: Principal, spaceId: string, versionId: string): Promise<{ id: string; origin: 'review'; versionId: string; reviewSource: 'platform'; rootName: string; sha256: string; effective: boolean }> {
    const { platformReviewTarget, canEnterSpace, spaceKernelVersion } = this.ports;
    if (platformReviewTarget === undefined || canEnterSpace === undefined || spaceKernelVersion === undefined) throw new DomainError('unavailable', '创作功能暂不可用，请稍后再试', { publicCode: 'authoring-unavailable' });
    // 1–2: `platform.market.review` and the database judgement; one code and message whatever the reason (no existence leak).
    let v: PlatformReviewTrialTarget;
    try {
      v = await platformReviewTarget(p, versionId);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'forbidden') throw reviewTrialForbidden();
      throw error;
    }
    if (!v.admissible) throw reviewTrialForbidden();
    // 3–4
    if (!v.allowed) throw new DomainError('conflict', '本单位未把你列入平台审核试用名单，请联系本单位租户管理员', { publicCode: 'review-trial-not-allowed' });
    if (v.buildRequired) throw new DomainError('conflict', '该版本需要构建，不能在创作实例中试用', { publicCode: 'review-trial-build-required' });
    // 7 (space access first, so another space's kernel version is never read), then 5–6
    await canEnterSpace(p, spaceId);
    const kernel = await spaceKernelVersion(p.tenantId, spaceId);
    if (!v.kernelVersions.includes(kernel) || !v.authoringKernels.includes(kernel)) throw new DomainError('conflict', '该版本没有当前内核版本的创作参考数据；待审版本不能重新检查，需以新版本号重新导入', { publicCode: 'review-trial-unavailable' });
    if (v.conflicts.length > 0) throw new DomainError('conflict', '该版本的包与本单位可用的插件同名同版本但内容不同', { publicCode: 'review-trial-conflict', details: v.conflicts.slice(0, 50) });
    // 7: the instance under the member's own rules (createAuthoringSession: local tools, host, quota)
    let instanceId = await this.ports.authoringInstance(p.tenantId, p.memberId, spaceId);
    if (instanceId === undefined) instanceId = (await this.ports.createSession(p, spaceId)).instanceId;
    const id = randomUUID();
    const target = instanceId;
    // 8: the row (the definer trigger re-checks under `for share`) and the grant audit in one transaction
    await this.drafts.addReviewTrial(p.tenantId, p.memberId, { id, instanceId: target, spaceId, platformVersionId: versionId, rootName: v.rootName, sha256: v.sha256 }, () =>
      this.grant({ type: 'authoring.trial-added', tenantId: p.tenantId, actor: p.memberId, target, after: { instanceId: target, origin: 'review', source: 'platform', versionId, sha256: v.sha256 } }));
    await this.ports.recompose(p.tenantId, p.memberId, spaceId, target);
    return { id, origin: 'review', versionId, reviewSource: 'platform', rootName: v.rootName, sha256: v.sha256, effective: false };
  }

  /** Protective: the member's own trial item leaves (next composition). Tenant and platform review items alike. */
  async removeReviewTrial(p: Principal, trialId: string): Promise<void> {
    const t = await this.drafts.removeTrialById(p.tenantId, p.memberId, trialId);
    if (t === undefined) throw new DomainError('not-found', '试用项不存在', { publicCode: 'trial-not-found' });
    await this.protect({ type: 'authoring.trial-removed', tenantId: p.tenantId, actor: p.memberId, target: t.instanceId, after: { instanceId: t.instanceId, origin: t.origin, ...(t.origin === 'review' ? { source: reviewSourceOf(t) } : {}), versionId: t.platformVersionId ?? t.versionId, sha256: t.sha256, reason: 'removed' } });
    await this.ports.recompose(p.tenantId, p.memberId, t.spaceId, t.instanceId);
  }

  // ── lifecycle hooks (protective; design 2.4, AC3, AC12) ──

  /**
   * Closes an authoring instance (protective, never blocked by its audit): every session on it gets `authoring.closed
   * { reason }` and is interrupted; with `drop`, the instance stops, its kernel home, HOME and workspace are deleted on the
   * host and the instance's drafts and trial rows are deleted; without, it only stops (data kept). Returns whether the
   * instance was handled (a failure is alerted and left to the next reconciliation).
   */
  private async close(tenantId: string, instanceId: string, reason: AuthoringClosedReason, drop: boolean): Promise<boolean> {
    try {
      const sessions = (await this.ports.sessionsOn?.(tenantId, instanceId).catch(() => [] as string[])) ?? [];
      for (const sid of sessions) {
        await this.ports.appendEvent(tenantId, sid, 'authoring.closed', { reason }).catch(() => undefined);
        await this.ports.interruptSession?.(tenantId, sid, CLOSED_MESSAGES[reason]).catch(() => undefined);
      }
      let removedDrafts = 0;
      if (drop) {
        if (this.ports.dropInstance === undefined) return false;
        await this.ports.dropInstance(tenantId, instanceId);
        if (this.drafts.systemDrafts !== undefined && this.drafts.systemCleanup !== undefined && this.drafts.systemTrials !== undefined) {
          for (const t of await this.drafts.systemTrials()) if (t.tenantId === tenantId && t.instanceId === instanceId) await this.drafts.systemCleanup('delete-trial', tenantId, t.trialId);
          for (const d of await this.drafts.systemDrafts(null)) if (d.tenantId === tenantId && d.instanceId === instanceId && (await this.drafts.systemCleanup('delete-draft', tenantId, d.draftId))) removedDrafts++;
        }
      } else {
        await this.ports.stopInstance?.(tenantId, instanceId);
      }
      await this.protect({ type: 'authoring.closed', tenantId, actor: 'system', target: instanceId, after: { instanceId, reason, removedDrafts, homeDeleted: drop } });
      return true;
    } catch (error) {
      this.log({ level: 'alert', event: 'authoring.close-failed', tenantId, instanceId, reason, error: String(error).slice(0, 200) });
      return false;
    }
  }

  /** The member left a space (`spaceId`) or every space (member disabled): their authoring instances there are dropped. */
  async onMembershipRemoved(tenantId: string, memberId: string, spaceId?: string): Promise<number> {
    let n = 0;
    for (const i of (await this.ports.authoringInstances?.(tenantId, { memberId, ...(spaceId === undefined ? {} : { spaceId }) })) ?? []) if (await this.close(tenantId, i.instanceId, 'member-removed', true)) n++;
    return n;
  }

  /** A space was disabled: every authoring instance in it is dropped (its members left it). */
  async onSpaceDisabled(tenantId: string, spaceId: string): Promise<number> {
    let n = 0;
    for (const i of (await this.ports.authoringInstances?.(tenantId, { spaceId })) ?? []) if (await this.close(tenantId, i.instanceId, 'member-removed', true)) n++;
    return n;
  }

  /** The tenant was offboarded: every authoring instance of the tenant is dropped. */
  async onTenantOffboarded(tenantId: string): Promise<number> {
    let n = 0;
    for (const i of (await this.ports.authoringInstances?.(tenantId, {})) ?? []) if (await this.close(tenantId, i.instanceId, 'tenant-offboarded', true)) n++;
    return n;
  }

  /**
   * Retention (REQ-SES-009): the instance's last session row is gone and its data is being deleted by the caller; its
   * drafts and trial rows go with it and `authoring.closed { retention-expired }` is audited.
   */
  async onRetentionExpired(tenantId: string, instanceId: string): Promise<void> {
    let removedDrafts = 0;
    if (this.drafts.systemDrafts !== undefined && this.drafts.systemCleanup !== undefined && this.drafts.systemTrials !== undefined) {
      for (const t of await this.drafts.systemTrials()) if (t.tenantId === tenantId && t.instanceId === instanceId) await this.drafts.systemCleanup('delete-trial', tenantId, t.trialId);
      for (const d of await this.drafts.systemDrafts(null)) if (d.tenantId === tenantId && d.instanceId === instanceId && (await this.drafts.systemCleanup('delete-draft', tenantId, d.draftId))) removedDrafts++;
    }
    await this.protect({ type: 'authoring.closed', tenantId, actor: 'system', target: instanceId, after: { instanceId, reason: 'retention-expired', removedDrafts, homeDeleted: true } });
  }

  /**
   * Spec 049 AC5 (security M1 / L4): running authoring instances whose mounted or preparing generation holds a platform review
   * item no longer admissible — found from the preparation records. Consent removed or platform identity lost: stopped at
   * once (data kept); anything else (returned, approved, reassigned, a package decision revoked): restarted at once with a
   * new composition — when the restart fails or did not happen, the instance is stopped instead (data kept; security review
   * L1), and only what actually happened is audited. Each instance on its own (a failure is alerted, the rest continue).
   */
  async sweepPlatformReviewMounted(): Promise<number> {
    if (this.ports.reviewMounted === undefined) return 0;
    let rows: Awaited<ReturnType<NonNullable<AuthoringPorts['reviewMounted']>>>;
    try {
      rows = await this.ports.reviewMounted();
    } catch (error) {
      this.log({ level: 'alert', event: 'authoring.review-mounted-failed', error: String(error).slice(0, 200) });
      return 0;
    }
    // One action per instance: stopping wins over restarting.
    const byInstance = new Map<string, (typeof rows)[number]>();
    const rank = { role: 0, consent: 1, review: 2 } as const;
    for (const r of rows) {
      const key = `${r.tenantId}|${r.instanceId}`;
      const prev = byInstance.get(key);
      if (prev === undefined || rank[r.reason] < rank[prev.reason]) byInstance.set(key, r);
    }
    let n = 0;
    for (const r of byInstance.values()) {
      if (r.reason === 'review') {
        let restarted = false;
        try {
          restarted = (await this.ports.restartNow?.(r.tenantId, r.instanceId, 'review-item-invalid')) === true;
        } catch (error) {
          this.log({ level: 'alert', event: 'authoring.restart-failed', tenantId: r.tenantId, instanceId: r.instanceId, error: String(error).slice(0, 200) });
        }
        if (restarted) {
          await this.protect({ type: 'authoring.closed', tenantId: r.tenantId, actor: 'system', target: r.instanceId, after: { instanceId: r.instanceId, reason: 'review-item-invalid', platformVersionId: r.platformVersionId, restarted: true } });
          n++;
        } else if (await this.close(r.tenantId, r.instanceId, 'review-item-invalid', false)) {
          n++;
        }
        continue;
      }
      if (await this.close(r.tenantId, r.instanceId, r.reason === 'consent' ? 'platform-review-consent-removed' : 'platform-role-removed', false)) n++;
    }
    return n;
  }

  /** AC3: local tools were turned off in the space — idle authoring instances stop (and are not started again). */
  async sweepLocalToolsOff(): Promise<number> {
    let n = 0;
    for (const i of (await this.ports.localToolsOff?.().catch(() => [])) ?? []) if (i.idle && (await this.close(i.tenantId, i.instanceId, 'local-tools-off', false))) n++;
    return n;
  }

  // ── reconciliation and clean-up (system; corrections only) ──

  private lastReconcile = 0;

  /**
   * Design L8: in-flight drafts this process does not hold (server restart) or older than 3 × the pack timeout become
   * `rejected: pack-interrupted`; drafts of members who left the space and inadmissible trial rows are removed; rejected
   * drafts older than 7 days and discarded drafts lose their rows. `startup`: every in-flight draft not held here.
   * Runs at most every 10 minutes unless forced. Returns the number of corrections.
   */
  /**
   * Spec 049 AC1 (security M1): a member left the tenant's platform review trial list — the forced reconciliation stops
   * their authoring instances holding a platform review item at once (`platform-review-consent-removed`).
   */
  onPlatformReviewConsentRevoked(): void {
    this.versionChanged();
  }

  /** A market version's review state changed (decision, reassignment, withdrawal): review trial rows are re-judged now. */
  versionChanged(): void {
    void this.reconcile({ force: true }).catch((error: unknown) => this.log({ level: 'alert', event: 'authoring.reconcile-failed', error: String(error).slice(0, 200) }));
  }

  async reconcile(o: { startup?: boolean; force?: boolean } = {}): Promise<number> {
    const now = this.clock.now().getTime();
    if (o.startup !== true && o.force !== true && now - this.lastReconcile < 600_000) return 0;
    this.lastReconcile = now;
    let n = 0;
    // Spec 049 security review M2: the stop / restart of invalid platform review items runs first, and every later step (and
    // each per-row recomposition) is isolated — a failing step is alerted and never keeps the others from running.
    const step = async (name: string, fn: () => Promise<number>): Promise<void> => {
      try {
        n += await fn();
      } catch (error) {
        this.log({ level: 'alert', event: 'authoring.reconcile-step-failed', step: name, error: String(error).slice(0, 200) });
      }
    };
    await step('platform-review-mounted', () => this.sweepPlatformReviewMounted());
    const { systemDrafts, systemCleanup, systemTrials } = this.drafts;
    if (systemDrafts !== undefined && systemCleanup !== undefined && systemTrials !== undefined) {
      await step('drafts', async () => {
        let k = 0;
        const stale = now - 3 * (this.cfg.packTimeoutMs ?? 120_000);
        const all = await systemDrafts.call(this.drafts, null);
        // AC8: per instance at most AUTHORING_DRAFTS_PER_INSTANCE drafts; the oldest outside the trial set go first.
        const overflow = new Set<string>();
        const perInstance = new Map<string, typeof all>();
        for (const d of all) if (d.state !== 'packing' && d.state !== 'scanning') perInstance.set(`${d.tenantId}|${d.instanceId}`, [...(perInstance.get(`${d.tenantId}|${d.instanceId}`) ?? []), d]);
        const cap = this.cfg.draftsPerInstance ?? 10;
        for (const list of perInstance.values()) {
          let excess = list.length - cap;
          for (const d of list.toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
            if (excess <= 0) break;
            if (d.inTrial) continue;
            overflow.add(d.draftId);
            excess--;
          }
        }
        const retainedSince = now - (this.cfg.draftRetentionDays ?? 30) * 86_400_000;
        for (const d of all) {
          const inFlight = d.state === 'packing' || d.state === 'scanning';
          let action: 'delete-draft' | 'reject-draft' | undefined;
          if (inFlight && this.buffer.get(d.draftId) === undefined && (o.startup === true || d.createdAt.getTime() < stale)) action = 'reject-draft';
          else if (!d.memberInSpace) action = 'delete-draft';
          else if (d.state === 'discarded' || (d.state === 'rejected' && d.decidedAt !== null && d.decidedAt.getTime() < now - 7 * 86_400_000)) action = 'delete-draft';
          else if (!inFlight && !d.inTrial && (overflow.has(d.draftId) || d.lastUsedAt.getTime() < retainedSince)) action = 'delete-draft';
          if (action === undefined) continue;
          if (await systemCleanup.call(this.drafts, action, d.tenantId, d.draftId, action === 'reject-draft' ? 'pack-interrupted' : undefined)) {
            k++;
            await this.protect({ type: 'authoring.reconciled', tenantId: d.tenantId, actor: 'system', target: d.draftId, after: { action, draftId: d.draftId, reason: action === 'reject-draft' ? 'pack-interrupted' : d.memberInSpace ? 'retention' : 'member-left' } });
          }
        }
        return k;
      });
      await step('trials', async () => {
        let k = 0;
        for (const t of await systemTrials.call(this.drafts)) {
          if (t.admissible) continue;
          if (await systemCleanup.call(this.drafts, 'delete-trial', t.tenantId, t.trialId)) {
            k++;
            const spaceId = this.ports.instanceSpace?.(t.tenantId, t.instanceId);
            if (spaceId !== undefined) {
              try {
                await this.ports.recompose(t.tenantId, t.memberId, spaceId, t.instanceId);
              } catch (error) {
                this.log({ level: 'alert', event: 'authoring.recompose-failed', tenantId: t.tenantId, instanceId: t.instanceId, error: String(error).slice(0, 200) });
              }
            }
            await this.protect({ type: 'authoring.trial-removed', tenantId: t.tenantId, actor: 'system', target: t.instanceId, after: { instanceId: t.instanceId, origin: t.origin, ...(t.origin === 'review' ? { source: t.platform === true ? 'platform' : 'tenant' } : {}), reason: 'not-admissible' } });
          }
        }
        return k;
      });
      // AC12: chunks nothing may read any more (finished submissions, drafts not ready / submitted) are deleted.
      await step('orphan-chunks', async () => {
        if (!(await systemCleanup.call(this.drafts, 'orphan-chunks', '00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000'))) return 0;
        this.log({ level: 'alert', event: 'authoring.orphan-chunks-deleted' });
        return 1;
      });
    }
    // Design 2.4: the member left the space (or the tenant was offboarded) without the hook having run: the backstop.
    const orphaned = this.ports.orphanedInstances;
    if (orphaned !== undefined) {
      await step('orphaned-instances', async () => {
        let k = 0;
        for (const i of await orphaned.call(this.ports)) {
          if (await this.close(i.tenantId, i.instanceId, i.reason, true)) {
            k++;
            await this.protect({ type: 'authoring.reconciled', tenantId: i.tenantId, actor: 'system', target: i.instanceId, after: { action: 'drop-instance', instanceId: i.instanceId, reason: i.reason } });
          }
        }
        return k;
      });
    }
    await step('local-tools-off', () => this.sweepLocalToolsOff());
    if (n > 0) this.log({ level: 'alert', event: 'authoring.reconciled', corrections: n });
    await step('retry-audits', async () => (await this.retryAudits(), 0));
    return n;
  }
}
