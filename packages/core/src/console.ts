// Admin console domain (spec 007): versioned space configuration, model catalogue, audit query.
// Structure is validated against the OpenAPI schemas at the edge (ADR-0015); here only semantic checks.
import { auditCategoryRule, type AuditCategoryRule } from './audit/categories.ts';
import { INTL_AUDIT_ALGS, verifyAuditChain, type AuditRow, type AuditSink, type ChainCheck, directTransactor, type Transactor } from './audit.ts';
import { authorize, can, type Principal } from './authz.ts';
import { DomainError } from './errors.ts';
import { classifyModelDomain } from './model-domain.ts';
import { effectiveMaxOutputTokens, outputTokensOk } from './model-output-limits.ts';
import { assertNotMemberReserved, assertNotProviderManaged } from './model-provider-rules.ts';
import { teamConfigProblems } from './organization.ts';
import type { Purpose } from './sessions.ts';

export interface SpaceConfig {
  /** Deprecated (spec 036 AC9): accepted, ignored and no longer stored; the available set is the published presets. */
  presets?: string[];
  modelRoute: { orchestrator?: string; executor?: string };
  toolAllowlist: Record<string, string[]>;
  defaultScope: 'own' | 'space';
  defaultPurpose: Purpose;
  /** Break-glass duration cap in minutes (spec 017 AC11); 0 = not allowed in this space. */
  breakGlassMaxMinutes: number;
  /** Whether members of other spaces may request a temporary grant (spec 017 AC7); default no. */
  grantRequestsAllowed: boolean;
  /**
   * Spec 040 AC2 "本地工具" (default on): off disables DSH's nine built-in command and file tool rows in members' personal
   * instances. Installed plugins with code still run inside the instance sandbox.
   */
  localTools: boolean;
  /** Spec 041 AC14 (REQ-TEN-004, default on): off makes members' own plugin installs ineffective in this space. */
  allowMemberPluginInstalls: boolean;
  /**
   * Spec 043 AC4: tools an authoring session may use besides Guling's non-data tools, bound to (entry, tool); ≤ 64 items.
   * The data plane re-judges every item against the tool's current declaration on every list and call.
   */
  authoringToolAllowlist: { entryId: string; tool: string }[];
}

export const DEFAULT_SPACE_CONFIG: SpaceConfig = { modelRoute: {}, toolAllowlist: {}, defaultScope: 'own', defaultPurpose: 'clinical', breakGlassMaxMinutes: 0, grantRequestsAllowed: false, localTools: true, allowMemberPluginInstalls: true, authoringToolAllowlist: [] };

const ALLOW_PART = /^[A-Za-z0-9][A-Za-z0-9._@/-]{0,127}$/;
const bad = () => new DomainError('invalid', '创作会话工具允许清单无效', { publicCode: 'authoring-tool-invalid' });
/** Spec 043: the authoring allow list of a config (structure only; anything malformed is refused on save). */
function authoringAllowlistOf(v: unknown): SpaceConfig['authoringToolAllowlist'] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 64) throw bad();
  const out: SpaceConfig['authoringToolAllowlist'] = [];
  for (const x of v) {
    const e = x as { entryId?: unknown; tool?: unknown };
    if (typeof x !== 'object' || x === null || Object.keys(x).some((k) => k !== 'entryId' && k !== 'tool') || typeof e.entryId !== 'string' || typeof e.tool !== 'string' || !ALLOW_PART.test(e.entryId) || !ALLOW_PART.test(e.tool)) throw bad();
    if (!out.some((o) => o.entryId === e.entryId && o.tool === e.tool)) out.push({ entryId: e.entryId, tool: e.tool });
  }
  return out;
}

/** Spec 041: members' own installs are allowed unless explicitly switched off. */
export const memberInstallsOf = (raw: Record<string, unknown>): boolean => raw.allowMemberPluginInstalls !== false;

/** "本地工具" of a stored config: anything but an explicit false is on (spec 040 AC2 default). */
export const localToolsOf = (raw: Record<string, unknown>): boolean => raw.localTools !== false;

