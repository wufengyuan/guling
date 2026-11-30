// Tool bus PEP (spec 010, ADR-0018): every tool call is decided, audited and — for connector reads — redacted
// here. Transport (MCP) and the HTTP clients to connectors and the server stay in apps/data-plane.
import { ACCESS_POLICY } from './access-policy.ts';
import { auditOrAlert, directTransactor, type AuditSink, type Transactor } from './audit.ts';
import { breakGlassCapOf, spaceConfigOf, type SpaceConfigStore } from './console.ts';
import { HANDLE_PATTERN, INTL, type HashFn } from '@guling/crypto';
import { type CredentialContext, type CredentialService } from './credentials.ts';
import { handlesIn, type Disclosure, type DisclosureWrite, type HandleCollector, type HandleService } from './entity-handles.ts';
import { inspectValue, type GuardOptions, type InjectionHit } from './injection-guard.ts';
import { supervisedInspect, type ReviewContext, type ReviewPort } from './review-guard.ts';
import { DomainError } from './errors.ts';
import type { PluginDraftBinding } from './plugins/types.ts';
import { domainOnlyRequired, involvesPatientData, NoThirdPartyContent, PERSONAL_MAX_LEVEL, staleFlagBlocks, type DataLevel, type ExecutableContentSource } from './personal-instances.ts';
import { TRIAL_BUILTIN_REFUSED_TEXT, TRIAL_WRITE_SKIPPED_TEXT, trialActionOf } from './presets/trial-builtin-behaviour.ts';
import { AUTHORING_GULING_TOOLS } from './personal-instances.ts';
import type { Purpose, SessionStore } from './sessions.ts';
import type { TenancyService } from './tenancy.ts';
import { DATA_LEVELS, DECISION_KINDS, identifyingArgsOf, REASON, redact, rulePdp, type Decision, type DecisionKind, type LeafHook, type Pdp, type PolicyInput, type ToolDescriptor } from './tool-policy.ts';
import { containsL3Marker, type IdentifierFormat } from './egress-guard.ts';
import { argsCarryLedgerValue, EXECUTOR_LIMITS, markL3, neutraliseMarkers, neutraliseValue, type ExecutorLedger, type LedgerBatch } from './executor-ledger.ts';
import { classifyModelDomain, type BackendDomains } from './model-domain.ts';
import { DataInvokerError, type DataMountContext, type DataMountSource, type DataInvoker, type DenialThrottle, type RateLimiter } from './data-plugins/bus-ports.ts';
import { effectiveRoles, toolSignature, type DataToolDescriptor } from './data-plugins/confirmation.ts';
import { DATA_TOOL_INTERNAL } from './data-plugins/mounts.ts';
import { DATA_REFUSAL_TEXT, DATA_RESULT_MAX_CHARS_DEFAULT, DATA_TOOL_ERROR_TEXT, dataAllowlist, dataPostChecks, dataPreChecks, type DataRefusalCode, type ExecutorLevelInput } from './data-plugins/gateway.ts';
import { MOUNT_ID } from './data-plugins/mounts.ts';
import { processDataResult } from './data-plugins/result.ts';
import { KB_AGENT_CANDIDATES, KB_SEARCH_TOOL, kbLevelsUpTo, kbQueryTerms, kbResultText, rankKbHits, type KbAgentSearchPort } from './knowledge/agent-search.ts';
import { TOOL_NAME as DATA_TOOL_NAME } from './data-plugins/declaration.ts';
import { AGGREGATE_REASON, checkAggregate, CONNECTOR_ERROR_CODE, sourceRoleProblem, statisticalAllowed, statisticalErrorText, STATISTICAL_NONPROD_TEXT } from './statistical.ts';
import { DAILY_PAUSED_TEXT, dailyRefusal, type ConnectorUsageStore } from './statistical-budget.ts';

export type ToolWriteStatus = 'awaiting' | 'approved' | 'executing' | 'executed' | 'failed' | 'unknown' | 'void';

export interface ToolWriteRecord {
  tenantId: string;
  approvalId: string;
  connector: string;
  tool: string;
  args: Record<string, unknown>;
  status: ToolWriteStatus;
  result: string | null;
  /** From the approval (single source). */
  sessionId: string;
  memberId: string;
  spaceId: string;
}

export interface ToolWriteStore {
  insert(tenantId: string, approvalId: string, w: { connector: string; tool: string; args: Record<string, unknown> }): Promise<void>;
  get(tenantId: string, approvalId: string): Promise<ToolWriteRecord | undefined>;
  /** Conditional update; false when the current status is not in `from`. */
  /** `expectedSession` (spec 020 L5): the session the caller believes the write belongs to; a different stored one is refused. */
  transition(tenantId: string, approvalId: string, from: readonly ToolWriteStatus[], to: ToolWriteStatus, result?: string, expectedSession?: string): Promise<boolean>;
}

export interface ToolWriteSweepSource {
  stale(status: 'approved' | 'executing', olderThanSeconds: number, limit: number): Promise<{ tenantId: string; approvalId: string }[]>;
}

/** `unknown`: the connector call broke off, the write may or may not have happened. */
export interface WriteOutcome {
  status: 'executed' | 'failed' | 'unknown';
  text: string;
}

export interface WriteExecutor {
  execute(tenantId: string, approvalId: string): Promise<WriteOutcome>;
}

/** Everything a tool call needs, in one lookup by credential hash (spec 010 AC9); undefined when refused. */
export interface ToolContext {
  ctx: CredentialContext;
  purpose: Purpose;
  /** Effective roles: space member roles ∪ roles of a valid grant (spec 017). */
  spaceRoles: string[];
  config: Record<string, unknown>;
  /** Has a `space_members` row (spec 017); absent = false (no break-glass raise). */
  regularMember?: boolean;
  /** Valid grant for the space, or null. */
  grantId?: string | null;
  /** Break-glass record of this (non-executor) session that has neither ended nor expired, or null. */
  breakGlassId?: string | null;
  breakGlassMinutes?: number | null;
  /** Computed by the database. */
  breakGlassElapsedSeconds?: number | null;
  /** Spec 036: the session's preset kind and tool snapshot (null = no narrowing). */
  presetKind?: 'published' | 'draft' | null;
  presetTools?: string[] | null;
  /** ADR-0043: the credential's instance is a trial-pool instance. Absent = unknown (a trial session is refused). */
  instanceTrial?: boolean;
  /** The session member still holds developer / space_owner through space_members (trial sessions re-check it). */
  presetAuthor?: boolean;
  /** Spec 038: the root session's bound plugin drafts (non-null = plugin trial session). */
  pluginDrafts?: PluginDraftBinding[] | null;
  /** Spec 039: `kernel_instances.instance_class` of the credential's instance (absent = unknown, never personal). */
  instanceClass?: string;
  /** Spec 043 AC4: the session's kind (`authoring` only on an authoring instance; a mismatch is refused and alerted). */
  sessionKind?: string;
  /** Spec 039: `kernel_instances.host_id` (stamp verification on the personal listener). */
  hostId?: string | null;
  /** Spec 039: the instance runs domain-only. */
  domainOnly?: boolean;
  /** Spec 039: the session has a turn marker younger than 30 minutes (`auth_tool_context.turn_active`). */
  turnActive?: boolean;
  /** Spec 040 AC13: the mounted generation had executable content (sticky since the last rebuild; `kernel_instances`). */
  executableSinceRebuild?: boolean;
  /** Spec 044 (NFR-SEC-009): the instance's kernel version and composition hash (hex), audited on personal / authoring calls. */
  kernelVersion?: string;
  compositionHash?: string;
  /** Spec 044: the session's current turn start (ms); the per-turn rate limit key. */
  turnStartedAt?: number;
  /** Spec 027 AC17: the instance runs an evaluation (spec 035). Absent = unknown = treated as an evaluation instance. */
  evaluation?: boolean;
  /** Spec 024 AC4: the executor of an executor credential (null / absent for a root session); from the database gate. */
  executor?: ExecutorContext | null;
  /** Spec 024 AC1: `kernel_instances.executor_routing` of the credential's instance (absent = none). */
  executorRouting?: string;
  /** Spec 024 AC23: the source of the session's current turn (null outside a turn). */
  turnOrigin?: 'human' | 'executor' | null;
  /** Spec 036 / 024 T017: the root session's preset routes (its `executor` names the execution model). */
  presetRoutes?: { orchestrator?: string; executor?: string } | null;
}

/** Spec 024 AC4: what the database gate returns about a running executor (never cached; re-read on every call). */
export interface ExecutorContext {
  id: string;
  /** The delegation's tool subset (null = none given). */
  tools: string[] | null;
  /** Execution model name and its catalog row (null when the row is missing: maybe egress). */
  model: string;
  modelEgress: boolean | null;
  modelBackend: string | null;
  l3Served: boolean;
  ledgerEpoch: string | null;
}

/** Spec 024 AC2: the server's `createExecutor` (service token; idempotent on the pre-generated executor id). */
export interface ExecutorGateway {
  create(executorId: string, context: CredentialContext, input: { task: string; tools?: string[] }): Promise<{ number: number }>;
}

/** Spec 024 AC7: the data plane's writes to `executor_tasks` (three columns only, AC17 group 11). */
export interface ExecutorLedgerStore {
  /** `l3_served_at` / `ledger_epoch` set once, re-checking `running`; the stored epoch, or undefined when no row changed. */
  markServed(tenantId: string, executorId: string, epoch: string): Promise<string | undefined>;
  markUnverifiable(tenantId: string, executorId: string): Promise<void>;
}

/** Spec 024 fixed texts (docs/04-api/mcp/guling-tools.md). */
export const EXECUTOR_TEXT = {
  unverifiable: '执行者状态无法核验，已停止',
  fetchLimit: '执行者本次取数已达上限',
  args: '参数含本次可见的高敏数据',
  injection: '委派内容含疑似指令注入',
  /** Security review M2: `task` carries an L3 marker on the gateway's view (refused before neutralising). */
  taskMarked: '委派内容含高敏标记',
  /** Security review M2: arguments with an L3 marker never go to a connector not declared in the domain. */
  argsMarked: '参数含高敏标记，不能发往域外连接器',
  unavailable: '执行者暂不可用，请稍后再试',
  turnRestricted: '执行者回合中不能再委派或发起需要审批的操作',
  unsupported: '当前会话不提供执行者',
  delegated: (n: number) => `已交给执行者 #${n}，完成后结果会作为新消息发给你；在此之前不要假设结果，可以先结束本轮。`,
  invalid: '委派参数不正确',
} as const;

/** The platform built-in that delegates to an executor (spec 024 AC2). */
export const DELEGATE_EXECUTOR = 'delegate_executor';
/** The built-in that asks the session's own member (spec 010). */
export const ASK_USER_TOOL = 'ask_user';
/** Parent instance classes that may delegate (AC22): personal and shared space instances (evaluation: spec 035). */
const DELEGATING_CLASSES = new Set(['personal', 'space']);

/** Active break-glass access of a session (slow path, spec 017); elapsed seconds computed by the database. */
export interface BreakGlassLookup {
  activeFor(tenantId: string, sessionId: string): Promise<{ id: string; minutes: number; elapsedSeconds: number } | undefined>;
}

export interface ToolContextSource {
  lookup(credentialHash: string): Promise<ToolContext | undefined>;
}

export interface ToolCatalog {
  list(): ToolDescriptor[];
  get(name: string): ToolDescriptor | undefined;
}

export interface ConnectorClaims {
  tenantId: string;
  spaceId: string;
  memberId: string;
  sessionId: string;
  purpose: Purpose;
  scope: 'own' | 'space';
  tool: string;
  /** Spec 027 AC6: the decision's allowed level (after the personal cap); connectors choose their data source role by it. */
  level: DataLevel;
  approvalId?: string;
}

export interface ConnectorResult {
  structured?: unknown;
  text: string;
  /** The tool itself reported an error (no side effect assumed). */
  isError?: boolean;
  /** Spec 027 AC10: `_meta.guling.errorCode` (already checked against CONNECTOR_ERROR_CODE by the invoker). */
  errorCode?: string;
  /** Spec 027 AC6: `_meta.guling.sourceRole` — the data source role the connector used (checked by the PEP). */
  sourceRole?: string;
}

/** Spec 027 AC16: one call of a statistical connector, for the data plane's metrics and events (never values or SQL). */
export interface StatisticalObservation {
  tenantId: string;
  memberId: string;
  connector: string;
  tool: string;
  /** `ok`, the connector's error code, or the PEP's own: `budget-daily`, `paused-daily`, `aggregate-violation`, `source-role-invalid`, `usage-unavailable`. */
  outcome: string;
  nullCells?: number;
}

export interface ConnectorInvoker {
  /** `descriptor` is the catalog entry (plugin tools are routed by it, spec 038). */
  call(connector: string, tool: string, args: Record<string, unknown>, claims: ConnectorClaims, descriptor?: ToolDescriptor): Promise<ConnectorResult>;
}

/** A refusal with a fixed, user-safe text (spec 038 plugin errors); anything else maps to "工具暂不可用". */
export class ToolCallRefusal extends Error {
  readonly text: string;
  constructor(text: string) {
    super(text);
    this.name = 'ToolCallRefusal';
    this.text = text;
  }
}

/** Spec 038 design 5: plugin tools in scope of a session (published in its space; drafts it binds). */
export interface PluginToolSource {
  entries(scope: { tenantId: string; spaceId: string; pluginDrafts: readonly PluginDraftBinding[] | null }): ToolDescriptor[];
}

/** Errors the server's internal API answers with a client status (400, 403, 429) — mapped to tool errors. */
export class GatewayRefusal extends Error {
  readonly status: number;
  /** The server's public error code, when it gave one (spec 024: `executor-*`). */
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'GatewayRefusal';
    this.status = status;
    this.code = code;
  }
}

export interface ApprovalGateway {
  ask(approvalId: string, context: CredentialContext, input: { question: string; options?: string[] }): Promise<void>;
  requestWrite(approvalId: string, context: CredentialContext, input: { connector: string; tool: string; title: string; args: Record<string, unknown> }): Promise<void>;
  withdraw(tenantId: string, approvalId: string): Promise<void>;
}

export interface PepDecisionPayload {
  tool: string;
  decision: DecisionKind;
  reason: string;
  redacted?: number;
  approvalId?: string;
  /** Only when the read's scope was raised by break-glass access (spec 017 AC5). */
  breakGlass?: true;
  /** Spec 036: the PDP's own decision when the tool bus overrode it (reason `preset` or a skipped trial write). */
  pdpDecision?: DecisionKind;
  /** Spec 044: a data mount's decision — the declared server name (`tool` is then the tool inside it). */
  server?: string;
}

/** Audit-only fields of `tool.called` / `tool.write-*` (spec 017 AC5): never on the timeline event. */
interface AuditBasis {
  scope?: 'own' | 'space';
  policy: number;
  grantId?: string;
  breakGlassId?: string;
  /** Spec 036 AC13: tool audit of a draft trial session. */
  trial?: true;
  /** Spec 044 (NFR-SEC-009): personal / authoring instance calls. */
  origin?: 'personal-instance';
  kernelVersion?: string;
  compositionHash?: string;
  domainOnly?: boolean;
  suppressed?: number;
  /** Spec 027 AC10: connector reads — the token's level, the catalog revision, the connector's error code and source role. */
  level?: DataLevel;
  revision?: string;
  connectorError?: string;
  sourceRole?: string;
  aggregate?: { cells: number; nullCells: number } | { violation: true };
  /** Spec 024 AC15: executor calls. */
  parentSessionId?: string;
  executorId?: string;
  allowedLevel?: DataLevel;
  l3?: true;
  l3Args?: true;
  /** Spec 024 AC23: refusal code of the executor rules (`executor-turn-restricted`, …). */
  code?: string;
}

export interface DecisionEvents {
  emit(tenantId: string, sessionId: string, payload: PepDecisionPayload): Promise<void>;
}

/**
 * Prompt-injection check of tool results before they reach the model (spec 014): structured values are checked
 * before serialisation, plain text as a string; matched fragments are replaced, hits counted per rule.
 */