/** Upper bound of `breakGlassMaxMinutes` (spec 017 AC11). */
export const BREAK_GLASS_MAX_MINUTES = 240;

/** Normalised break-glass cap of a stored config: anything but an integer 0–240 counts as 0 (spec 017 AC6). */
export function breakGlassCapOf(raw: Record<string, unknown>): number {
  const v = raw.breakGlassMaxMinutes;
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= BREAK_GLASS_MAX_MINUTES ? v : 0;
}

/** Counts active members holding the tenant auditor role (spec 017: break-glass needs a reviewer). */
export interface AuditorDirectory {
  countActiveAuditors(tenantId: string, excludingMemberId?: string): Promise<number>;
}

/** Reserved key inside `spaces.config`: written only by setSpaceKernel. */
const RESERVED = ['kernelVersion'] as const;

export interface SpaceConfigVersion {
  revision: number;
  kernelVersion: string | null;
  config: SpaceConfig;
  /** Spec 024 AC14: read-only executor status of the space (getSpaceConfig only). */
  executorStatus?: ExecutorStatusView;
}

/** Spec 024 AC14 (internal.yaml `executorStatus`). */
export interface ExecutorStatusView {
  state: 'unsupported' | 'shared-not-in-domain' | 'shared-ready' | 'not-configured' | 'per-session-ready';
  ceiling?: 'L1' | 'L2' | 'L3';
  parentRouteInDomain?: boolean;
  model?: string;
}

/** Spec 024: the console's executor hooks (status for getSpaceConfig; route changes end running executors, AC6). */
export interface ConsoleExecutorHooks {
  status(tenantId: string, spaceId: string, config: SpaceConfig, kernelVersion: string | null): Promise<ExecutorStatusView | undefined>;
  modelChanged(tenantId: string, name: string): Promise<void>;
  spaceRouteChanged(tenantId: string, spaceId: string): Promise<void>;
}

export interface SpaceConfigStore {
  /** Locks the space row (inside the caller's transaction); undefined when missing or hidden by RLS. */
  lockForUpdate(tenantId: string, spaceId: string): Promise<{ raw: Record<string, unknown>; revision: number; /** Spec 057: the space kind (absent in older stores = unknown). */ kind?: string } | undefined>;
  read(tenantId: string, spaceId: string): Promise<{ raw: Record<string, unknown>; revision: number } | undefined>;
  /** Writes the config keeping reserved keys, sets revision + 1. */
  write(tenantId: string, spaceId: string, config: SpaceConfig, newRevision: number): Promise<void>;
}

export interface ModelEntry {
  name: string;
  /** A backend name of the deployment's MODEL_BACKENDS_FILE (spec 022 AC1; the four former kinds stay valid names). */
  backend: string;
  backendModel: string;
  egress: boolean;
  keyRef: string | null;
  /**
   * 2026-11-29 (migration 0062): the reply cap set in 设置 › 模型 (null: the name-family default). On upsert, absent keeps
   * the stored value.
   */
  maxOutputTokens?: number | null;
  updatedAt: Date;
}
/** A catalogue entry as the console shows it: the reply cap in force and whether it was set (2026-11-29). */
export type ModelEntryView = Omit<ModelEntry, 'maxOutputTokens'> & { maxOutputTokens: number; maxOutputTokensSet: boolean };
export const modelEntryView = (m: ModelEntry): ModelEntryView => ({ ...m, maxOutputTokens: effectiveMaxOutputTokens(m.maxOutputTokens, m.backendModel), maxOutputTokensSet: outputTokensOk(m.maxOutputTokens) });

export interface ModelCatalogStore {
  list(tenantId: string): Promise<ModelEntry[]>;
  upsert(tenantId: string, entry: Omit<ModelEntry, 'updatedAt'>, by: string): Promise<ModelEntry>;
  /** `select … for share` on the named rows; returns the rows that exist. */
  lockShared(tenantId: string, names: string[]): Promise<{ name: string; egress: boolean; backend: ModelEntry['backend'] }[]>;
  /** `select … for update`; the locked row, undefined when the model does not exist. */
  lockForDelete(tenantId: string, name: string): Promise<ModelEntry | undefined>;
  /** Spaces whose modelRoute references the model. */
  referencedBy(tenantId: string, name: string): Promise<{ id: string; name: string }[]>;
  remove(tenantId: string, name: string): Promise<void>;
  /** Tenant egress switch (spec 013, REQ-EGR-004). */
  getEgress(tenantId: string): Promise<boolean>;
  /** Sets the switch; returns the previous value. */
  setEgress(tenantId: string, allowed: boolean): Promise<boolean>;
}

export interface AuditFilter {
  type?: string;
  /** Spec 045 design 2.6: a fixed category (prefixes, exact types, exclusions); intersected with the other filters. */
  category?: AuditCategoryRule;
  actor?: string;
  sessionId?: string;
  from?: Date;
  to?: Date;
  before?: number;
  limit?: number;
}

export interface AuditEntryDto {
  seq: number;
  at: string;
  type: string;
  actor: string;
  target: string;
  payload: string;
  /** Spec 044 AC14: rows from a personal / authoring instance carry the fixed provenance note. */
  note?: string;
}

/** Spec 044 AC14: fixed note of audit rows whose payload `origin` is a personal or authoring instance. */
export const INSTANCE_ORIGIN_NOTE = '来自个人实例的调用无法区分是成员、模型还是插件代码发起';
export function withOriginNote(e: AuditEntryDto): AuditEntryDto {
  let origin: unknown;
  try {
    origin = (JSON.parse(e.payload) as { after?: { origin?: unknown } }).after?.origin;
  } catch {
    return e;
  }
  return origin === 'personal-instance' || origin === 'authoring-instance' ? { ...e, note: INSTANCE_ORIGIN_NOTE } : e;
}

export interface AuditQueryStore {
  search(tenantId: string, filter: Required<Pick<AuditFilter, 'limit'>> & AuditFilter): Promise<AuditEntryDto[]>;
  rows(tenantId: string): Promise<AuditRow[]>;
}

/**
 * Tool names a space can never allow, whatever the kernel calls them (defence in depth; the 3.1 PEP
 * enforces platform-allowed ∩ space allowlist). Matched case-insensitively on the bare name and on the
 * part after the last `__` / `:` / `.` (MCP-style prefixes).
 */
export const PLATFORM_FORBIDDEN_TOOLS: readonly string[] = [
  'bash', 'pwsh', 'shell', 'sh', 'exec', 'run_code', 'code_interpreter', 'jobs',
  'read', 'write', 'edit', 'glob', 'grep', 'ls', 'fs', 'working_directory',
  'web_fetch', 'web_search', 'fetch', 'browser',
  'subagent', 'task', 'workflow', 'skill', 'schedule', 'cron', 'session_reference',
];

export function forbiddenTool(name: string): boolean {
  const lower = name.toLowerCase().replaceAll('-', '_');
  const segments = lower.split(/__|:|\./);
  // An empty segment ("bash.", "mcp__x__bash__") is malformed: refuse rather than guess.
  if (segments.some((s) => s === '')) return true;
  const names = [lower, segments.at(-1)!];
  const candidates = [...names];
  // Tool-bus names are `<connector>_<tool>`: also check what follows the first `_`. Not exact for connector names
  // with `-` (normalised to `_` above), so the PDP and the catalog also check the connector's own tool name.
  for (const c of names) {
    const bus = /^[a-z][a-z0-9]{0,30}_(.+)$/.exec(c);
    if (bus !== null) candidates.push(bus[1]!);
  }
  return candidates.some((c) => PLATFORM_FORBIDDEN_TOOLS.includes(c));
}

/** Bounded wait for a full-chain scan: a hung read must not block every later verification. */
const VERIFY_TIMEOUT_MS = 120_000;