export interface InputGuard {
  /**
   * `tooLarge`: too many strings and keys to check — the result is refused. Spec 022 AC6: the supervised guard is
   * asynchronous and needs the instance (`ctx`); a rejection means the check failed (the caller refuses).
   */
  inspect(value: unknown, ctx?: ReviewContext): { value: unknown; hits: InjectionHit[]; tooLarge?: boolean } | Promise<{ value: unknown; hits: InjectionHit[]; tooLarge?: boolean }>;
}

/** The rule-based guard (spec 014). */
export const createRuleInputGuard = (opts: GuardOptions = {}): InputGuard => ({ inspect: (value) => inspectValue(value, opts) });
export const ruleInputGuard: InputGuard = createRuleInputGuard();
/** Unit tests only: lets everything through. */
export const passThroughGuard: InputGuard = { inspect: (value) => ({ value, hits: [] }) };
/** Spec 022 AC6: the rules, then the local supervisor through the model gateway's review endpoint. */
export const createSupervisedInputGuard = (o: { rules?: GuardOptions; review: ReviewPort; deadlineMs: number }): InputGuard => ({
  inspect: (value, ctx) => {
    if (ctx === undefined) return Promise.reject(new Error('the supervised guard needs the instance'));
    return supervisedInspect(value, ctx, o);
  },
});

export interface ToolCallResult {
  isError: boolean;
  text: string;
  structured?: Record<string, unknown>;
}