/** Positive structure of a key reference, bound to the tenant (spec 007 security review M1/M2). */
export const keyRefPrefix = (tenantId: string) => `openbao:kv/guling/${tenantId}/models/`;
const KEY_REF_TAIL = /^[a-z0-9-]{1,64}$/;

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Rebuilds a config from known keys only, nested objects included (reserved and unknown keys are dropped). */
function normaliseConfig(raw: Record<string, unknown>): SpaceConfig {
  const c = { ...DEFAULT_SPACE_CONFIG, ...raw } as SpaceConfig & Record<string, unknown>;
  for (const key of RESERVED) delete c[key];
  // Spec 036 AC9: the deprecated `presets` list is dropped (never stored again, never read).
  delete c.presets;
  const route = (c.modelRoute ?? {}) as Record<string, unknown>;
  const modelRoute: SpaceConfig['modelRoute'] = {
    ...(typeof route.orchestrator === 'string' ? { orchestrator: route.orchestrator } : {}),
    ...(typeof route.executor === 'string' ? { executor: route.executor } : {}),
  };
  const toolAllowlist: Record<string, string[]> = {};
  for (const [role, tools] of Object.entries((c.toolAllowlist ?? {}) as Record<string, unknown>)) {
    if (!isStringArray(tools)) throw new DomainError('invalid', '工具白名单的值必须是工具名列表');
    toolAllowlist[role] = [...tools];
  }
  return {
    modelRoute,
    toolAllowlist,
    defaultScope: c.defaultScope,
    defaultPurpose: c.defaultPurpose,
    breakGlassMaxMinutes: breakGlassCapOf(c),
    grantRequestsAllowed: c.grantRequestsAllowed === true,
    localTools: localToolsOf(c),
    allowMemberPluginInstalls: memberInstallsOf(c),
    authoringToolAllowlist: authoringAllowlistOf(c.authoringToolAllowlist),
  };
}

/** The stored configuration with defaults filled in (tool bus PEP, spec 010). */
export function spaceConfigOf(raw: Record<string, unknown>): SpaceConfig {
  return normaliseConfig(raw);
}

/**
 * "Possibly egress" (spec 022 AC1): flagged egress by the catalog, OR declared egress by the deployment's backends file,
 * OR a backend name the file does not have — by name, no longer by kind. Without a backends file (older call sites,
 * spec 013): anything not one of the in-domain kinds sim / ollama.
 */
// Spec 024 AC6: with a backends file, the same judgement as the executor PEP (classifyModelDomain).
export const possiblyEgress = (m: { egress: boolean; backend: string }, backends?: ReadonlyMap<string, { egress: boolean }>): boolean =>
  backends === undefined ? m.egress || (m.backend !== 'sim' && m.backend !== 'ollama') : classifyModelDomain('', m, backends) === 'maybe-egress';

const changedKeys = (before: SpaceConfig, after: SpaceConfig): string[] =>
  (Object.keys(DEFAULT_SPACE_CONFIG) as (keyof SpaceConfig)[]).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));

export class ConsoleService {
  private readonly configs: SpaceConfigStore;
  private readonly models: ModelCatalogStore;
  private readonly auditQuery: AuditQueryStore;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly auditors: AuditorDirectory | undefined;

  private readonly auditAlgs: ReadonlySet<string>;
  /** Spec 022 AC1: the deployment's backends by name (MODEL_BACKENDS_FILE: names and egress only). */
  private readonly backends: ReadonlyMap<string, { egress: boolean }> | undefined;
  private executorHooks: ConsoleExecutorHooks | undefined;
  /** Spec 024: attached after construction (the executor service is built later). */
  attachExecutors(hooks: ConsoleExecutorHooks): void {
    this.executorHooks = hooks;
  }
  /** Route-change hooks run after the commit; a failure is logged by the caller's hook, never undoes the change. */
  private async afterRouteChange(fn: (h: ConsoleExecutorHooks) => Promise<void>): Promise<void> {
    if (this.executorHooks !== undefined) await fn(this.executorHooks).catch(() => undefined);
  }
  /** `auditAlgs`: audit-row algorithms the deployment's suite accepts (spec 021 AC5; default intl). */
  constructor(deps: { configs: SpaceConfigStore; models: ModelCatalogStore; auditQuery: AuditQueryStore; audit: AuditSink; tx?: Transactor; auditors?: AuditorDirectory; auditAlgs?: ReadonlySet<string>; backends?: ReadonlyMap<string, { egress: boolean }> }) {
    this.auditAlgs = deps.auditAlgs ?? INTL_AUDIT_ALGS;
    this.backends = deps.backends;
    this.auditors = deps.auditors;
    this.configs = deps.configs;
    this.models = deps.models;
    this.auditQuery = deps.auditQuery;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
  }

  async getSpaceConfig(p: Principal, spaceId: string): Promise<SpaceConfigVersion> {
    authorize(p, 'space.config.read', { spaceId });
    const row = await this.configs.read(p.tenantId, spaceId);
    if (row === undefined) throw new DomainError('not-found', '空间不存在');
    const config = normaliseConfig(row.raw);
    const kernelVersion = typeof row.raw.kernelVersion === 'string' ? row.raw.kernelVersion : null;
    // Spec 024 AC14: display only; a failure leaves the field out (the page shows nothing rather than a guess).
    const executorStatus = await this.executorHooks?.status(p.tenantId, spaceId, config, kernelVersion).catch(() => undefined);
    return { revision: row.revision, kernelVersion, config, ...(executorStatus === undefined ? {} : { executorStatus }) };
  }

  /** Spec 007 AC4: optimistic concurrency on the revision; model routes must exist; kernelVersion is preserved. */
  async putSpaceConfig(p: Principal, spaceId: string, input: { revision: number; config: SpaceConfig }): Promise<SpaceConfigVersion> {
    authorize(p, 'space.update', { spaceId });
    let routeChanged = false;
    const out = await this.tx.inTenant(p.tenantId, async () => {
      const row = await this.configs.lockForUpdate(p.tenantId, spaceId);
      if (row === undefined) throw new DomainError('not-found', '空间不存在');
      if (row.revision !== input.revision) throw new DomainError('conflict', '配置已被他人修改，请刷新后重试');
      // Rebuild from known keys only: nothing else (reserved keys included) reaches the stored config.
      const config: SpaceConfig = normaliseConfig(input.config as unknown as Record<string, unknown>);
      // Spec 057 decision 4: a team space's data boundary is fixed (scope "own", no break-glass, no grant requests); the
      // database check spaces_team_config is the backstop.
      const teamProblems = row.kind === 'team' ? teamConfigProblems(config) : [];
      if (teamProblems.length > 0) throw new DomainError('invalid', '团队空间的数据范围固定为"本人负责"，不能开放连接器工具、开启紧急访问或临时授权申请', { publicCode: 'team-space-config', details: teamProblems });
      // Stored canonically (roles with empty lists dropped): the database check compares with an empty object.
      if (row.kind === 'team') config.toolAllowlist = {};
      // Spec 017 AC11: nobody could review break-glass access without an auditor (no directory = none known).
      if (config.breakGlassMaxMinutes > 0 && (this.auditors === undefined || (await this.auditors.countActiveAuditors(p.tenantId)) < 1)) {
        throw new DomainError('conflict', '租户内没有状态正常的审计员，不能开启紧急访问', { publicCode: 'no-auditor' });
      }
      const banned = Object.values(config.toolAllowlist).flat().filter(forbiddenTool);
      if (banned.length > 0) throw new DomainError('invalid', `平台禁止在空间中开放这些工具：${[...new Set(banned)].join('、')}`);
      const refs = [...new Set([config.modelRoute.orchestrator, config.modelRoute.executor].filter((n): n is string => n !== undefined))];
      const found = await this.models.lockShared(p.tenantId, refs);
      const missing = refs.filter((n) => !found.some((m) => m.name === n));
      if (missing.length > 0) throw new DomainError('invalid', `模型目录中没有：${missing.join('、')}`);
      const before = normaliseConfig(row.raw);
      // Newly routing a role to a possibly-egress model may send space data out of the domain: tenant admins only
      // (spec 007 M3; spec 013: "possibly" — the server does not know the gateway's backend declarations).
      const egress = new Set(found.filter((m) => possiblyEgress(m, this.backends)).map((m) => m.name));
      for (const role of ['orchestrator', 'executor'] as const) {
        const target = config.modelRoute[role];
        if (target !== undefined && target !== before.modelRoute[role] && egress.has(target)) authorize(p, 'model.manage');
      }
      const revision = row.revision + 1;
      await this.configs.write(p.tenantId, spaceId, config, revision);
      await this.audit.record({ type: 'space.config', tenantId: p.tenantId, actor: p.memberId, target: spaceId, before: { revision: row.revision }, after: { revision, changedKeys: changedKeys(before, config) } });
      routeChanged = JSON.stringify(before.modelRoute) !== JSON.stringify(config.modelRoute);
      return { revision, kernelVersion: typeof row.raw.kernelVersion === 'string' ? row.raw.kernelVersion : null, config };
    });
    // Spec 024 AC6: after the commit, running executors of the space stop (`route-changed`).
    if (routeChanged) await this.afterRouteChange((h) => h.spaceRouteChanged(p.tenantId, spaceId));
    return out;
  }