const MAX_RESULT = 2000;
/** Spec 012 AC3: at most this many handles per result. */
const MAX_HANDLES = 200;
const HIDDEN_ERROR = '工具返回错误（详情已隐藏）';
/** Spec 014: results above this size (characters, serialised) are refused before the injection check. */
const MAX_INSPECTED = 64 * 1024;
type Shaped = { text: string; redacted: number; injection: InjectionHit[]; disclosure?: DisclosureWrite; batch?: LedgerBatch; l3?: number } | { refused: string };
const declaresIds = (tool: ToolDescriptor) => Object.keys(tool.identifiers ?? {}).length > 0;
const shortId = (id: string) => id.replace(/-/g, '').slice(0, 8);
const fail = (text: string): ToolCallResult => ({ isError: true, text });
const truncate = (text: string) => (text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT - 1)}…` : text);

interface CallState {
  ctx: CredentialContext;
  /** Effective roles (member ∪ grant). */
  spaceRoles: readonly string[];
  toolAllowlist: Record<string, string[]>;
  /** From the database: an unknown value is denied by the PDP. */
  purpose: string;
  /** The space's `defaultScope` as stored (the PDP denies anything but own / space). */
  defaultScope: string;
  /** Normalised `breakGlassMaxMinutes` (0 unless an integer 0–240). */
  breakGlassCap: number;
  regularMember: boolean;
  grantId: string | null;
  breakGlassId: string | null;
  breakGlassMinutes: number | null;
  breakGlassElapsedSeconds: number | null;
  /** Spec 036 AC4: preset tool snapshot; null = no narrowing. Never part of the PDP input. */
  presetTools: readonly string[] | null;
  /** Draft-preset or plugin-draft trial session (ADR-0043 trial session). */
  trial: boolean;
  /** Spec 038: bound plugin drafts (trial session) or null. */
  pluginDrafts: readonly PluginDraftBinding[] | null;
  /** Spec 039: the credential's instance is a personal instance (turn gate, ≤ L2, egress-flag-stale). */
  personal?: { turnActive: boolean; domainOnly: boolean; executableSinceRebuild: boolean; kernelVersion?: string; compositionHash?: string; turnStartedAt?: number };
  /**
   * Spec 043 AC4: an authoring session — only Guling's non-data tools (`ask_user`) and the space's authoring allow list
   * (entry id + tool name), each re-judged on every call against the tool's current declaration (no identifiers, no
   * handle parameters, no writes; the level cap L2 of `personal` applies).
   */
  authoring?: { allowlist: readonly { entryId: string; tool: string }[] };
  /** Spec 027 AC17: the instance class and evaluation flag (fast path only; the slow path knows neither: statistical tools refuse). */
  instanceClass?: string;
  evaluation?: boolean;
  /** Spec 024: the running executor (executor credentials only). */
  executor?: ExecutorContext;
  executorRouting?: string;
  turnOrigin?: 'human' | 'executor' | null;
  /** The execution model the session would delegate to (preset routes, else the space's modelRoute). */
  executorModel?: string;
}

/** The parts of a call state the PDP input and its output validation use (shared with the reveal service, spec 023). */
export interface PolicyBasis {
  spaceRoles: readonly string[];
  toolAllowlist: Record<string, string[]>;
  purpose: string;
  defaultScope: string;
  breakGlassCap: number;
  regularMember: boolean;
  grantId: string | null;
  breakGlassId: string | null;
  breakGlassMinutes: number | null;
  breakGlassElapsedSeconds: number | null;
}

/** The PDP input (spec 017 AC4 / AC5) from a call state; `identifyingArgs` as computed for the call. */
export function policyInputFor(s: PolicyBasis, tool: ToolDescriptor, executor: PolicyInput['executor'], identifyingArgs: boolean): PolicyInput {
  return {
    tool,
    roles: s.spaceRoles,
    toolAllowlist: s.toolAllowlist,
    purpose: s.purpose,
    executor,
    identifyingArgs,
    scope: {
      space: s.defaultScope,
      breakGlass: s.breakGlassId !== null,
      breakGlassElapsedSeconds: s.breakGlassElapsedSeconds ?? Number.POSITIVE_INFINITY,
      breakGlassMinutes: s.breakGlassMinutes ?? 0,
      breakGlassCap: s.breakGlassCap,
      regularMember: s.regularMember,
      viaGrant: s.grantId !== null,
    },
  };
}

/** Validation of the PDP output (spec 017 AC6); a problem code, or undefined when the decision is acceptable. */
export function decisionProblemFor(s: PolicyBasis, tool: ToolDescriptor, d: Decision, executorInput: PolicyInput['executor']): string | undefined {
  const executor = executorInput !== null;
  if (d === null || typeof d !== 'object') return 'not-an-object';
  if (!DECISION_KINDS.includes(d.decision)) return 'decision';
  if (d.scope !== 'own' && d.scope !== 'space') return 'scope';
  const level = rankOf(d.allowedLevel);
  if (level < 0 || level > rankOf(executor ? ACCESS_POLICY.executorMaxLevel : ACCESS_POLICY.kernelMaxLevel)) return 'allowed-level';
  if (executorInput !== null) {
    // Spec 024 AC7: the PEP's own judgement bounds the PDP's executor output.
    if (!executorInput.inDomain && level > rankOf(ACCESS_POLICY.kernelMaxLevel)) return 'executor-egress-level';
    const ps = ACCESS_POLICY.purposes as Record<string, { maxLevel: string; domainMaxLevel: string }>;
    const r = Object.hasOwn(ps, s.purpose) ? ps[s.purpose] : undefined;
    if (r !== undefined && s.grantId !== null && !s.regularMember && level > rankOf(r.maxLevel)) return 'executor-grant-level';
    if (d.decision === 'needs_approval') return 'executor-approval';
    if (tool.connector === null && d.decision !== 'deny') return 'executor-builtin';
    if (d.scopeRaised) return 'executor-scope-raised';
    if (executorInput.l3Served && !executorInput.connectorInDomain && d.decision !== 'deny') return 'executor-external-after-l3';
  }
  if (d.policy !== ACCESS_POLICY.version) return 'policy-version';
  if (typeof d.scopeRaised !== 'boolean') return 'scope-raised';
  if (typeof d.reason !== 'string') return 'reason';
  const read = d.decision === 'allow' || d.decision === 'redact';
  // A write is never let through as a read (it would skip approval).
  if (tool.connector !== null && tool.kind === 'write' && d.decision !== 'deny' && d.decision !== 'needs_approval') return 'write-not-gated';
  // The allowed level never exceeds the purpose's maximum; an unknown purpose may only be denied.
  const purposes = ACCESS_POLICY.purposes as Record<string, { maxLevel: string; domainMaxLevel: string }>;
  const rule = Object.hasOwn(purposes, s.purpose) ? purposes[s.purpose] : undefined;
  if (rule === undefined ? d.decision !== 'deny' && tool.connector !== null : level > rankOf(executor ? rule.domainMaxLevel : rule.maxLevel)) return 'allowed-level-above-purpose';
  // Consistency: a scope wider than the space's default needs a break-glass basis (spec 017 design).
  if (d.scope === 'space' && s.defaultScope !== 'space' && !(read && s.breakGlassId !== null && !executor && d.scopeRaised)) return 'scope-unfounded';
  if (d.scopeRaised && (d.scope !== 'space' || s.breakGlassId === null || executor || !read)) return 'scope-raised-unfounded';
  // Break-glass only for regular members without a grant in the space.
  if ((d.scopeRaised || (d.scope === 'space' && s.defaultScope !== 'space')) && !(s.regularMember && s.grantId === null)) return 'scope-raised-not-regular';
  return undefined;
}

/** Spec 043 AC4: the space's authoring allow list (`authoringToolAllowlist`), malformed items dropped (fail closed). */
export function authoringAllowlistOf(config: unknown): { entryId: string; tool: string }[] {
  const list = config !== null && typeof config === 'object' ? (config as { authoringToolAllowlist?: unknown }).authoringToolAllowlist : undefined;
  if (!Array.isArray(list)) return [];
  return list.filter((x): x is { entryId: string; tool: string } => x !== null && typeof x === 'object' && typeof (x as { entryId?: unknown }).entryId === 'string' && typeof (x as { tool?: unknown }).tool === 'string').slice(0, 64);
}

/** Whether an authoring session may see / call `tool` now (writes are callable only to be skipped and audited). */
export function authoringToolAllowed(allowlist: readonly { entryId: string; tool: string }[], tool: ToolDescriptor, forCall = false): boolean {
  if (tool.connector === null) return AUTHORING_GULING_TOOLS.includes(tool.name);
  if (Object.keys(tool.identifiers ?? {}).length > 0 || Object.keys(tool.handleParams ?? {}).length > 0) return false;
  if (tool.kind === 'write' && !forCall) return false;
  const entry = tool.plugin?.pluginId ?? tool.connector;
  return allowlist.some((e) => e.entryId === entry && e.tool === tool.tool);
}

/** Spec 039 fixed refusal texts (docs/04-api/mcp/guling-tools.md "个人实例"). */
export const OUTSIDE_TURN_TEXT = '当前不在对话回合中，工具调用被拒绝';
/** Spec 057 P0-3: an activity summary session reads only its prompt. */
export const SUMMARY_SESSION_TEXT = '活动汇总会话不调用任何工具';
export const EGRESS_FLAG_STALE_TEXT = '插件或空间数据源已变化，请重启实例后再使用该工具';

/** Text of the tool bus's own refusal after the PDP (spec 036 AC4, reason `preset`). */
export const PRESET_TOOL_REFUSED_TEXT = '本 agent 未启用此工具';

const UNAVAILABLE_DECISION = (): Decision => ({ decision: 'deny', reason: REASON.unavailable, allowedLevel: 'L0', scope: 'own', scopeRaised: false, policy: ACCESS_POLICY.version });
const rankOf = (l: unknown) => (DATA_LEVELS as readonly unknown[]).indexOf(l);

/** The allowlist with `tool` added for each of the member's roles (a trial session's bound draft tool). */
function withBoundTool(allowlist: Record<string, string[]>, roles: readonly string[], tool: string): Record<string, string[]> {
  const out: Record<string, string[]> = { ...allowlist };
  for (const r of roles) out[r] = [...(allowlist[r] ?? []), tool];
  return out;
}

/** Any bus tool name (`<connector>_<tool>` ≤ 80 characters, or a built-in). */
const BUS_TOOL_NAME = /^[a-z][a-z0-9_-]{0,95}$/;

/** Spec 024 AC30: the tool text of a server refusal of `createExecutor` (by public code, then status). */
export function executorRefusalText(r: GatewayRefusal | undefined): string {
  switch (r?.code) {
    case 'executor-turn-restricted':
      return EXECUTOR_TEXT.turnRestricted;
    case 'executor-delegation-limit':
      return '本回合委派次数已达上限';
    case 'executor-limit':
      return '同时运行的执行者过多，请稍后再试';
    case 'executor-tools-invalid':
      return '委派的工具都不可用';
    case 'executor-unavailable':
      return '执行者暂不可用，请稍后再试';
    case 'executor-nested':
      return '执行者会话不能使用该工具';
    case 'executor-unsupported-instance':
    case 'executor-unsupported':
    case 'executor-not-configured':
    case 'executor-route-not-in-domain':
      return EXECUTOR_TEXT.unsupported;
    default:
      if (r === undefined) return '服务暂不可用';
      return r.status === 400 ? EXECUTOR_TEXT.invalid : r.status === 429 ? '同时运行的执行者过多，请稍后再试' : r.status === 409 ? EXECUTOR_TEXT.unsupported : r.status === 503 ? '执行者暂不可用，请稍后再试' : '身份校验失败';
  }
}

export class ToolBusService {
  private readonly credentials: CredentialService;
  private readonly tenancy: TenancyService;
  private readonly sessions: Pick<SessionStore, 'get'>;
  private readonly configs: Pick<SpaceConfigStore, 'read'>;
  private readonly catalog: ToolCatalog;
  private readonly connectors: ConnectorInvoker;
  private readonly approvals: ApprovalGateway;
  private readonly events: DecisionEvents;
  private readonly guard: InputGuard;
  private readonly writes: ToolWriteStore;
  private readonly writeCryptoGate: ((tenantId: string) => Promise<void>) | undefined;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;
  private readonly log: (event: Record<string, unknown>) => void;
  private readonly contexts: ToolContextSource | undefined;
  private readonly handles: HandleService | undefined;
  private readonly pdp: Pdp;
  private readonly breakGlass: BreakGlassLookup | undefined;
  private readonly plugins: PluginToolSource | undefined;
  private readonly executable: ExecutableContentSource;
  private readonly rateLimiter: RateLimiter | undefined;
  private readonly denialThrottle: DenialThrottle | undefined;
  private readonly usage: ConnectorUsageStore | undefined;
  /** Security review L1: members whose narrow count could not be written (their aggregates pause until a count succeeds). */
  private readonly lostNarrow = new Set<string>();
  /** In process memory only (lost on restart). Full or overflowed: every aggregate call refuses; nothing is ever evicted. */
  private readonly lostNarrowCap: number;
  private lostNarrowOverflow = false;
  private readonly observe: ((o: StatisticalObservation) => void) | undefined;
  private readonly data: { mounts: DataMountSource; invoker: DataInvoker; formats: readonly IdentifierFormat[]; maxChars: number; claims?: (claims: Record<string, unknown>) => string; toolHash?: HashFn } | undefined;
  /** Spec 024: the executor ports (absent: executor credentials are refused, delegation is unavailable). */
  private readonly executors: { gateway: ExecutorGateway; ledgerStore: ExecutorLedgerStore; ledger: ExecutorLedger; epoch: string } | undefined;
  /** Spec 024 AC6: the deployment's backends (MODEL_BACKENDS_FILE); empty = every catalog model may leave the domain. */
  private readonly backends: BackendDomains;
  /** Spec 056 P1: the knowledge base read port of `kb_search` (absent: the tool is hidden and refused). */
  private readonly knowledge: KbAgentSearchPort | undefined;
  private readonly toolFreeSession: ((tenantId: string, sessionId: string) => Promise<boolean>) | undefined;
  /** Spec 057 P0-3: true when the session's tool calls are all refused (lookup failure counts as refused). */
  private async toolFree(ctx: CredentialContext): Promise<boolean> {
    if (this.toolFreeSession === undefined) return false;
    return this.toolFreeSession(ctx.tenantId, ctx.sessionId).catch(() => true);
  }
  /** Spec 044 security L4: catalog cache by mount and generation. */
  private readonly dataCatalogs = new Map<string, { generation: number; tools: DataToolDescriptor[] }>();

  constructor(deps: {
    /** One-round-trip context lookup (production); without it the services below are queried one by one. */
    contexts?: ToolContextSource;
    credentials: CredentialService;
    tenancy: TenancyService;
    sessions: Pick<SessionStore, 'get'>;
    configs: Pick<SpaceConfigStore, 'read'>;
    catalog: ToolCatalog;
    connectors: ConnectorInvoker;
    approvals: ApprovalGateway;
    events: DecisionEvents;
    writes: ToolWriteStore;
    /** Spec 020 AC7: before an approved write is claimed, its result must be storable (columns DEK usable, data plane). */
    writeCryptoGate?: (tenantId: string) => Promise<void>;
    audit: AuditSink;
    guard?: InputGuard;
    tx?: Transactor;
    log?: (event: Record<string, unknown>) => void;
    /** Entity handles (spec 012); without it identifiers are redacted at L3 and handles in parameters refused. */
    handles?: HandleService;
    /** Fault-injection tests only: production never passes it (the rule PDP over ACCESS_POLICY, ADR-0022). */
    pdp?: Pdp;
    /** Slow path's break-glass lookup (spec 017); without it the scope is never raised there. */
    breakGlass?: BreakGlassLookup;
    /** Spec 038: plugin tools (published in the space; bound drafts in trial sessions). */
    plugins?: PluginToolSource;
    /** Spec 039 (ADR-0047): executable content of a personal key; 9.1 has none (NoThirdPartyContent). */
    executable?: ExecutableContentSource;
    /** Spec 044 (coordinator decision 3): per-session limits of personal and authoring tool calls; absent on shared listeners. */
    rateLimiter?: RateLimiter;
    /** Spec 044 (security L3): first denial per (session, reason) per minute is audited, the rest counted. */
    denialThrottle?: DenialThrottle;
    /** Spec 027 AC9: daily caps of statistical connectors (absent = their calls refuse). */
    usage?: ConnectorUsageStore;
    /** Spec 027 AC16: called once per statistical connector call (the data plane's lake metrics). */
    observe?: (o: StatisticalObservation) => void;
    /** Security re-review: capacity of the paused-member set (default 10 000; tests only). */
    lostNarrowCap?: number;
    /** Spec 044: the data gateway (personal listener only). */
    data?: { mounts: DataMountSource; invoker: DataInvoker; formats: readonly IdentifierFormat[]; maxChars?: number; claims?: (claims: Record<string, unknown>) => string; /** Spec 022 review L8: the suite hash of tool signatures (default intl). */ toolHash?: HashFn };
    /** Spec 024: delegation through the server, the ledger store, the in-memory ledger and this process's epoch. */
    executors?: { gateway: ExecutorGateway; ledgerStore: ExecutorLedgerStore; ledger: ExecutorLedger; epoch: string };
    /** Spec 024 AC6: MODEL_BACKENDS_FILE names and egress (the data plane refuses to start without it). */
    backends?: BackendDomains;
    /** Spec 056 P1: the space knowledge base behind the built-in `kb_search` (absent: the tool is hidden and refused). */
    knowledge?: KbAgentSearchPort;
    /**
     * Spec 057 P0-3 (security review H1): sessions opened for an activity summary — every tool call of theirs is refused
     * (the summary reads only its prompt). A failed lookup refuses too.
     */
    toolFreeSession?: (tenantId: string, sessionId: string) => Promise<boolean>;
  }) {
    this.executors = deps.executors;
    this.knowledge = deps.knowledge;
    this.toolFreeSession = deps.toolFreeSession;
    this.backends = deps.backends ?? new Map();
    this.credentials = deps.credentials;
    this.tenancy = deps.tenancy;
    this.sessions = deps.sessions;
    this.configs = deps.configs;
    this.catalog = deps.catalog;
    this.connectors = deps.connectors;
    this.approvals = deps.approvals;
    this.events = deps.events;
    // The rule-based guard by default (spec 014): a missing configuration must not mean "no check".
    this.guard = deps.guard ?? ruleInputGuard;
    this.writes = deps.writes;
    this.writeCryptoGate = deps.writeCryptoGate;
    this.audit = deps.audit;
    this.tx = deps.tx ?? directTransactor;
    this.log = deps.log ?? (() => undefined);
    this.contexts = deps.contexts;
    this.handles = deps.handles;
    this.pdp = deps.pdp ?? rulePdp;
    this.breakGlass = deps.breakGlass;
    this.plugins = deps.plugins;
    this.executable = deps.executable ?? new NoThirdPartyContent();
    this.rateLimiter = deps.rateLimiter;
    this.denialThrottle = deps.denialThrottle;
    this.usage = deps.usage;
    this.observe = deps.observe;
    this.lostNarrowCap = deps.lostNarrowCap ?? 10_000;
    this.data = deps.data === undefined ? undefined : { ...deps.data, maxChars: deps.data.maxChars ?? DATA_RESULT_MAX_CHARS_DEFAULT };
  }

  /**
   * Verified context (and, with a context source, the whole call state) or undefined. Rejections are logged,
   * never the credential itself. No caching: revocation takes effect on the next call.
   */
  private async resolve(credential: string | undefined, instanceId: string): Promise<{ ctx: CredentialContext; state?: CallState; invalid?: true; mismatch?: 'trial' | 'author' | 'executor' | 'kind' | 'pool' } | undefined> {
    if (this.contexts === undefined) {
      const ctx = await this.verify(credential, instanceId);
      return ctx === undefined ? undefined : { ctx };
    }
    const reject = (reason: string) => {
      this.log({ ...(reason === 'instance-mismatch' ? { level: 'alert' } : {}), event: 'credential.rejected', reason, instanceId });
      return undefined;
    };
    // Spec 021 AC11: the prefix decides the storage hash and must be accepted by the suite.
    const hash = this.credentials.hashOf(credential);
    if (hash === undefined) return reject('malformed');
    let found: ToolContext | undefined;
    try {
      found = await this.contexts.lookup(hash);
    } catch {
      return reject('store-unavailable');
    }
    if (found === undefined) return reject('unknown');
    if (found.ctx.instanceId !== instanceId) return reject('instance-mismatch');
    let config: ReturnType<typeof spaceConfigOf>;
    try {
      config = spaceConfigOf(found.config);
    } catch {
      // A malformed space config: the caller refuses (and audits) with a known tenant.
      this.log({ level: 'alert', event: 'pep.config-invalid', tenantId: found.ctx.tenantId, spaceId: found.ctx.spaceId });
      return { ctx: found.ctx, invalid: true };
    }
    const executor = found.ctx.parentSessionId !== null;
    const bg = executor ? null : (found.breakGlassId ?? null);
    // ADR-0043 / spec 036 AC6, after the credential check and before the PDP: trial instances host trial sessions only,
    // and trial sessions run on trial instances only; the trial author must still hold the role on every call.
    const pluginDrafts = Array.isArray(found.pluginDrafts) && found.pluginDrafts.length > 0 ? found.pluginDrafts : null;
    const trial = found.presetKind === 'draft' || pluginDrafts !== null;
    if (found.instanceTrial !== trial) return { ctx: found.ctx, mismatch: 'trial' };
    // Spec 039 AC6 (ADR-0044 revising ADR-0029): an executor session never runs in a personal instance.
    // Spec 043 AC4: the class comes from the database; an authoring instance is personal-like (turn gate, L2 cap) plus the
    // authoring tool rules; the session kind must agree with the instance class (defence in depth over the DB constraint).
    const authoring = found.instanceClass === 'authoring';
    if ((found.sessionKind === 'authoring') !== authoring) return { ctx: found.ctx, mismatch: 'kind' };
    const personal = found.instanceClass === 'personal' || authoring;
    if (personal && executor) return { ctx: found.ctx, mismatch: 'executor' };
    // Spec 024 AC21 (coordinator decision 5): an executor credential only ever on an executor-pool instance (the database
    // gate says the same); an executor-pool instance never hosts a root session.
    if (executor && (found.instanceClass !== 'executor' || found.executor == null)) return { ctx: found.ctx, mismatch: 'pool' };
    if (!executor && found.instanceClass === 'executor') return { ctx: found.ctx, mismatch: 'pool' };
    if (trial && found.presetAuthor !== true) return { ctx: found.ctx, mismatch: 'author' };
    return {
      ctx: found.ctx,
      state: {
        ctx: found.ctx,
        spaceRoles: found.spaceRoles,
        toolAllowlist: config.toolAllowlist,
        purpose: String(found.purpose),
        defaultScope: String(config.defaultScope),
        breakGlassCap: breakGlassCapOf(found.config),
        regularMember: found.regularMember === true,
        grantId: found.grantId ?? null,
        breakGlassId: bg,
        breakGlassMinutes: bg === null ? null : (found.breakGlassMinutes ?? null),
        breakGlassElapsedSeconds: bg === null ? null : (found.breakGlassElapsedSeconds ?? null),
        presetTools: found.presetTools ?? null,
        trial,
        pluginDrafts,
        ...(personal ? { personal: { turnActive: found.turnActive === true, domainOnly: authoring || found.domainOnly === true, executableSinceRebuild: found.executableSinceRebuild === true, ...(found.kernelVersion === undefined ? {} : { kernelVersion: found.kernelVersion }), ...(found.compositionHash === undefined ? {} : { compositionHash: found.compositionHash }), ...(found.turnStartedAt === undefined ? {} : { turnStartedAt: found.turnStartedAt }) } } : {}),
        ...(authoring ? { authoring: { allowlist: authoringAllowlistOf(found.config) } } : {}),
        ...(typeof found.instanceClass === 'string' ? { instanceClass: found.instanceClass } : {}),
        ...(typeof found.evaluation === 'boolean' ? { evaluation: found.evaluation } : {}),
        ...(executor && found.executor != null ? { executor: found.executor } : {}),
        ...(typeof found.executorRouting === 'string' ? { executorRouting: found.executorRouting } : {}),
        turnOrigin: found.turnOrigin ?? null,
        ...((): { executorModel?: string } => {
          const m = found.presetRoutes?.executor ?? config.modelRoute.executor;
          return typeof m === 'string' ? { executorModel: m } : {};
        })(),
      },
    };
  }

  /** Verified context or undefined (rejections are logged, never the credential itself). */
  private async verify(credential: string | undefined, instanceId: string): Promise<CredentialContext | undefined> {
    const check = await this.credentials.verify(credential, instanceId).catch(() => ({ ok: false as const, reason: 'store-unavailable' }));
    if (check.ok) return check.context;
    this.log({ ...(check.reason === 'instance-mismatch' ? { level: 'alert' } : {}), event: 'credential.rejected', reason: check.reason, instanceId });
    return undefined;
  }

  private async stateOf(ctx: CredentialContext, allowStarting = true): Promise<CallState> {
    // Spec 024: the slow path cannot see the executor gate — an executor credential is refused here (fail closed).
    if (ctx.parentSessionId !== null) throw new DomainError('unauthenticated', '身份校验失败');
    const principal = await this.tenancy.principal(ctx.tenantId, ctx.memberId);
    await this.tenancy.assertCanEnterSpace(principal, ctx.spaceId);
    const session = await this.sessions.get(ctx.tenantId, ctx.sessionId);
    // starting: the kernel connects to the bus during session/new (same gate as the credential, migration 0004).
    // A write is executed only for an active session (spec 010 executeWrite re-check).
    if (session === undefined || (session.status !== 'active' && !(allowStarting && session.status === 'starting'))) throw new DomainError('unauthenticated', '会话已结束');
    const raw = await this.configs.read(ctx.tenantId, ctx.spaceId);
    if (raw === undefined) throw new DomainError('not-found', '空间不存在');
    const config = spaceConfigOf(raw.raw);
    // Break-glass applies to the session itself only, never to executor sessions (spec 017 AC13).
    const bg = ctx.parentSessionId === null && this.breakGlass !== undefined ? await this.breakGlass.activeFor(ctx.tenantId, ctx.sessionId) : undefined;
    // The slow path cannot see the instance kind: a trial session is refused here (fail closed, spec 036 AC6).
    const trial = session.presetKind === 'draft' || (session.pluginDrafts ?? null) !== null;
    if (trial) throw new DomainError('unauthenticated', '身份校验失败');
    return {
      ctx,
      spaceRoles: principal.spaceRoles.get(ctx.spaceId) ?? [],
      toolAllowlist: config.toolAllowlist,
      purpose: String(session.purpose),
      defaultScope: String(config.defaultScope),
      breakGlassCap: breakGlassCapOf(raw.raw),
      regularMember: principal.memberships?.has(ctx.spaceId) === true,
      grantId: principal.spaceGrants?.get(ctx.spaceId)?.grantId ?? null,
      breakGlassId: bg?.id ?? null,
      breakGlassMinutes: bg?.minutes ?? null,
      breakGlassElapsedSeconds: bg?.elapsedSeconds ?? null,
      presetTools: session.presetTools ?? null,
      trial,
      pluginDrafts: null,
    };
  }

  /** PDP, then validation of its output (spec 017 AC6): anything out of range is a deny ("服务暂不可用"). */
  /** Spec 024 AC5 / AC6: the executor part of the PDP input, judged here (never taken from the PDP). */
  private executorInput(state: CallState, tool: ToolDescriptor): PolicyInput['executor'] {
    if (state.ctx.parentSessionId === null) return null;
    const ex = state.executor;
    // A credential with a parent but no running executor never gets here (resolve); fail closed anyway.
    if (ex === undefined) return { inDomain: false, tools: [], l3Served: true, connectorInDomain: false };
    const row = ex.modelEgress === null || ex.modelBackend === null ? undefined : { egress: ex.modelEgress, backend: ex.modelBackend };
    return { inDomain: classifyModelDomain(ex.model, row, this.backends) === 'in-domain', tools: ex.tools, l3Served: ex.l3Served, connectorInDomain: tool.connectorInDomain === true };
  }

  private decideFor(state: CallState, tool: ToolDescriptor, args: Record<string, unknown> | undefined): Decision {
    const executor = this.executorInput(state, tool);
    // Spec 038 design 5: a trial session's role allowlist = the space allowlist ∪ the bound draft tools.
    const basis = tool.plugin?.trial === true ? { ...state, toolAllowlist: withBoundTool(state.toolAllowlist, state.spaceRoles, tool.name) } : state;
    const d = this.pdp(policyInputFor(basis, tool, executor, args === undefined ? false : identifyingArgsOf(tool, args)));
    const problem = decisionProblemFor(state, tool, d, executor);
    if (problem === undefined) return d;
    this.log({ level: 'alert', event: 'pep.pdp-invalid', tenantId: state.ctx.tenantId, tool: tool.name, problem });
    return UNAVAILABLE_DECISION();
  }

  /** Audit-only basis of a decision (spec 017 AC5): scope, policy version, grant; break-glass only when raised. */
  private basisOf(state: CallState, d: Decision): AuditBasis {
    return {
      scope: d.scope,
      policy: d.policy,
      ...(state.grantId !== null ? { grantId: state.grantId } : {}),
      ...(d.scopeRaised && state.breakGlassId !== null ? { breakGlassId: state.breakGlassId } : {}),
      ...(state.trial ? { trial: true as const } : {}),
      ...this.personalAudit(state),
    };
  }

  /** Spec 044 (NFR-SEC-009): the audit fields of a personal / authoring instance call. */
  private personalAudit(state: CallState | undefined): Pick<AuditBasis, 'origin' | 'kernelVersion' | 'compositionHash' | 'domainOnly'> {
    const p = state?.personal;
    if (p === undefined) return {};
    return { origin: 'personal-instance', ...(p.kernelVersion === undefined ? {} : { kernelVersion: p.kernelVersion }), ...(p.compositionHash === undefined ? {} : { compositionHash: p.compositionHash }), domainOnly: p.domainOnly };
  }

  /** `tool.called`: one insert, committed in its own tenant transaction by the sink; throws on failure (fail closed). */
  private async record(ctx: CredentialContext, after: PepDecisionPayload, injection: InjectionHit[] = [], basis: AuditBasis = { policy: ACCESS_POLICY.version }): Promise<void> {
    // Injection hits (spec 014 AC2): rule names and counts only, in the audit (the timeline event is unchanged).
    // The break-glass marker lives in the audit as breakGlassId (basis), not as the timeline flag.
    const { breakGlass: _flag, ...rest } = after;
    await this.audit.record({ type: 'tool.called', tenantId: ctx.tenantId, actor: ctx.memberId, target: ctx.sessionId, after: { ...rest, ...basis, ...(injection.length > 0 ? { injection } : {}) } });
  }

  private async recordQuietly(ctx: CredentialContext, after: PepDecisionPayload, basis?: AuditBasis): Promise<void> {
    await this.record(ctx, after, [], basis).catch((error: unknown) => this.log({ level: 'alert', event: 'audit.write-failed', type: 'tool.called', tenantId: ctx.tenantId, error: String(error) }));
  }

  private emit(ctx: CredentialContext, payload: PepDecisionPayload): void {
    void this.events.emit(ctx.tenantId, ctx.sessionId, payload).catch(() => this.log({ event: 'pep.event-dropped', tenantId: ctx.tenantId, sessionId: ctx.sessionId }));
  }

  /** Tools the session may see (tools/list): the deny rules only; every call is still decided again. */
  async visibleTools(instanceId: string, credential: string | undefined): Promise<ToolDescriptor[]> {
    const r = await this.resolve(credential, instanceId);
    if (r === undefined || r.invalid || r.mismatch) return [];
    try {
      const state = r.state ?? (await this.stateOf(r.ctx));
      // No arguments here: the identifying-parameter rule does not apply, every call is decided again (spec 017 AC4).
      // Spec 036 AC4: a preset narrows the list (platform tools aside); the PDP input stays the space allowlist.
      return this.toolsFor(state).filter((t) => this.statisticalAllows(state, t) && (t.name !== DELEGATE_EXECUTOR || this.delegationProblem(state) === undefined) && this.builtinAvailable(t) && this.decideFor(state, t, undefined).decision !== 'deny' && this.presetAllows(state, t) && !(state.trial && trialActionOf(t, 'allow') === 'refuse-builtin'));
    } catch {
      return [];
    }
  }

  /** One tool call through the PEP (spec 010 AC2). */
  async call(instanceId: string, credential: string | undefined, toolName: string, args: Record<string, unknown>): Promise<ToolCallResult> {
    const r = await this.resolve(credential, instanceId);
    if (r === undefined) return fail('身份校验失败');
    const ctx = r.ctx;
    // The model's tool name goes to audit and logs only when it can be a catalog name (no free text, bounded).
    if (!BUS_TOOL_NAME.test(toolName)) toolName = '<invalid>';
    if (r.invalid) {
      await this.recordQuietly(ctx, { tool: toolName, decision: 'deny', reason: '服务暂不可用' });
      return fail('服务暂不可用');
    }
    if (r.mismatch === 'trial') {
      // ADR-0043: instance kind and session kind disagree — a compromised or misrouted instance. Alerted and audited.
      this.log({ level: 'alert', event: 'tool.identity-mismatch', tenantId: ctx.tenantId, instanceId, kind: 'trial' });
      await auditOrAlert(this.audit, { type: 'tool.identity-mismatch', tenantId: ctx.tenantId, actor: ctx.memberId, target: ctx.sessionId, after: { kind: 'trial', tool: toolName } }, this.log);
      return fail('身份校验失败');
    }
    if (r.mismatch === 'kind') {
      this.log({ level: 'alert', event: 'tool.identity-mismatch', tenantId: ctx.tenantId, instanceId, kind: 'session-kind' });
      await auditOrAlert(this.audit, { type: 'tool.identity-mismatch', tenantId: ctx.tenantId, actor: ctx.memberId, target: ctx.sessionId, after: { kind: 'session-kind', tool: toolName } }, this.log);
      return fail('身份校验失败');
    }
    if (r.mismatch === 'executor') {
      this.log({ level: 'alert', event: 'tool.denied', reason: 'executor-in-personal-instance', tenantId: ctx.tenantId, instanceId });
      return this.personalDenied(ctx, toolName, 'executor-in-personal-instance', '身份校验失败');
    }
    if (r.mismatch === 'pool') {
      // Spec 024 AC21: an executor credential off the executor pool, or a root credential on it.
      this.log({ level: 'alert', event: 'tool.identity-mismatch', tenantId: ctx.tenantId, instanceId, kind: 'executor-pool' });
      await auditOrAlert(this.audit, { type: 'tool.identity-mismatch', tenantId: ctx.tenantId, actor: ctx.memberId, target: ctx.sessionId, after: { kind: 'executor-pool', tool: toolName } }, this.log);
      return fail('身份校验失败');
    }
    if (r.state?.executor !== undefined) {
      const refused = await this.executorPrecheck(r.state, toolName);
      if (refused !== undefined) return refused;
    }
    if (await this.toolFree(ctx)) return this.personalDenied(ctx, toolName, 'summary-session', SUMMARY_SESSION_TEXT, r.state);
    // Spec 039 AC9: the service-layer turn gate is authoritative (the MCP transport gate is only a first filter).
    if (r.state?.personal !== undefined && !r.state.personal.turnActive) return this.personalDenied(ctx, toolName, 'outside-turn', OUTSIDE_TURN_TEXT, r.state);
    // Spec 044 (coordinator decision 3): per-session limits over every personal / authoring tools/call.
    // Spec 024 AC26: the per-session limit covers executor sessions too.
    if (r.state?.personal !== undefined || r.state?.executor !== undefined) {
      const limited = await this.rateLimit(r.state);
      if (limited !== undefined) return this.personalDenied(ctx, toolName, limited, DATA_REFUSAL_TEXT[limited], r.state);
    }
    if (r.mismatch === 'author') {
      await this.recordQuietly(ctx, { tool: toolName, decision: 'deny', reason: '身份校验失败' }, { policy: ACCESS_POLICY.version, trial: true });
      return fail('身份校验失败');
    }
    try {
      return await this.decideAndAct(ctx, toolName, args, r.state);
    } catch (error) {
      this.log({ level: 'alert', event: 'pep.failed', tenantId: ctx.tenantId, tool: toolName, error: String(error) });
      await this.recordQuietly(ctx, { tool: toolName, decision: 'deny', reason: '服务暂不可用' });
      return fail('服务暂不可用');
    }
  }

  private async decideAndAct(ctx: CredentialContext, toolName: string, args: Record<string, unknown>, resolved?: CallState): Promise<ToolCallResult> {
    let state: CallState;
    try {
      state = resolved ?? (await this.stateOf(ctx));
    } catch (error) {
      const refused = error instanceof DomainError && error.status !== 503;
      await this.recordQuietly(ctx, { tool: toolName, decision: 'deny', reason: refused ? '身份校验失败' : '服务暂不可用' });
      return fail(refused ? '身份校验失败' : '服务暂不可用');
    }
    const tool = this.toolFor(state, toolName);
    if (tool === undefined) return this.denied(ctx, toolName, '工具不存在或暂不可用');
    // Spec 027 AC17: statistical connectors only in personal, production space and executor instances (before anything else).
    if (!this.statisticalAllows(state, tool)) return this.personalDenied(ctx, toolName, 'statistical-nonprod', STATISTICAL_NONPROD_TEXT, state);
    // Security review L8: a statistical tool takes only its declared parameters (an unknown list refuses every argument).
    if (tool.statistical === true && Object.keys(args).some((k) => !(tool.inputParams ?? []).includes(k))) return this.denied(ctx, toolName, statisticalErrorText('lake-invalid'));
    if (state.personal !== undefined && (await this.egressFlagStale(state, tool))) return this.personalDenied(ctx, toolName, 'egress-flag-stale', EGRESS_FLAG_STALE_TEXT);
    const d = this.personalCap(state, this.decideFor(state, tool, args));
    // Spec 043 AC4: an authoring session never writes (no approval, no connector call): audited like a trial write.
    if (state.authoring !== undefined && tool.kind === 'write') return this.skipTrialWrite(state, tool, d);
    if (d.decision === 'deny') return this.denied(ctx, toolName, d.reason, this.basisOf(state, d));
    // Spec 036 AC4: after the PDP (its input and function unchanged), the tool bus refuses tools the preset did not enable.
    if (!this.presetAllows(state, tool)) return this.denied(ctx, toolName, PRESET_TOOL_REFUSED_TEXT, this.basisOf(state, d), d.decision);
    if (state.trial) {
      // ADR-0043 / spec 036 AC6: trial sessions never write (no approval, no handle resolution, no connector call).
      const action = trialActionOf(tool, d.decision);
      if (action === 'refuse-builtin') return this.denied(ctx, toolName, TRIAL_BUILTIN_REFUSED_TEXT, this.basisOf(state, d), d.decision);
      if (action === 'skip-write') return this.skipTrialWrite(state, tool, d);
    }
    // Spec 024 security review M2: arguments carrying an L3 marker (gateway view) never reach a connector that is not
    // declared in the domain — any session, any decision (an approved write would call the connector later).
    if (tool.connector !== null && tool.connectorInDomain !== true && containsL3Marker(JSON.stringify(args))) return this.denied(ctx, toolName, EXECUTOR_TEXT.argsMarked, { ...this.basisOf(state, d), code: 'l3-marker-args' });
    // Spec 024 AC23 (review H1): nothing that needs an approval in a turn opened by an executor's result.
    if (d.decision === 'needs_approval' && state.turnOrigin === 'executor') return this.denied(ctx, toolName, EXECUTOR_TEXT.turnRestricted, { ...this.basisOf(state, d), code: 'executor-turn-restricted' });
    if (d.decision === 'needs_approval') return this.toApproval(state, tool, args, d);
    if (tool.connector === null && tool.name === DELEGATE_EXECUTOR) return this.delegate(state, args, d);
    // Spec 056 P1: every built-in has its own branch; an unknown built-in is refused (never treated as ask_user).
    if (tool.connector === null && tool.name === KB_SEARCH_TOOL) return this.kbSearch(state, tool, args, d);
    if (tool.connector === null && tool.name === ASK_USER_TOOL) return this.askUser(ctx, args);
    if (tool.connector === null) return this.denied(ctx, toolName, '工具不存在或暂不可用', this.basisOf(state, d));
    return this.read(state, tool, args, d);
  }

  /** Spec 056 P1: a built-in whose service is not wired here is hidden (and refused when called). */
  private builtinAvailable(tool: ToolDescriptor): boolean {
    return tool.connector !== null || tool.name !== KB_SEARCH_TOOL || this.knowledge !== undefined;
  }

  /**
   * Spec 056 P1: `kb_search` — the session's own space (from the verified credential, never from the model), current
   * versions of active documents only, and only documents whose level is within the decision's allowed level (capped at
   * L2: the knowledge base never holds L3). The passages go through the marker neutraliser and the input guard like any
   * tool result; the audit row is written before the result is returned (failure refuses).
   */
  private async kbSearch(state: CallState, tool: ToolDescriptor, args: Record<string, unknown>, d: Decision): Promise<ToolCallResult> {
    const ctx = state.ctx;
    const cap: DataLevel = rankOf(d.allowedLevel) <= rankOf('L2') ? d.allowedLevel : 'L2';
    const basis: AuditBasis = { ...this.basisOf(state, d), level: cap };
    if (this.knowledge === undefined) return this.denied(ctx, tool.name, '工具不存在或暂不可用', basis);
    const q = Object.keys(args).every((k) => k === 'query') ? kbQueryTerms(args.query) : undefined;
    if (q === undefined) return this.denied(ctx, tool.name, '参数不正确：query 为 1–200 字的检索词', basis);
    const levels = kbLevelsUpTo(cap);
    let text: string;
    let injection: InjectionHit[] = [];
    try {
      const candidates = levels.length === 0 ? [] : await this.knowledge.candidates(ctx.tenantId, ctx.spaceId, q.patterns, levels, KB_AGENT_CANDIDATES);
      // Defence in depth: the store filters by level and space; anything else it returned is dropped here.
      const hits = rankKbHits(candidates, q.terms, levels);
      const raw = neutraliseMarkers(kbResultText(hits, levels.at(-1)));
      if (raw.length > MAX_INSPECTED) return this.denied(ctx, tool.name, '结果过大', basis);
      const g = await this.guard.inspect(raw, { tenantId: ctx.tenantId, spaceId: ctx.spaceId, instanceId: ctx.instanceId });
      if (g.tooLarge === true) return this.denied(ctx, tool.name, '结果过大', basis);
      text = String(g.value);
      injection = g.hits;
    } catch (error) {
      this.log({ level: 'warn', event: 'kb-search.failed', tenantId: ctx.tenantId, error: error instanceof Error ? error.name : 'unknown' });
      return this.denied(ctx, tool.name, '服务暂不可用', basis);
    }
    const payload: PepDecisionPayload = { tool: tool.name, decision: d.decision, reason: d.reason };
    try {
      await this.record(ctx, payload, injection, basis);
    } catch {
      return fail('服务暂不可用');
    }
    this.emit(ctx, payload);
    return { isError: false, text: truncate(text) };
  }

  // ── Executors (spec 024) ─────────────────────────────────────────────────────────────────────────────────────

  /**
   * Spec 024 AC1 / AC22: why this session cannot delegate (undefined = it can). A capability, not a permission: it hides
   * the tool and refuses the call; the server's 409 stays the backstop.
   */
  private delegationProblem(state: CallState): 'executor-nested' | 'executor-unsupported-instance' | 'executor-unsupported' | 'executor-not-configured' | undefined {
    if (state.ctx.parentSessionId !== null) return 'executor-nested';
    if (this.executors === undefined) return 'executor-unsupported';
    if (state.trial || state.authoring !== undefined || state.instanceClass === undefined || !DELEGATING_CLASSES.has(state.instanceClass)) return 'executor-unsupported-instance';
    // Security review L7: an evaluation instance (spec 035), or one whose flag is unknown (slow path), never delegates.
    if (state.evaluation !== false) return 'executor-unsupported-instance';
    // The kernel capability (executorModelRouting) is the pool instance's, unknown here (root instances keep executor_routing
    // 'none', design revision 2): a kernel without it is refused by the server's 409 executor-unsupported at call time.
    if (state.executorModel === undefined) return 'executor-not-configured';
    return undefined;
  }

  /**
   * Spec 024 AC7 (H1) and AC3, the first step of every executor call: the ledger epoch must be this process's (otherwise the
   * executor is marked unverifiable, audited and refused), and the fetch limit must not be reached.
   */
  private async executorPrecheck(state: CallState, toolName: string): Promise<ToolCallResult | undefined> {
    const block = await this.executorBlock(state);
    if (block === 'executor-unverifiable') return this.denied(state.ctx, toolName, EXECUTOR_TEXT.unverifiable, this.executorAudit(state));
    if (block === 'executor-fetch-limit') return this.denied(state.ctx, toolName, EXECUTOR_TEXT.fetchLimit, this.executorAudit(state));
    return undefined;
  }

  /** The epoch / fetch-limit judgement shared by the guling mount and the data mounts (marks and audits unverifiable). */
  private async executorBlock(state: CallState): Promise<'executor-unverifiable' | 'executor-fetch-limit' | undefined> {
    const ex = state.executor!;
    const ctx = state.ctx;
    const x = this.executors;
    const verifiable = x !== undefined && (ex.ledgerEpoch === null || ex.ledgerEpoch === x.epoch) && (!ex.l3Served || x.ledger.has(ctx.tenantId, ex.id));
    if (!verifiable) {
      this.log({ level: 'alert', event: 'executor.unverifiable', tenantId: ctx.tenantId, executorId: ex.id });
      await x?.ledgerStore.markUnverifiable(ctx.tenantId, ex.id).catch((error: unknown) => this.log({ level: 'alert', event: 'executor.mark-unverifiable-failed', tenantId: ctx.tenantId, executorId: ex.id, error: String(error) }));
      await auditOrAlert(this.audit, { type: 'executor.unverifiable', tenantId: ctx.tenantId, actor: 'system', target: ctx.sessionId, after: { executorId: ex.id, parentSessionId: ctx.parentSessionId } }, this.log);
      return 'executor-unverifiable';
    }
    if (x.ledger.resultBytes(ctx.tenantId, ex.id) >= EXECUTOR_LIMITS.fetchBytes) return 'executor-fetch-limit';
    return undefined;
  }

  /** Spec 024 AC27: the confirmed-L3 executor rule's inputs, judged on this call (review M6: never cached). */
  private executorLevelInput(state: CallState, tool: ToolDescriptor): ExecutorLevelInput | undefined {
    if (state.executor === undefined) return undefined;
    const purposes = ACCESS_POLICY.purposes as Record<string, { domainMaxLevel: string }>;
    return { inDomain: this.executorInput(state, tool)?.inDomain === true, regularMember: state.regularMember && state.grantId === null, domainMaxLevel: Object.hasOwn(purposes, state.purpose) ? purposes[state.purpose]!.domainMaxLevel : 'L0' };
  }

  /** Spec 024 AC15: the executor fields of `tool.called`. */
  private executorAudit(state: CallState, d?: Decision): AuditBasis {
    if (state.executor === undefined || state.ctx.parentSessionId === null) return { policy: ACCESS_POLICY.version };
    return { policy: ACCESS_POLICY.version, parentSessionId: state.ctx.parentSessionId, executorId: state.executor.id, ...(d === undefined ? {} : { allowedLevel: d.allowedLevel }) };
  }

  /**
   * Spec 024 AC2 / AC23 / AC29: `delegate_executor` — capability and turn checks, arguments, neutralised `task` through the
   * input guard and the supervisor review, then the server (idempotent on the executor id). `task` never reaches the audit.
   */
  private async delegate(state: CallState, args: Record<string, unknown>, d: Decision): Promise<ToolCallResult> {
    const ctx = state.ctx;
    const basis = this.basisOf(state, d);
    const problem = this.delegationProblem(state);
    if (problem !== undefined) return this.denied(ctx, DELEGATE_EXECUTOR, EXECUTOR_TEXT.unsupported, { ...basis, code: problem });
    if (state.turnOrigin === 'executor') return this.denied(ctx, DELEGATE_EXECUTOR, EXECUTOR_TEXT.turnRestricted, { ...basis, code: 'executor-turn-restricted' });
    // Security review L4: a turn of unknown source (no turn marker) never delegates.
    if (state.turnOrigin !== 'human') return this.denied(ctx, DELEGATE_EXECUTOR, EXECUTOR_TEXT.unavailable, { ...basis, code: 'executor-turn-unknown' });
    const task = args.task;
    const toolsArg = args.tools;
    const toolsOk = toolsArg === undefined || (Array.isArray(toolsArg) && toolsArg.length <= 20 && toolsArg.every((t) => typeof t === 'string' && (BUS_TOOL_NAME.test(t) || DATA_TOOL_INTERNAL.test(t))));
    if (typeof task !== 'string' || task.length < 1 || task.length > 4000 || !toolsOk || Object.keys(args).some((k) => k !== 'task' && k !== 'tools')) return this.denied(ctx, DELEGATE_EXECUTOR, EXECUTOR_TEXT.invalid, basis);
    const tools = toolsArg === undefined ? undefined : [...new Set(toolsArg as string[])];
    // Security review M2: a `task` carrying an L3 marker (as the gateway would see it) is refused outright — whatever the
    // execution model, so marked values never reach an executor's model as plain text.
    if (containsL3Marker(task)) return this.denied(ctx, DELEGATE_EXECUTOR, EXECUTOR_TEXT.taskMarked, { ...basis, code: 'task-l3-marker' });
    // AC2 step 1: markers only ever come from the data plane.
    const neutral = neutraliseMarkers(task);
    let g: Awaited<ReturnType<InputGuard['inspect']>>;
    try {
      g = await this.guard.inspect(neutral, { tenantId: ctx.tenantId, spaceId: ctx.spaceId, instanceId: ctx.instanceId });
    } catch {
      this.log({ level: 'warn', event: 'input.check-failed', tenantId: ctx.tenantId, tool: DELEGATE_EXECUTOR });
      return this.denied(ctx, DELEGATE_EXECUTOR, '服务暂不可用', basis);
    }
    if (g.tooLarge === true) return this.denied(ctx, DELEGATE_EXECUTOR, EXECUTOR_TEXT.invalid, basis);
    if (g.hits.length > 0) {
      this.log({ level: 'warn', event: 'input.injection', tenantId: ctx.tenantId, tool: DELEGATE_EXECUTOR, rules: g.hits.map((h) => h.rule) });
      const payload: PepDecisionPayload = { tool: DELEGATE_EXECUTOR, decision: 'deny', reason: EXECUTOR_TEXT.injection };
      try {
        await this.record(ctx, payload, g.hits, { ...basis, code: 'injection' });
      } catch {
        return fail('服务暂不可用');
      }
      this.emit(ctx, payload);
      return fail(EXECUTOR_TEXT.injection);
    }
    const executorId = crypto.randomUUID();
    try {
      await this.record(ctx, { tool: DELEGATE_EXECUTOR, decision: 'allow', reason: d.reason }, [], { ...basis, executorId });
    } catch {
      return fail('服务暂不可用');
    }
    let number: number;
    try {
      const send = () => this.executors!.gateway.create(executorId, ctx, { task: neutral, ...(tools === undefined ? {} : { tools }) });
      number = (await send().catch((error: unknown) => {
        if (error instanceof GatewayRefusal) throw error;
        return send(); // one retry with the same idempotency key
      })).number;
    } catch (error) {
      const refusal = error instanceof GatewayRefusal ? error : undefined;
      const text = executorRefusalText(refusal);
      await this.recordQuietly(ctx, { tool: DELEGATE_EXECUTOR, decision: 'deny', reason: text }, { ...basis, executorId, ...(refusal?.code === undefined ? {} : { code: refusal.code }) });
      this.emit(ctx, { tool: DELEGATE_EXECUTOR, decision: 'deny', reason: text });
      return fail(text);
    }
    this.emit(ctx, { tool: DELEGATE_EXECUTOR, decision: 'allow', reason: d.reason });
    return { isError: false, text: EXECUTOR_TEXT.delegated(number), structured: { status: 'delegated', executorId, number } };
  }

  /** Spec 039: `tool.denied` with a reason (audit first, fail closed), then the fixed text. */
  private async personalDenied(ctx: CredentialContext, tool: string, reason: 'outside-turn' | 'egress-flag-stale' | 'executor-in-personal-instance' | 'rate-limited' | 'rate-unavailable' | 'statistical-nonprod' | 'summary-session', text: string, state?: CallState): Promise<ToolCallResult> {
    // Spec 044 security L3: a storm of the same denial is audited once per minute; the rest is counted and summarised.
    if (await this.throttled(ctx, reason, 'guling')) return fail(text);
    try {
      await this.audit.record({ type: 'tool.denied', tenantId: ctx.tenantId, actor: ctx.memberId, target: ctx.sessionId, after: { tool, decision: 'deny', reason, ...this.personalAudit(state) } });
    } catch {
      return fail('服务暂不可用');
    }
    this.emit(ctx, { tool, decision: 'deny', reason: text });
    return fail(text);
  }

  /** True when this denial is only counted (not the window's first). A throttle failure means: audit every one. */
  private async throttled(ctx: CredentialContext, reason: string, mount: string): Promise<boolean> {
    if (this.denialThrottle === undefined || (reason !== 'outside-turn' && reason !== 'rate-limited')) return false;
    try {
      return !(await this.denialThrottle.first(ctx.sessionId, reason, mount, { tenantId: ctx.tenantId, memberId: ctx.memberId })).audit;
    } catch {
      return false;
    }
  }

  /** Spec 044: `rate-limited` / `rate-unavailable`, or undefined. Without a limiter (shared listeners) nothing is limited. */
  private async rateLimit(state: CallState): Promise<'rate-limited' | 'rate-unavailable' | undefined> {
    if (this.rateLimiter === undefined) return undefined;
    try {
      const r = await this.rateLimiter.take(state.ctx.sessionId, String(state.personal?.turnStartedAt ?? 'none'));
      return r === 'ok' ? undefined : 'rate-limited';
    } catch {
      return 'rate-unavailable';
    }
  }

  /**
   * Sweeper of the denial throttle (security L3): one summary audit row per drained counter — `data.called` for a data
   * mount, `tool.denied` for `guling` — with `suppressed: n` and no call id. A failed write is retried by the caller.
   */
  async drainDenials(): Promise<number> {
    if (this.denialThrottle === undefined) return 0;
    // Counters with an `ack` stay pending in the store until their summary is written (re-review 5); others stay here.
    this.pendingSummaries.push(...(await this.denialThrottle.drain()));
    let n = 0;
    const left: typeof this.pendingSummaries = [];
    for (const r of this.pendingSummaries) {
      const after = { sessionId: r.sessionId, decision: 'deny', reason: r.reason, suppressed: r.suppressed, origin: 'personal-instance', ...(r.mount === 'guling' ? {} : { mountId: r.mount }) };
      try {
        await this.audit.record({ type: r.mount === 'guling' ? 'tool.denied' : 'data.called', tenantId: r.tenantId, actor: r.memberId, target: r.sessionId, after });
        n += r.suppressed;
      } catch {
        if (r.ack === undefined) left.push(r);
        continue;
      }
      await r.ack?.().catch((error: unknown) => this.log({ level: 'alert', event: 'denial-throttle.ack-failed', error: String(error).slice(0, 120) }));
    }
    if (left.length > 0) this.log({ level: 'alert', event: 'audit.summary-retry', pending: left.length });
    this.pendingSummaries = left;
    return n;
  }
  private pendingSummaries: Awaited<ReturnType<DenialThrottle['drain']>> = [];

  /** Spec 039 design 8: a personal instance session is judged at most L2 (min(purpose rule, L2)). */
  private personalCap(state: CallState, d: Decision): Decision {
    if (state.personal === undefined || rankOf(d.allowedLevel) <= rankOf(PERSONAL_MAX_LEVEL)) return d;
    this.log({ event: 'tool.level-capped', reason: 'personal-max-level', tenantId: state.ctx.tenantId });
    return { ...d, allowedLevel: PERSONAL_MAX_LEVEL };
  }

  /**
   * Spec 039 design 8 / AC8: before the PDP, a personal instance that should be domain-only but runs without the flag
   * (a data source or executable content appeared since it started) is refused high-level and identifying tools.
   * Any input that cannot be obtained counts as "domain-only required".
   */
  private async egressFlagStale(state: CallState, tool: ToolDescriptor): Promise<boolean> {
    if (state.personal === undefined || state.personal.domainOnly) return false;
    if (!staleFlagBlocks({ level: tool.level, identifiers: Object.keys(tool.identifiers ?? {}), handleParams: Object.keys(tool.handleParams ?? {}) })) return false;
    let required = true;
    try {
      const { involved } = this.dataProfileOf(state);
      // The instance's own fact (sticky since its last rebuild) or what the effective set holds now.
      const executable = state.personal.executableSinceRebuild || (await this.executable.executable(state.ctx.tenantId, state.ctx.memberId, state.ctx.spaceId, state.purpose as Purpose));
      required = domainOnlyRequired(involved, executable);
    } catch {
      required = true;
    }
    return required;
  }

  /** ADR-0044 "涉及患者数据" of the space as the bus sees it (reachable tools, their connectors, purpose levels). */
  private dataProfileOf(state: CallState): ReturnType<typeof involvesPatientData> {
    const allowed = new Set(Object.values(state.toolAllowlist).flat());
    const reachable = this.toolsFor(state).filter((t) => t.connector === null || allowed.has(t.name));
    const purposes = ACCESS_POLICY.purposes as Record<string, { maxLevel: string }>;
    return involvesPatientData({
      boundDataSources: [...new Set(reachable.map((t) => t.connector).filter((c): c is string => c !== null))],
      purposeMaxLevels: Object.values(purposes).map((p) => p.maxLevel as DataLevel),
      tools: reachable.map((t) => ({ level: t.level, identifiers: Object.keys(t.identifiers ?? {}), handleParams: Object.keys(t.handleParams ?? {}) })),
    });
  }

  /** `GET /internal/v1/spaces/{spaceId}/data-profile` (spec 039 design 8): the server asks only with executable content. */
  async spaceDataProfile(tenantId: string, spaceId: string): Promise<{ involvesPatientData: boolean; reasons: string[] }> {
    const raw = await this.configs.read(tenantId, spaceId);
    if (raw === undefined) throw new DomainError('not-found', '空间不存在');
    const config = spaceConfigOf(raw.raw);
    const state = { ctx: { tenantId, memberId: '', spaceId, sessionId: '', instanceId: '', parentSessionId: null }, toolAllowlist: config.toolAllowlist, pluginDrafts: null } as unknown as CallState;
    const r = this.dataProfileOf(state);
    return { involvesPatientData: r.involved, reasons: r.reasons };
  }

  /** Spec 027 AC17: a statistical connector's tool in this instance (non-statistical tools are always allowed here). */
  private statisticalAllows(state: CallState, tool: ToolDescriptor): boolean {
    return tool.statistical !== true || statisticalAllowed({ instanceClass: state.instanceClass, trial: state.trial, evaluation: state.evaluation });
  }

  /** Platform tools (connector null) are not governed by the allowlist, so not by a preset either. */
  private presetAllows(state: CallState, tool: ToolDescriptor): boolean {
    // A bound draft plugin is the point of the trial: a draft preset does not narrow it away.
    return state.presetTools === null || tool.connector === null || tool.plugin?.trial === true || state.presetTools.includes(tool.name);
  }

  /** Operator catalog ∪ the session's plugin entries (spec 038 design 5); a name clash keeps the operator entry. */
  private toolsFor(state: CallState): ToolDescriptor[] {
    const all = this.toolsForUnfiltered(state);
    return state.authoring === undefined ? all : all.filter((t) => authoringToolAllowed(state.authoring!.allowlist, t));
  }

  private toolsForUnfiltered(state: CallState): ToolDescriptor[] {
    const base = this.catalog.list();
    if (this.plugins === undefined) return base;
    const names = new Set(base.map((t) => t.name));
    const entries = this.plugins.entries({ tenantId: state.ctx.tenantId, spaceId: state.ctx.spaceId, pluginDrafts: state.pluginDrafts }).filter((t) => !names.has(t.name));
    // Security review L2: a bound draft shadows the published version of the same plugin (never two entries per name).
    const drafts = new Set(entries.filter((t) => t.plugin?.trial === true).map((t) => t.name));
    return [...base, ...entries.filter((t) => t.plugin?.trial === true || !drafts.has(t.name))];
  }

  private toolFor(state: CallState, name: string): ToolDescriptor | undefined {
    const t = this.toolForUnfiltered(state, name);
    // Spec 043 AC4: re-judged on every call against the tool's current declaration.
    if (t !== undefined && state.authoring !== undefined && !authoringToolAllowed(state.authoring.allowlist, t, true)) return undefined;
    return t;
  }

  private toolForUnfiltered(state: CallState, name: string): ToolDescriptor | undefined {
    const base = this.catalog.get(name);
    if (base !== undefined || this.plugins === undefined) return base;
    const matching = this.plugins.entries({ tenantId: state.ctx.tenantId, spaceId: state.ctx.spaceId, pluginDrafts: state.pluginDrafts }).filter((t) => t.name === name);
    return matching.find((t) => t.plugin?.trial === true) ?? matching[0];
  }

  /** `tool.write-skipped-trial` (tool, category, decision; never arguments), then the fixed answer. Audit failure refuses. */
  private async skipTrialWrite(state: CallState, tool: ToolDescriptor, d: Decision): Promise<ToolCallResult> {
    const ctx = state.ctx;
    try {
      await this.audit.record({ type: 'tool.write-skipped-trial', tenantId: ctx.tenantId, actor: ctx.memberId, target: ctx.sessionId, after: { sessionId: ctx.sessionId, tool: tool.name, kind: tool.kind, decision: d.decision, trial: true } });
    } catch {
      return fail('服务暂不可用');
    }
    this.emit(ctx, { tool: tool.name, decision: 'deny', reason: TRIAL_WRITE_SKIPPED_TEXT, pdpDecision: d.decision });
    return { isError: false, text: TRIAL_WRITE_SKIPPED_TEXT };
  }

  /** Decision known before any action: audit first (fail closed), then answer. */
  private async denied(ctx: CredentialContext, tool: string, reason: string, basis?: AuditBasis, pdpDecision?: DecisionKind): Promise<ToolCallResult> {
    const payload: PepDecisionPayload = { tool, decision: 'deny', reason, ...(pdpDecision !== undefined ? { pdpDecision } : {}) };
    try {
      await this.record(ctx, payload, [], basis);
    } catch {
      return fail('服务暂不可用');
    }
    this.emit(ctx, payload);
    return fail(reason);
  }

  /**
   * Audit first, then the server (idempotent on the pre-generated approval id, one retry). When the server cannot
   * be reached the call is denied, audited again, and the possibly created to-do is withdrawn.
   */
  private async viaServer(ctx: CredentialContext, tool: string, decision: DecisionKind, reason: string, send: (approvalId: string) => Promise<void>, basis?: AuditBasis): Promise<{ approvalId: string } | ToolCallResult> {
    const approvalId = crypto.randomUUID();
    try {
      await this.record(ctx, { tool, decision, reason, approvalId }, [], basis);
    } catch {
      return fail('服务暂不可用');
    }
    try {
      await send(approvalId).catch(async (error: unknown) => {
        if (error instanceof GatewayRefusal) throw error;
        await send(approvalId); // one retry with the same idempotency key
      });
    } catch (error) {
      const refusal = error instanceof GatewayRefusal ? error : undefined;
      const text = refusal === undefined ? '服务暂不可用' : refusal.status === 400 ? '参数不正确' : refusal.status === 429 ? refusal.message : '身份校验失败';
      await this.recordQuietly(ctx, { tool, decision: 'deny', reason: text, approvalId }, basis);
      if (refusal === undefined) await this.approvals.withdraw(ctx.tenantId, approvalId).catch(() => this.log({ level: 'alert', event: 'approval.withdraw-failed', tenantId: ctx.tenantId, approvalId }));
      return fail(text);
    }
    this.emit(ctx, { tool, decision, reason, approvalId });
    return { approvalId };
  }

  private async askUser(ctx: CredentialContext, args: Record<string, unknown>): Promise<ToolCallResult> {
    const question = typeof args.question === 'string' ? args.question : '';
    const options = Array.isArray(args.options) ? args.options.filter((o): o is string => typeof o === 'string') : undefined;
    const r = await this.viaServer(ctx, 'ask_user', 'allow', '平台内置工具', (id) => this.approvals.ask(id, ctx, { question, ...(options ? { options } : {}) }));
    if ('isError' in r) return r;
    return { isError: false, text: `问题已发送给用户（待办 ${shortId(r.approvalId)}）。回答会作为新消息发给你；在此之前不要假设答案，可以先结束本轮。` };
  }

  private async toApproval(state: CallState, tool: ToolDescriptor, args: Record<string, unknown>, d: Decision): Promise<ToolCallResult> {
    // An invalid handle creates no to-do; the to-do keeps the handle form (resolved again at execution).
    const basis = this.basisOf(state, d);
    try {
      await this.resolveHandles(state, tool, args);
    } catch (error) {
      return this.denied(state.ctx, tool.name, this.handleRefusal(error), basis);
    }
    const r = await this.viaServer(
      state.ctx,
      tool.name,
      'needs_approval',
      d.reason,
      (id) => this.approvals.requestWrite(id, state.ctx, { connector: tool.connector!, tool: tool.tool, title: tool.title, args }),
      basis,
    );
    if ('isError' in r) return r;
    return {
      isError: false,
      text: `已提交审批（待办 ${shortId(r.approvalId)}）：用户同意后才会执行，执行结果会作为新消息发给你；在此之前不要假设已执行，可以先结束本轮。`,
      structured: { status: 'pending_approval', approvalId: r.approvalId },
    };
  }

  /** Result text for the kernel: only from the redacted structured result when there is one (spec 010 AC3). */
  /**
   * Result for the kernel (spec 010 AC3, spec 011, spec 012 AC2/AC5): identifiers become handles in the same pass as
   * field redaction and are written before anything is returned; nothing with identifiers leaves unstructured.
   */
  private async shape(state: CallState, tool: ToolDescriptor, d: Decision, connectorResult: ConnectorResult, resolved: Map<string, string>, disclosure?: Disclosure): Promise<Shaped> {
    // Spec 024 AC7: markers only come from the data plane — U+27E6 / U+27E7 in any connector string become [ / ] (every session).
    const result: ConnectorResult = { ...connectorResult, text: neutraliseMarkers(String(connectorResult.text ?? '')), ...(connectorResult.structured === undefined ? {} : { structured: neutraliseValue(connectorResult.structured) }) };
    const ex = state.executor;
    let text: string;
    let redacted = 0;
    let injection: InjectionHit[] = [];
    let registration: DisclosureWrite | undefined;
    const staged = this.executorLeaf(state, d);
    const leaf = staged?.leaf;
    if (result.isError === true) {
      // Connector error text is free text: never shown when it may carry identifiers (the tool declares identifiers or
      // handle parameters, or a handle was resolved). Spec 024: an executor's L3 tool error text could carry unmarked L3.
      if (declaresIds(tool) || Object.keys(tool.handleParams ?? {}).length > 0 || resolved.size > 0 || (ex !== undefined && tool.level === 'L3')) text = HIDDEN_ERROR;
      else text = DATA_LEVELS.indexOf(tool.level) <= DATA_LEVELS.indexOf(d.allowedLevel) ? result.text.slice(0, 200) : '工具返回错误（详情超出可见级别，未展示）';
    } else if (result.structured !== undefined) {
      // Spec 023 AC2: with a disclosure basis (a read that resolved no input handle), the handles minted here and present in
      // the final value are registered with the mappings; both are written only after every check below has passed.
      const collector = this.handles === undefined ? undefined : await this.handles.collector(state.ctx.tenantId, tool.connector!, disclosure);
      const r = redact(result.structured, tool, d.allowedLevel, collector ? (type, raw) => collector.handle(type, raw) : undefined, leaf);
      if (collector !== undefined && collector.size > MAX_HANDLES) return { refused: '结果中的标识过多' };
      if (this.handles?.echoes(r.value, resolved)) return this.echoRefusal(state, tool);
      // Spec 014: injection check on the structured value, before serialisation (escapes would hide matches);
      // the size is bounded first so the check never runs over an unbounded input.
      if (JSON.stringify(r.value).length > MAX_INSPECTED) return { refused: '结果过大' };
      const g = await this.guard.inspect(r.value, { tenantId: state.ctx.tenantId, spaceId: state.ctx.spaceId, instanceId: state.ctx.instanceId });
      if (g.tooLarge === true) return { refused: '结果过大' };
      if (collector !== undefined) {
        try {
          // What the session receives is the truncated text (read): only handles present in it are disclosed.
          registration = await collector.flush(handlesIn(truncate(JSON.stringify(g.value))));
        } catch (error) {
          // Collisions are alerted by the collector; a store failure is logged here (no values, no row data).
          if (!String(error).includes('collision')) this.log({ level: 'alert', event: 'handle.store-failed', tenantId: state.ctx.tenantId, tool: tool.name });
          return { refused: '服务暂不可用' };
        }
      }
      text = JSON.stringify(g.value);
      injection = g.hits;
      redacted = r.redacted;
    } else if (declaresIds(tool) || d.decision === 'redact' || (ex !== undefined && tool.level === 'L3')) {
      // Spec 024 AC7: unstructured L3 text cannot be marked — never handed to an executor.
      return { refused: '结果无法按字段裁剪' };
    } else {
      if (this.handles?.echoes(result.text, resolved)) return this.echoRefusal(state, tool);
      text = result.text;
    }
    if (result.structured === undefined || result.isError === true) {
      if (text.length > MAX_INSPECTED) return { refused: '结果过大' };
      const g = await this.guard.inspect(text, { tenantId: state.ctx.tenantId, spaceId: state.ctx.spaceId, instanceId: state.ctx.instanceId });
      text = String(g.value);
      injection = g.hits;
    }
    if (injection.length > 0) this.log({ level: 'warn', event: 'input.injection', tenantId: state.ctx.tenantId, tool: tool.name, rules: injection.map((h) => h.rule) });
    // Ledger values over the cap were redacted by the hook: counted like any other redaction (AC7 台账上限).
    return { text, redacted, injection, ...(registration === undefined ? {} : { disclosure: registration }), ...(staged === undefined ? {} : { batch: staged.batch, l3: staged.l3() }) };
  }

  /**
   * Spec 024 AC7 (connectors) and AC27 (data plugins): an executor's visible leaves — L3 values marked and staged for the
   * ledger (redacted once it is full), values at or below the parent's maxLevel staged as releasable for mode C.
   */
  private executorLeaf(state: CallState, d: Decision): { batch: LedgerBatch; leaf: LeafHook; l3: () => number } | undefined {
    const ex = state.executor;
    if (ex === undefined) return undefined;
    const batch: LedgerBatch = { l3: [], releasable: [], resultBytes: 0 };
    let l3 = 0;
    const purposes = ACCESS_POLICY.purposes as Record<string, { maxLevel: string }>;
    const parentMax = rankOf(Object.hasOwn(purposes, state.purpose) ? purposes[state.purpose]!.maxLevel : 'L0');
    const leaf: LeafHook = (node, level, key, isHandle) => {
      if (isHandle) {
        if (key !== null) batch.releasable.push([key, String(node)]);
        return node;
      }
      if (level === 'L3') {
        const v = String(node);
        if (d.allowedLevel !== 'L3' || !this.executors!.ledger.fits(state.ctx.tenantId, ex.id, v, batch)) return undefined;
        batch.l3.push(v);
        l3++;
        return markL3(v);
      }
      if (rankOf(level) <= parentMax && key !== null) batch.releasable.push([key, String(node)]);
      return node;
    };
    return { batch, leaf, l3: () => l3 };
  }

  /** The connector echoed a resolved original: a contract breach or a probe. Refuse the whole result and alert. */
  private echoRefusal(state: CallState, tool: ToolDescriptor): Shaped {
    this.log({ level: 'alert', event: 'handle.echo', tenantId: state.ctx.tenantId, tool: tool.name });
    return { refused: '结果无法按字段裁剪' };
  }

  /**
   * A failed registration does not withdraw the delivered result (its audit row exists): the handle simply cannot be
   * revealed (fail closed for reveal). Alerted without values.
   */
  private async discloseQuietly(tenantId: string, tool: string, write: DisclosureWrite | undefined): Promise<void> {
    if (write === undefined || this.handles === undefined) return;
    await this.handles.disclose(tenantId, write).catch(() => this.log({ level: 'alert', event: 'handle.disclosure-failed', tenantId, tool, count: write.handles.length }));
  }

  /** Spec 023 AC2 / AC15: the disclosure basis of a read (scope from the decision; break-glass only when it raised the scope). */
  private disclosureOf(state: CallState, tool: ToolDescriptor, name: string, d: Decision, args: Record<string, unknown>): Disclosure {
    return {
      sessionId: state.ctx.sessionId,
      tool: name,
      scope: d.scope,
      identifyingArgs: identifyingArgsOf(tool, args),
      ...(state.grantId !== null ? { grantId: state.grantId } : {}),
      ...(d.scopeRaised && state.breakGlassId !== null ? { breakGlassId: state.breakGlassId } : {}),
    };
  }

  /** Spec 012 AC4/AC8: handles in declared parameters → originals; anything doubtful refuses. */
  private async resolveHandles(state: CallState, tool: ToolDescriptor, args: Record<string, unknown>): Promise<{ args: Record<string, unknown>; resolved: Map<string, string> }> {
    if (this.handles === undefined) {
      const carries = Object.keys(tool.handleParams ?? {}).some((p) => typeof args[p] === 'string' && HANDLE_PATTERN.test(args[p]));
      if (carries) throw new DomainError('forbidden', '句柄无效');
      return { args, resolved: new Map() };
    }
    return this.handles.resolveArgs(state.ctx.tenantId, tool.connector!, tool.handleParams, args);
  }

  private handleRefusal(error: unknown): string {
    return error instanceof DomainError && error.code === 'forbidden' ? error.message : '服务暂不可用';
  }


  /** The scope comes from the decision only (spec 017 AC5); the purpose was accepted by the PDP. */
  private claimsOf(state: CallState, tool: ToolDescriptor, d: Decision, approvalId?: string): ConnectorClaims {
    const c = state.ctx;
    return { tenantId: c.tenantId, spaceId: c.spaceId, memberId: c.memberId, sessionId: c.sessionId, purpose: state.purpose as Purpose, scope: d.scope, tool: tool.name, level: d.allowedLevel, ...(approvalId ? { approvalId } : {}) };
  }

  private async read(state: CallState, tool: ToolDescriptor, args: Record<string, unknown>, d: Decision): Promise<ToolCallResult> {
    // Spec 027 AC10: connector reads audit the token's level and the catalog revision.
    const basis: AuditBasis = { ...this.basisOf(state, d), level: d.allowedLevel, ...(tool.revision === undefined ? {} : { revision: tool.revision }), ...(state.executor === undefined ? {} : this.executorAudit(state, d)) };
    // Spec 024 AC7 "参数核对": an argument carrying a value this executor saw as L3 only goes to an in-domain connector.
    if (state.executor !== undefined) {
      const entry = this.executors?.ledger.get(state.ctx.tenantId, state.executor.id);
      if (entry !== undefined && argsCarryLedgerValue(args, entry.l3)) {
        if (tool.connectorInDomain !== true) return this.denied(state.ctx, tool.name, EXECUTOR_TEXT.args, basis);
        basis.l3Args = true;
      }
    }
    let call: { args: Record<string, unknown>; resolved: Map<string, string> };
    try {
      call = await this.resolveHandles(state, tool, args);
    } catch (error) {
      return this.denied(state.ctx, tool.name, this.handleRefusal(error), basis);
    }
    if (tool.statistical === true) {
      const refused = await this.dailyBudget(state, tool);
      if (refused !== undefined) return this.statisticalDenied(state, tool, refused.code, refused.text, basis);
    }
    let result: ConnectorResult;
    try {
      result = await this.connectors.call(tool.connector!, tool.tool, call.args, this.claimsOf(state, tool, d), tool);
    } catch (error) {
      return this.denied(state.ctx, tool.name, error instanceof ToolCallRefusal ? error.text : '工具暂不可用', basis);
    }
    if (typeof result.errorCode === 'string' && CONNECTOR_ERROR_CODE.test(result.errorCode)) basis.connectorError = result.errorCode;
    if (result.sourceRole !== undefined && typeof result.sourceRole === 'string' && result.sourceRole.length <= 8) basis.sourceRole = result.sourceRole;
    // Security review M1: a statistical connector's error text never passes; the bus's fixed text for the code replaces it.
    if (tool.statistical === true && result.isError === true) result = { ...result, text: statisticalErrorText(basis.connectorError) };
    const review = await this.statisticalReview(state, tool, d, result, call.args, basis);
    if (review !== undefined) return review;
    let shaped: Shaped;
    try {
      // Spec 023 AC2 (security review H1 residual, strict): a call that resolved any input handle registers no disclosure.
      shaped = await this.shape(state, tool, d, result, call.resolved, call.resolved.size === 0 ? this.disclosureOf(state, tool, tool.tool, d, args) : undefined);
    } catch (error) {
      // Spec 014 AC6: the check itself failed — nothing unchecked reaches the model. Logged without any text.
      this.log({ level: 'warn', event: 'input.check-failed', tenantId: state.ctx.tenantId, tool: tool.name, error: error instanceof Error ? error.name : 'unknown' });
      return this.denied(state.ctx, tool.name, '服务暂不可用', basis);
    }
    // Refused before anything is returned (the read had no side effect): audited as a deny.
    if ('refused' in shaped) return this.denied(state.ctx, tool.name, shaped.refused, basis);
    const payload: PepDecisionPayload = { tool: tool.name, decision: d.decision, reason: d.reason, ...(shaped.redacted > 0 ? { redacted: shaped.redacted } : {}), ...(d.scopeRaised ? { breakGlass: true as const } : {}) };
    const out = truncate(shaped.text);
    // Audit after the (side-effect-free) read; when it fails the result is discarded (fail closed).
    try {
      if (state.executor !== undefined && (shaped.l3 ?? 0) > 0) {
        // Spec 024 AC7 (H1): the first L3 served sets l3_served_at / ledger_epoch in the same transaction as the audit row,
        // re-checking `running`; no row or another epoch voids the result (the staged ledger values are never committed).
        const ex = state.executor;
        const x = this.executors!;
        await this.tx.inTenant(state.ctx.tenantId, async () => {
          const stored = await x.ledgerStore.markServed(state.ctx.tenantId, ex.id, x.epoch);
          if (stored !== x.epoch) throw new Error('executor not running or epoch mismatch');
          await this.record(state.ctx, payload, shaped.injection, { ...basis, l3: true });
        });
      } else {
        await this.record(state.ctx, payload, shaped.injection, basis);
      }
    } catch {
      return fail('服务暂不可用');
    }
    if (state.executor !== undefined && shaped.batch !== undefined) this.executors!.ledger.commit(state.ctx.tenantId, state.executor.id, { ...shaped.batch, resultBytes: Buffer.byteLength(out, 'utf8') });
    // Spec 023 (security review L1): the disclosure is registered only after the audit row has been written.
    await this.discloseQuietly(state.ctx.tenantId, tool.name, shaped.disclosure);
    this.emit(state.ctx, payload);
    if (tool.statistical === true) this.observed(state, tool, result.errorCode ?? (result.isError === true ? 'error' : 'ok'), basis);
    return { isError: result.isError === true, text: out };
  }

  /** Spec 027 AC9: the daily caps (one counting statement before the connector); a counting failure refuses. */
  private async dailyBudget(state: CallState, tool: ToolDescriptor): Promise<{ code: string; text: string } | undefined> {
    if (this.usage === undefined) return { code: 'usage-unavailable', text: REASON.unavailable };
    const key = `${state.ctx.tenantId}|${tool.connector}|${state.ctx.memberId}`;
    if (tool.aggregate !== undefined && this.lostNarrow.has(key)) {
      // Retry the lost narrow count first; until it is written the member's aggregates stay paused (fail closed).
      try {
        await this.usage.narrow(state.ctx.tenantId, tool.connector!, state.ctx.memberId);
        this.lostNarrow.delete(key);
      } catch {
        return { code: 'paused-daily', text: DAILY_PAUSED_TEXT };
      }
    }
    // The set is full, or a lost count could not even be recorded: refuse every aggregate (fail closed, never evict).
    if (tool.aggregate !== undefined && (this.lostNarrowOverflow || this.lostNarrow.size >= this.lostNarrowCap)) return { code: 'paused-daily', text: DAILY_PAUSED_TEXT };
    try {
      return dailyRefusal(await this.usage.count(state.ctx.tenantId, tool.connector!, state.ctx.memberId), tool.aggregate !== undefined);
    } catch {
      this.log({ level: 'alert', event: 'pep.usage-unavailable', tenantId: state.ctx.tenantId, connector: tool.connector });
      return { code: 'usage-unavailable', text: REASON.unavailable };
    }
  }

  /**
   * Spec 027 AC6 / AC8 / AC9, after the connector call and before redaction: narrow answers are counted; a statistical
   * connector's successful result must name its source role within max(L1, level); an aggregate result must pass the
   * grid review. A refusal is returned (and audited); undefined lets the result through.
   */
  private async statisticalReview(state: CallState, tool: ToolDescriptor, d: Decision, result: ConnectorResult, args: Record<string, unknown>, basis: AuditBasis): Promise<ToolCallResult | undefined> {
    if (tool.statistical === true && result.errorCode === `${tool.connector}-narrow`) {
      await this.usage?.narrow(state.ctx.tenantId, tool.connector!, state.ctx.memberId).catch(() => {
        const key = `${state.ctx.tenantId}|${tool.connector}|${state.ctx.memberId}`;
        if (this.lostNarrow.has(key) || this.lostNarrow.size < this.lostNarrowCap) this.lostNarrow.add(key);
        // Not recordable (a concurrent call while full): from now on, until a restart, every aggregate call refuses.
        else this.lostNarrowOverflow = true;
        if (this.lostNarrowOverflow || this.lostNarrow.size >= this.lostNarrowCap) this.log({ level: 'alert', event: 'pep.narrow-pause-full', tenantId: state.ctx.tenantId, connector: tool.connector });
        this.log({ level: 'alert', event: 'pep.usage-unavailable', tenantId: state.ctx.tenantId, connector: tool.connector });
      });
    }
    if (result.isError === true) return undefined;
    if (tool.statistical === true && sourceRoleProblem(result.sourceRole, d.allowedLevel) !== undefined) {
      this.log({ level: 'alert', event: 'lake.source-role-invalid', tenantId: state.ctx.tenantId, connector: tool.connector, tool: tool.name });
      return this.statisticalDenied(state, tool, 'source-role-invalid', REASON.unavailable, basis);
    }
    if (tool.aggregate !== undefined) {
      const check = checkAggregate(result.structured, tool.aggregate, args);
      if (!check.ok) {
        this.log({ level: 'alert', event: 'pep.aggregate-violation', tenantId: state.ctx.tenantId, connector: tool.connector, tool: tool.name, problem: check.problem });
        basis.aggregate = { violation: true };
        return this.statisticalDenied(state, tool, 'aggregate-violation', AGGREGATE_REASON, basis);
      }
      basis.aggregate = { cells: check.cells, nullCells: check.nullCells };
    }
    return undefined;
  }

  private statisticalDenied(state: CallState, tool: ToolDescriptor, outcome: string, text: string, basis: AuditBasis): Promise<ToolCallResult> {
    if (tool.statistical === true) this.observed(state, tool, outcome, basis);
    return this.denied(state.ctx, tool.name, text, basis);
  }

  private observed(state: CallState, tool: ToolDescriptor, outcome: string, basis: AuditBasis): void {
    if (this.observe === undefined) return;
    const a = basis.aggregate;
    try {
      this.observe({ tenantId: state.ctx.tenantId, memberId: state.ctx.memberId, connector: tool.connector!, tool: tool.name, outcome, ...(a !== undefined && 'nullCells' in a ? { nullCells: a.nullCells } : {}) });
    } catch {
      // Telemetry never changes a result.
    }
  }

  // ── Data gateway (spec 044 design 2.7) ────────────────────────────────────────────────────────────────────────

  /**
   * The confirmed catalog of this credential's mount (cached by mount, archive and generation, security L4). Security
   * review M1: during a drain two versions share one mount id (install, server) — the key carries the archive hash, and
   * only tools of the mount's own archive are used.
   */
  private async dataCatalog(hash: string, mountId: string, m: DataMountContext): Promise<DataToolDescriptor[]> {
    const key = `${mountId}:${m.archiveSha256}`;
    const cached = this.dataCatalogs.get(key);
    const c = cached !== undefined && cached.generation === m.generation ? cached : await this.data!.mounts.catalog(hash, mountId, m);
    if (c !== cached) {
      if (this.dataCatalogs.size > 2000) this.dataCatalogs.clear();
      this.dataCatalogs.set(key, c);
    }
    return c.tools.filter((t) => t.data.archiveSha256 === m.archiveSha256 && t.data.mountId === mountId);
  }

  private async reportDataLeak(tenantId: string, hash: string, mountId: string): Promise<void> {
    const ok = await this.data!.mounts.reportLeak?.(hash, mountId).catch(() => false);
    if (ok !== true) this.log({ level: 'alert', event: 'data.credential-leak-report-failed', tenantId });
  }

  /** Catalog ∩ what the running server lists now with the same signature (design 2.7 step 4). */
  private async liveDataTools(hash: string, mountId: string, m: DataMountContext): Promise<DataToolDescriptor[]> {
    if (m.sandboxKey === null || m.runnerId === null) return [];
    const tools = await this.dataCatalog(hash, mountId, m);
    const live = await this.data!.invoker.toolsLive({ tenantId: m.tenantId, installId: m.installId, sandboxKey: m.sandboxKey, runnerId: m.runnerId });
    const sig = new Map(live.filter((t) => !t.tooLarge).map((t) => [t.name, t.signatureSha256]));
    // Spec 022 AC13 / review L8: the model is served only the definition the confirmed signature covers — a stored
    // definition that no longer hashes to it (or a live one that differs) withholds the tool.
    const hashFn = this.data!.toolHash ?? INTL.hash;
    return tools.filter((t) => t.data.signature !== undefined && sig.get(t.tool) === t.data.signature && toolSignature(t.data.observed, hashFn) === t.data.signature);
  }

  /** `tools/list` of a data mount: confirmed, signature-matching tools the caller's roles, purpose and preset allow. */
  async visibleDataTools(instanceId: string, credential: string | undefined, mountId: string): Promise<{ name: string; description?: string; inputSchema?: unknown }[]> {
    if (this.data === undefined || !MOUNT_ID.test(mountId)) return [];
    const r = await this.resolve(credential, instanceId);
    // Spec 024 AC26: personal-instance sessions and executor sessions (on the production listener) have data mounts.
    if (r === undefined || r.invalid || r.mismatch || (r.state?.personal === undefined && r.state?.executor === undefined) || r.state.authoring !== undefined) return [];
    try {
      // resolve() accepted the credential, so its suite-accepted storage hash exists (spec 021 AC11).
      const hash = this.credentials.hashOf(credential)!;
      const m = await this.data.mounts.mount(hash, mountId);
      if (m === undefined || m.refusal !== null || m.instanceId !== instanceId) return [];
      const state = r.state;
      const roles = effectiveRoles(m.ceilingRoles, m.roles);
      return (await this.liveDataTools(hash, mountId, m))
        .filter((t) => dataPreChecks(t, { effectiveRoles: roles, callerRoles: state.spaceRoles, purpose: state.purpose, ...this.levelArg(state, t) }) === undefined)
        .filter((t) => {
          const d = this.personalCap(state, this.decideFor({ ...state, toolAllowlist: dataAllowlist(state.toolAllowlist, state.spaceRoles, t) }, t, undefined));
          return d.decision !== 'deny' && dataPostChecks(t, d, state.presetTools) === undefined;
        })
        .map((t) => ({ name: t.tool, ...(t.data.observed.description === undefined ? {} : { description: t.data.observed.description }), inputSchema: t.data.observed.inputSchema ?? { type: 'object' } }));
    } catch {
      return [];
    }
  }

  /** `data.called` (and the timeline decision); audit first, fail closed. Denials of a storm are counted, not audited. */
  private async dataDenied(ctx: CredentialContext, state: CallState | undefined, base: Record<string, unknown>, code: DataRefusalCode, d?: Decision): Promise<ToolCallResult> {
    const text = code === 'pdp' ? (d?.reason ?? '服务暂不可用') : DATA_REFUSAL_TEXT[code];
    if (await this.throttled(ctx, code, String(base.mountId ?? 'data'))) return fail(text);
    try {
      await this.audit.record({ type: 'data.called', tenantId: ctx.tenantId, actor: ctx.memberId, target: ctx.sessionId, after: { ...base, decision: 'deny', reason: code === 'pdp' ? (d?.reason ?? 'pdp') : code, ...(d === undefined ? {} : { allowedLevel: d.allowedLevel, scope: d.scope, policy: d.policy }), ...this.personalAudit(state) } });
    } catch {
      return fail('服务暂不可用');
    }
    if (typeof base.server === 'string' && typeof base.tool === 'string') this.emit(ctx, { tool: base.tool, server: base.server, decision: 'deny', reason: text });
    return fail(text);
  }

  /** One data mount `tools/call` through the data gateway (design 2.7 steps 1–10). */
  /**
   * Spec 044 AC11 / NFR-SEC-008 item 8: a data mount `tools/call` the transport turn gate already refused outside the turn
   * is audited like the gateway's own `outside-turn` refusal (first per window, the rest counted). Nothing is called; an
   * unknown credential or a non-personal context audits nothing here (the transport logged it).
   */
  async auditDataOutsideTurn(instanceId: string, credential: string | undefined, mountId: string, toolName: string): Promise<void> {
    const r = await this.resolve(credential, instanceId);
    if (r === undefined || r.invalid || r.mismatch !== undefined || r.state?.personal === undefined) return;
    const tool = DATA_TOOL_NAME.test(toolName) ? toolName : '<invalid>';
    const base: Record<string, unknown> = { callId: null, sessionId: r.ctx.sessionId, instanceId, spaceId: r.ctx.spaceId, memberId: r.ctx.memberId, purpose: r.state.purpose, tool, ...(MOUNT_ID.test(mountId) ? { mountId } : {}) };
    if (this.data !== undefined && MOUNT_ID.test(mountId)) {
      const m = await this.data.mounts.mount(this.credentials.hashOf(credential)!, mountId).catch(() => undefined);
      if (m !== undefined && m.instanceId === instanceId) Object.assign(base, { installId: m.installId, entryId: m.entryId, archiveSha256: m.archiveSha256, server: m.server, versionId: m.versionId });
    }
    await this.dataDenied(r.ctx, r.state, base, 'outside-turn');
  }

  async callData(instanceId: string, credential: string | undefined, mountId: string, toolName: string, args: Record<string, unknown>): Promise<ToolCallResult> {
    const started = Date.now();
    const r = await this.resolve(credential, instanceId);
    if (r === undefined) return fail('身份校验失败');
    const ctx = r.ctx;
    const tool = DATA_TOOL_NAME.test(toolName) ? toolName : '<invalid>';
    const base: Record<string, unknown> = { callId: null, sessionId: ctx.sessionId, instanceId, spaceId: ctx.spaceId, memberId: ctx.memberId, purpose: r.state?.purpose ?? null, tool, ...(MOUNT_ID.test(mountId) ? { mountId } : {}) };
    if (r.invalid || r.mismatch !== undefined || r.state === undefined) return this.dataDenied(ctx, r.state, base, 'tool-not-found');
    const state = r.state;
    if (state.authoring !== undefined) return this.dataDenied(ctx, state, base, 'data-not-in-authoring');
    // Spec 057 P0-3: an activity summary session calls no data tool.
    if (await this.toolFree(ctx)) return this.dataDenied(ctx, state, base, 'tool-not-found');
    const ex = state.executor;
    if ((state.personal === undefined && ex === undefined) || this.data === undefined || !MOUNT_ID.test(mountId)) return this.dataDenied(ctx, state, base, 'tool-not-found');
    if (ex !== undefined) Object.assign(base, { origin: 'executor', parentSessionId: ctx.parentSessionId, executorId: ex.id });
    const hash = this.credentials.hashOf(credential)!;
    let m: DataMountContext | undefined;
    try {
      m = await this.data.mounts.mount(hash, mountId);
    } catch {
      return this.dataDenied(ctx, state, base, 'data-plugin-unavailable');
    }
    if (m === undefined || m.instanceId !== instanceId) return this.dataDenied(ctx, state, base, 'data-mount-not-found');
    Object.assign(base, { installId: m.installId, entryId: m.entryId, archiveSha256: m.archiveSha256, server: m.server, versionId: m.versionId });
    if (m.refusal !== null) return this.dataDenied(ctx, state, base, m.refusal);
    if (state.personal !== undefined && !state.personal.turnActive) return this.dataDenied(ctx, state, base, 'outside-turn');
    // Spec 024 AC7 (H1) / AC3, the first executor step: the ledger epoch and the fetch limit.
    if (ex !== undefined) {
      const block = await this.executorBlock(state);
      if (block !== undefined) return this.dataDenied(ctx, state, base, block);
    }
    const limited = await this.rateLimit(state);
    if (limited !== undefined) return this.dataDenied(ctx, state, base, limited);
    let tools: DataToolDescriptor[];
    try {
      tools = await this.liveDataTools(hash, mountId, m);
    } catch (error) {
      if (error instanceof DataInvokerError && error.code === 'credential-leak') await this.reportDataLeak(ctx.tenantId, hash, mountId);
      return this.dataDenied(ctx, state, base, 'data-plugin-unavailable');
    }
    const t = tools.find((x) => x.tool === toolName);
    if (t === undefined) return this.dataDenied(ctx, state, base, 'tool-not-found');
    Object.assign(base, { level: t.level });
    if (await this.egressFlagStale(state, t)) return this.dataDenied(ctx, state, base, 'egress-flag-stale');
    const pre = dataPreChecks(t, { effectiveRoles: effectiveRoles(m.ceilingRoles, m.roles), callerRoles: state.spaceRoles, purpose: state.purpose, ...this.levelArg(state, t) });
    if (pre !== undefined) return this.dataDenied(ctx, state, base, pre);
    const d = this.personalCap(state, this.decideFor({ ...state, toolAllowlist: dataAllowlist(state.toolAllowlist, state.spaceRoles, t) }, t, args));
    if (d.decision === 'deny' || d.decision === 'needs_approval') return this.dataDenied(ctx, state, base, 'pdp', d);
    const post = dataPostChecks(t, d, state.presetTools);
    if (post !== undefined) return this.dataDenied(ctx, state, base, post, d);
    // Security review L2: an accepted `claims` tool without a claims signer would reach the source unscoped — refused.
    if (t.data.scopeSupport === 'claims' && t.data.claimsAccepted && this.data.claims === undefined) return this.dataDenied(ctx, state, base, 'scope-unsupported', d);
    // AC13 (REQ-DP-004): a declared handle parameter must carry a handle; a raw identifier there is refused.
    if (Object.keys(t.handleParams ?? {}).some((p) => Object.hasOwn(args, p) && !(typeof args[p] === 'string' && HANDLE_PATTERN.test(args[p])))) return this.dataDenied(ctx, state, base, 'bad-handle', d);
    // Spec 024 AC27: a value this executor saw as L3 may go to a data plugin (an in-domain connector), audited as l3Args.
    if (ex !== undefined) {
      const entry = this.executors?.ledger.get(ctx.tenantId, ex.id);
      if (entry !== undefined && argsCarryLedgerValue(args, entry.l3)) Object.assign(base, { l3Args: true });
    }
    let call: { args: Record<string, unknown>; resolved: Map<string, string> };
    try {
      call = await this.resolveHandles(state, t, args);
    } catch {
      return this.dataDenied(ctx, state, base, 'bad-handle', d);
    }
    // Coordinator decision 6: the intent row before the runner is called; its failure refuses the call.
    const callId = crypto.randomUUID();
    Object.assign(base, { callId });
    try {
      await this.audit.record({ type: 'data.calling', tenantId: ctx.tenantId, actor: ctx.memberId, target: ctx.sessionId, after: { callId, memberId: ctx.memberId, instanceId, spaceId: ctx.spaceId, purpose: state.purpose, sessionId: ctx.sessionId, installId: m.installId, archiveSha256: m.archiveSha256, server: m.server, tool: t.tool, decision: d.decision, level: t.level, scope: d.scope, ...this.personalAudit(state) } });
    } catch {
      return fail('服务暂不可用');
    }
    const claims = t.data.claimsAccepted && t.data.scopeSupport === 'claims'
      ? this.data.claims!({ aud: m.installId, tenantId: ctx.tenantId, memberId: ctx.memberId, spaceId: ctx.spaceId, purpose: state.purpose, scope: d.scope, sessionId: ctx.sessionId, callId })
      : undefined;
    let raw: Awaited<ReturnType<DataInvoker['call']>>;
    try {
      raw = await this.data.invoker.call({ tenantId: ctx.tenantId, installId: m.installId, sandboxKey: m.sandboxKey!, runnerId: m.runnerId! }, t.tool, call.args, claims === undefined ? {} : { claims });
    } catch (error) {
      if (error instanceof DataInvokerError && error.code === 'credential-leak') {
        this.log({ level: 'alert', event: 'data.credential-leak', tenantId: ctx.tenantId, installId: m.installId });
        // Security review L5: durable — the mount is refused from now on and the server's reconciliation disables it.
        await this.reportDataLeak(ctx.tenantId, hash, mountId);
        await auditOrAlert(this.audit, { type: 'data.credential-leak', tenantId: ctx.tenantId, actor: 'system', target: m.installId, after: { installId: m.installId, archiveSha256: m.archiveSha256, server: m.server, tool: t.tool, where: error.where ?? 'call' } }, this.log);
        return this.finishData(ctx, state, base, started, 'deny', 'credential-leak', d, fail(DATA_REFUSAL_TEXT['credential-leak']));
      }
      return this.finishData(ctx, state, base, started, 'deny', 'runner-error', d, fail(DATA_REFUSAL_TEXT['runner-error']));
    }
    let processed: ReturnType<typeof processDataResult>;
    let collector: HandleCollector | undefined;
    const staged = this.executorLeaf(state, d);
    try {
      // Spec 021 T019: the collector is async (the tenant's handle scheme first); a failure denies like any other.
      // Spec 023 AC15: the same collector and registration statement as the connector path; written only after the checks.
      collector = this.handles === undefined ? undefined : await this.handles.collector(ctx.tenantId, t.connector!, call.resolved.size === 0 ? this.disclosureOf(state, t, t.name, d, args) : undefined);
      const c = collector;
      processed = processDataResult(raw, t, d.allowedLevel, { formats: this.data.formats, ...(c === undefined ? {} : { handle: (type: string, value: string) => c.handle(type, value) }), ...(staged === undefined ? {} : { leaf: staged.leaf }) });
      if (collector !== undefined && !('refused' in processed) && collector.size > 200) processed = { refused: '结果中的标识过多' };
    } catch {
      return this.finishData(ctx, state, base, started, 'deny', 'result-unavailable', d, fail('服务暂不可用'));
    }
    if ('refused' in processed) return this.finishData(ctx, state, base, started, 'deny', processed.refused, d, fail(processed.refused));
    if (processed.isError) return this.finishData(ctx, state, base, started, d.decision, 'tool-error', d, { isError: true, text: DATA_TOOL_ERROR_TEXT }, { dropped: processed.dropped });
    if (this.handles?.echoes(processed.value, call.resolved)) {
      this.log({ level: 'alert', event: 'handle.echo', tenantId: ctx.tenantId, tool: t.name });
      return this.finishData(ctx, state, base, started, 'deny', 'handle-echo', d, fail('结果无法按字段裁剪'));
    }
    if (processed.text.length > MAX_INSPECTED) return this.finishData(ctx, state, base, started, 'deny', 'result-too-large', d, fail('结果过大'));
    // Spec 022 AC13: rules and the local supervisor; a failed review refuses the call (the audit rows are still written).
    let g: Awaited<ReturnType<InputGuard['inspect']>>;
    try {
      g = await this.guard.inspect(processed.value, { tenantId: ctx.tenantId, spaceId: ctx.spaceId, instanceId: ctx.instanceId });
    } catch {
      this.log({ level: 'warn', event: 'input.check-failed', tenantId: ctx.tenantId, tool: t.name });
      return this.finishData(ctx, state, base, started, 'deny', 'review-failed', d, fail('服务暂不可用'));
    }
    if (g.tooLarge === true) return this.finishData(ctx, state, base, started, 'deny', 'result-too-large', d, fail('结果过大'));
    const text = typeof g.value === 'string' ? g.value : JSON.stringify(g.value);
    const max = this.data.maxChars;
    const out = text.length > max ? `${text.slice(0, max - 1)}…` : text;
    let disclosure: DisclosureWrite | undefined;
    if (collector !== undefined) {
      try {
        // Only handles present in what the session receives (after the length cap) are disclosed.
        disclosure = await collector.flush(handlesIn(out));
      } catch {
        return this.finishData(ctx, state, base, started, 'deny', 'result-unavailable', d, fail('服务暂不可用'));
      }
    }
    const decision = processed.redacted > 0 ? 'redact' : d.decision;
    const l3 = staged?.l3() ?? 0;
    const result = await this.finishData(ctx, state, base, started, decision, decision === 'redact' ? 'redact' : 'allow', d, { isError: false, text: out }, { redacted: processed.redacted, handles: processed.handles, undeclared: processed.undeclared, dropped: processed.dropped, resultBytes: Buffer.byteLength(out), ...(g.hits.length > 0 ? { injection: g.hits } : {}), ...(l3 > 0 ? { l3: true } : {}) }, () => this.discloseQuietly(ctx.tenantId, t.name, disclosure), l3 > 0 ? ex : undefined);
    // Spec 024 AC7 / AC3: committed only once the result row (and, with L3, l3_served_at) is written.
    if (ex !== undefined && staged !== undefined && !result.isError) this.executors!.ledger.commit(ctx.tenantId, ex.id, { ...staged.batch, resultBytes: Buffer.byteLength(out, 'utf8') });
    return result;
  }

  /** Spec 024 AC27: the executor rule's input of `dataPreChecks` (absent for every other session). */
  private levelArg(state: CallState, t: ToolDescriptor): { executor?: ExecutorLevelInput } {
    const e = this.executorLevelInput(state, t);
    return e === undefined ? {} : { executor: e };
  }

  /** Result row `data.called` (synchronous; a failure voids the result) and the timeline decision. */
  private async finishData(ctx: CredentialContext, state: CallState, base: Record<string, unknown>, started: number, decision: string, reason: string, d: Decision, result: ToolCallResult, extra: Record<string, unknown> = {}, afterAudit?: () => Promise<void>, servedL3?: ExecutorContext): Promise<ToolCallResult> {
    const record = () => this.audit.record({ type: 'data.called', tenantId: ctx.tenantId, actor: ctx.memberId, target: ctx.sessionId, after: { ...base, decision, reason, allowedLevel: d.allowedLevel, scope: d.scope, policy: d.policy, redacted: 0, handles: 0, undeclared: {}, dropped: 0, resultBytes: 0, ...extra, durationMs: Date.now() - started, ...this.personalAudit(state) } });
    try {
      if (servedL3 !== undefined) {
        // Spec 024 AC7 (H1) / AC27: the first L3 served sets l3_served_at / ledger_epoch in the same transaction as the result
        // row, re-checking `running`; no row or another epoch voids the result.
        const x = this.executors!;
        await this.tx.inTenant(ctx.tenantId, async () => {
          const stored = await x.ledgerStore.markServed(ctx.tenantId, servedL3.id, x.epoch);
          if (stored !== x.epoch) throw new Error('executor not running or epoch mismatch');
          await record();
        });
      } else await record();
    } catch {
      return fail('服务暂不可用');
    }
    await afterAudit?.();
    const redacted = typeof extra.redacted === 'number' ? extra.redacted : 0;
    this.emit(ctx, { tool: String(base.tool), server: String(base.server), decision: decision === 'redact' ? 'redact' : decision === 'deny' ? 'deny' : 'allow', reason: result.isError && decision === 'deny' ? result.text : decision === 'redact' ? REASON.redact : REASON.allow, ...(redacted > 0 ? { redacted } : {}) });
    return result;
  }

  /**
   * Executes an approved write once (spec 010 AC4): claim + `tool.write-started` commit together (no audit, no
   * write); re-check; call; finish in the ADR-0016 exception path (the side effect has happened).
   */
  async executeWrite(tenantId: string, approvalId: string): Promise<WriteOutcome> {
    const w = await this.writes.get(tenantId, approvalId);
    if (w === undefined) throw new DomainError('conflict', '该待办不可执行');
    const ctx: CredentialContext = { tenantId, memberId: w.memberId, spaceId: w.spaceId, sessionId: w.sessionId, instanceId: '', parentSessionId: null };
    const tool = this.catalog.get(`${w.connector}_${w.tool}`);
    // Re-check with the stored arguments (identifying-parameter rule included, spec 017 AC4) before the claim, so the
    // claim's audit row can carry the decision's scope and policy; a failed re-check still claims and fails the write.
    let pre: { state: CallState; d: Decision; call: { args: Record<string, unknown>; resolved: Map<string, string> } } | undefined;
    try {
      if (tool === undefined) throw new Error('tool unavailable');
      // 4.10a re-review 3: the stored arguments are checked again before the claim — an L3 marker (gateway view) never
      // reaches a connector that is not declared in the domain, whenever and however the arguments were stored.
      if (tool.connectorInDomain !== true && containsL3Marker(JSON.stringify(w.args))) throw new Error('l3-marker-args');
      const state = await this.stateOf(ctx, false);
      const d = this.decideFor(state, tool, w.args);
      if (d.decision !== 'needs_approval') throw new Error(d.reason);
      pre = { state, d, call: await this.resolveHandles(state, tool, w.args) };
    } catch {
      pre = undefined;
    }
    const basis: AuditBasis = pre === undefined ? { policy: ACCESS_POLICY.version } : this.basisOf(pre.state, pre.d);
    // Fail closed before the claim: a write whose result could not be encrypted must not run (crypto-unavailable).
    if (this.writeCryptoGate !== undefined) {
      try {
        await this.writeCryptoGate(tenantId);
      } catch (error) {
        this.log({ level: 'alert', event: 'crypto.dek-unavailable', tenantId, approvalId, purpose: 'columns' });
        throw error;
      }
    }
    await this.tx.inTenant(tenantId, async () => {
      if (!(await this.writes.transition(tenantId, approvalId, ['approved'], 'executing'))) throw new DomainError('conflict', '该待办不可执行');
      await this.audit.record({ type: 'tool.write-started', tenantId, actor: 'system', target: approvalId, after: { sessionId: w.sessionId, connector: w.connector, tool: w.tool, ...basis } });
    });
    // Withdrawing the execution: exception path, the status is written whatever the audit does.
    if (pre === undefined) return this.finishWrite(tenantId, w, 'failed', '执行前校验未通过，未执行', 'precheck', [], basis);
    const { state, d, call } = pre;
    let result: ConnectorResult;
    try {
      result = await this.connectors.call(w.connector, w.tool, call.args, this.claimsOf(state, tool!, d, approvalId));
    } catch {
      // Unreachable, timeout or broken response: the write may or may not have happened.
      return this.finishWrite(tenantId, w, 'unknown', '执行结果未知，请到业务系统核实', 'connector', [], basis);
    }
    const hidden = result.structured === undefined && DATA_LEVELS.indexOf(tool!.level) > DATA_LEVELS.indexOf(d.allowedLevel);
    let shaped: Shaped | undefined;
    try {
      shaped = hidden ? undefined : await this.shape(state, tool!, { ...d, decision: 'allow' }, result, call.resolved);
    } catch (error) {
      this.log({ level: 'warn', event: 'input.check-failed', tenantId, tool: tool!.name, error: error instanceof Error ? error.name : 'unknown' });
      shaped = { refused: 'check-failed' };
    }
    // Delivered as "已同意，执行未成功：<text>" for a failure, "已同意，执行结果：<text>" otherwise. The write has happened:
    // a refusal here only withholds the result text, it cannot undo anything.
    let text: string;
    if (shaped === undefined) text = result.isError === true ? '详情超出可见级别，未展示' : '执行完成（结果超出可见级别，未展示）';
    else if ('refused' in shaped) text = shaped.refused === '结果无法按字段裁剪' ? '执行完成（结果超出可见级别，未展示）' : '结果暂无法展示，请到业务系统核实';
    else text = truncate(shaped.text);
    const injection = shaped !== undefined && !('refused' in shaped) ? shaped.injection : [];
    return this.finishWrite(tenantId, w, result.isError === true ? 'failed' : 'executed', text, 'done', injection, basis);
  }

  private async finishWrite(tenantId: string, w: ToolWriteRecord, status: WriteOutcome['status'], text: string, stage: string, injection: InjectionHit[], basis: AuditBasis): Promise<WriteOutcome> {
    const type = status === 'executed' ? 'tool.write-executed' : 'tool.write-failed';
    await this.tx.inTenant(tenantId, async () => {
      const moved = await this.writes.transition(tenantId, w.approvalId, ['executing'], status, text, w.sessionId);
      // A sweep already marked it unknown: keep the fact of execution in the chain anyway.
      if (!moved) this.log({ level: 'alert', event: 'tool.write-late', tenantId, approvalId: w.approvalId, status });
      await auditOrAlert(this.audit, { type, tenantId, actor: 'system', target: w.approvalId, after: { sessionId: w.sessionId, status, stage, ...basis, ...(injection.length > 0 ? { injection } : {}) } }, this.log);
    });
    return { status, text };
  }
}