  /** Spec 013 AC5: whether the tenant lets requests leave the domain (default no: all-in-domain). */
  async getEgress(p: Principal): Promise<boolean> {
    authorize(p, 'model.list');
    return this.models.getEgress(p.tenantId);
  }

  async setEgress(p: Principal, allowed: boolean): Promise<boolean> {
    authorize(p, 'model.manage');
    return this.tx.inTenant(p.tenantId, async () => {
      const before = await this.models.setEgress(p.tenantId, allowed);
      await this.audit.record({ type: 'tenant.egress-changed', tenantId: p.tenantId, actor: p.memberId, target: p.tenantId, before: { allowed: before }, after: { allowed } });
      return allowed;
    });
  }

  async listModels(p: Principal): Promise<ModelEntryView[]> {
    authorize(p, 'model.list');
    const all = (await this.models.list(p.tenantId)).map(modelEntryView);
    // Space owners pick routes; where the key lives is the tenant admin's business (L5).
    return can(p, 'model.manage') ? all : all.map((m) => ({ ...m, keyRef: null }));
  }

  /** Spec 022 AC1: the deployment's backends — names and whether each is outside the domain, never URLs. */
  listModelBackends(p: Principal): { name: string; egress: boolean }[] {
    authorize(p, 'model.list');
    return [...(this.backends ?? new Map<string, { egress: boolean }>())].map(([name, b]) => ({ name, egress: b.egress }));
  }

  /** The console form does not carry the reply cap: the stored value is kept (set in 设置 › 模型). */
  async putModel(p: Principal, input: Omit<ModelEntry, 'updatedAt'>, confirmEgress = false): Promise<ModelEntryView> {
    const { maxOutputTokens: _kept, ...entry } = input;
    authorize(p, 'model.manage');
    // The platform default model name is the gateway's own (spec 013): a catalog entry would be shadowed by it.
    if (entry.name === 'guling-default') throw new DomainError('invalid', '模型名 guling-default 为平台保留');
    // Spec 054: `tp-` backends are tenant providers, kept by ModelProviderService only.
    assertNotProviderManaged(entry, 'change');
    assertNotMemberReserved(entry);
    if (this.backends !== undefined) {
      // Spec 022 AC1: only a backend the deployment configured.
      if (!this.backends.has(entry.backend)) throw new DomainError('invalid', `部署未配置后端 ${entry.backend.slice(0, 32)}`, { publicCode: 'unknown-backend' });
    } else {
      // Semantic check first (clear 400); the database constraints stay as the second line (spec 013, no backends file).
      if ((entry.backend === 'sim' || entry.backend === 'ollama') && entry.egress) throw new DomainError('invalid', `${entry.backend} 后端在域内运行，不能标为出域`);
      if (entry.backend === 'deepseek' && !entry.egress) throw new DomainError('invalid', 'deepseek 后端是云端模型，必须标为出域');
    }
    if (entry.keyRef !== null) {
      const prefix = keyRefPrefix(p.tenantId);
      if (!entry.keyRef.startsWith(prefix) || !KEY_REF_TAIL.test(entry.keyRef.slice(prefix.length))) {
        throw new DomainError('invalid', `密钥引用必须是本租户的 OpenBao 路径：${prefix}<名称>（名称为小写字母、数字或连字符）`);
      }
    }
    return this.tx.inTenant(p.tenantId, async () => {
      // Spec 013 AC6: a routed model becoming possibly-egress takes the spaces using it along — confirm first.
      const before = await this.models.lockForDelete(p.tenantId, entry.name);
      assertNotProviderManaged(before, 'change');
      let affected: { id: string; name: string }[] = [];
      if (possiblyEgress(entry, this.backends) && (before === undefined || !possiblyEgress(before, this.backends))) affected = await this.models.referencedBy(p.tenantId, entry.name);
      if (affected.length > 0 && !confirmEgress) {
        throw new DomainError('conflict', '该模型改为可能出域后，以下空间的数据可能发往域外；确认后才会保存', { publicCode: 'egress-confirmation-required', details: affected.map((s) => `${s.name}（${s.id}）`) });
      }
      const saved = await this.models.upsert(p.tenantId, entry, p.memberId);
      await this.audit.record({ type: 'model.upserted', tenantId: p.tenantId, actor: p.memberId, target: entry.name, after: { backend: entry.backend, egress: entry.egress, keyRef: entry.keyRef, ...(affected.length > 0 ? { affectedSpaces: affected.map((s) => s.id) } : {}) } });
      return saved;
    }).then(async (saved) => {
      // Spec 024 AC6: a catalog entry changed — executors on it stop after the commit.
      await this.afterRouteChange((h) => h.modelChanged(p.tenantId, entry.name));
      return modelEntryView(saved);
    });
  }

  /** Lock order with putSpaceConfig (exclusive here, shared there) leaves no dangling route. */
  async removeModel(p: Principal, name: string): Promise<void> {
    authorize(p, 'model.manage');
    await this.tx.inTenant(p.tenantId, async () => {
      const existing = await this.models.lockForDelete(p.tenantId, name);
      if (existing === undefined) throw new DomainError('not-found', '模型不存在');
      assertNotProviderManaged(existing, 'delete');
      const spaces = await this.models.referencedBy(p.tenantId, name);
      if (spaces.length > 0) throw new DomainError('conflict', '该模型正被空间的模型路由引用，请先修改这些空间的配置');
      await this.models.remove(p.tenantId, name);
      await this.audit.record({ type: 'model.removed', tenantId: p.tenantId, actor: p.memberId, target: name, before: { backend: existing.backend, egress: existing.egress, keyRef: existing.keyRef } });
    });
    await this.afterRouteChange((h) => h.modelChanged(p.tenantId, name));
  }

  async searchAudit(p: Principal, input: Omit<AuditFilter, 'category'> & { category?: string }): Promise<AuditEntryDto[]> {
    authorize(p, 'audit.read');
    const { category, ...rest } = input;
    const filter: AuditFilter = category === undefined ? rest : { ...rest, category: auditCategoryRule(category) };
    return (await this.auditQuery.search(p.tenantId, { ...filter, limit: Math.min(Math.max(filter.limit ?? 50, 1), 100) })).map(withOriginNote);
  }

  private readonly verifying = new Map<string, Promise<ChainCheck>>();

  /** A full-chain scan is expensive: concurrent requests for one tenant share a single run (L3). */
  async verifyAudit(p: Principal): Promise<ChainCheck> {
    authorize(p, 'audit.read');
    const running = this.verifying.get(p.tenantId);
    if (running !== undefined) return running;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DomainError('unavailable', '审计链校验超时，请稍后再试')), VERIFY_TIMEOUT_MS);
    });
    const scan = (async () => verifyAuditChain(p.tenantId, await this.auditQuery.rows(p.tenantId), this.auditAlgs))();
    const run = Promise.race([scan, timeout]).finally(() => {
      clearTimeout(timer);
      this.verifying.delete(p.tenantId);
    });
    this.verifying.set(p.tenantId, run);
    return run;
  }
}
