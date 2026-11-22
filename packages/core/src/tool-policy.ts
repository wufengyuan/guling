// Rule PDP of the tool bus (spec 010, ADR-0018; data-driven since spec 017, ADR-0022). Pure functions: the PEP
// orchestration lives in tool-bus.ts; the policy data in access-policy.ts.
import { ACCESS_POLICY, isChecked, type AccessPolicy, type PurposeRule } from './access-policy.ts';
import { forbiddenTool } from './console.ts';
import { aggregateDeclProblem, REVISION, type AggregateDecl } from './statistical.ts';

export const DATA_LEVELS = ['L0', 'L1', 'L2', 'L3'] as const;
export type DataLevel = (typeof DATA_LEVELS)[number];
export type ToolKind = 'read' | 'write';

export interface ToolDescriptor {
  /** Bus tool name the model sees after `mcp__guling__`: `<connector>_<tool>`, or `ask_user`. */
  name: string;
  /** null for platform built-ins. */
  connector: string | null;
  /** Tool name inside the connector. */
  tool: string;
  title: string;
  kind: ToolKind;
  /** Highest level the tool can return; every field level is ≤ this (checked at catalog intake). */
  level: DataLevel;
  /** Field levels by path (`a.b`, `items[].name`); a path on an object node covers its subtree. */
  fieldLevels?: Record<string, DataLevel>;
  /** Result paths holding real identifiers → entity type; replaced by handles (spec 012). */
  identifiers?: Record<string, string>;
  /** Top-level parameters accepting handles → entity type; only these are resolved (spec 012). */
  handleParams?: Record<string, string>;
  /** Spec 038: a plugin tool — which runner serves it and what it binds (never part of the PDP input). */
  plugin?: PluginToolRef;
  /** Spec 024 AC5 / AC7: the deployment declares the connector in the domain (`CONNECTORS[].domain`; never self-reported). */
  connectorInDomain?: boolean;
  /** Spec 027 AC8: the deployment declares the connector statistical (`CONNECTORS[].statistical`; never self-reported). */
  statistical?: boolean;
  /** Spec 027 AC8: the cell grid the PEP reviews before redaction. */
  aggregate?: AggregateDecl;
  /** Spec 027 AC10: catalog revision (`^[A-Za-z0-9._-]{1,32}$`), audited on `tool.called`. */
  revision?: string;
  /** Spec 027 (security L8): a statistical tool's declared top-level parameters; any other argument is refused. */
  inputParams?: string[];
}

/** Where a plugin tool runs (spec 038 design 5): one assignment of a tenant-pinned runner. */
export interface PluginToolRef {
  pluginId: string;
  runnerId: string;
  tenantId: string;
  spaceId: string;
  bundleHash: string;
  /** Trial entry: visible only to sessions binding this draft; otherwise the published version. */
  trial: boolean;
  draftId?: string;
  versionId?: string;
}

export type DecisionKind = 'allow' | 'redact' | 'deny' | 'needs_approval';
export const DECISION_KINDS: readonly DecisionKind[] = ['allow', 'redact', 'deny', 'needs_approval'];
export type Scope = 'own' | 'space';

/** Inputs of one decision (spec 017 design). Values read from the database arrive untyped and are checked here. */
export interface PolicyInput {
  tool: ToolDescriptor;
  /** Effective roles in the space: member roles ∪ roles of a valid grant. */
  roles: readonly string[];
  toolAllowlist: Record<string, string[]>;
  /** From the database, taken as a string: an unknown purpose is denied. */
  purpose: string;
  /**
   * Executor session (credential with a parent session, ADR-0012; spec 024 AC5), null for a root session. `inDomain`: the
   * execution model is in the domain (AC6, judged by the PEP); `tools`: the delegation's tool subset (null = none given);
   * `l3Served`: the executor was served L3 before; `connectorInDomain`: the deployment declares the tool's connector in-domain.
   */
  executor: null | { inDomain: boolean; tools: readonly string[] | null; l3Served: boolean; connectorInDomain: boolean };
  /** A declared `handleParams` key carries a non-empty value (null, undefined and '' are empty); false for tools/list. */
  identifyingArgs: boolean;
  scope: {
    /** The space's `defaultScope` as stored: anything but own / space is denied. */
    space: string;
    /** This session has a break-glass record that has not ended. */
    breakGlass: boolean;
    /** Computed by the database. */
    breakGlassElapsedSeconds: number;
    /** Requested duration. */
    breakGlassMinutes: number;
    /** Current `breakGlassMaxMinutes`, already normalised (anything but an integer 0–240 is 0). */
    breakGlassCap: number;
    /** The member has a `space_members` row in the space. */
    regularMember: boolean;
    /** A valid grant exists for the space. */
    viaGrant: boolean;
  };
}

export interface Decision {
  decision: DecisionKind;
  reason: string;
  allowedLevel: DataLevel;
  /** Data scope obligation for the connector token. */
  scope: Scope;
  /** The scope was raised from own to space by break-glass access. */
  scopeRaised: boolean;
  /** Version of the policy the decision was taken under. */
  policy: number;
}

/** Synchronous, pure decision port (ADR-0022); a future Wasm evaluator can implement it. */
export type Pdp = (input: PolicyInput) => Decision;

const rank = (l: DataLevel) => DATA_LEVELS.indexOf(l);
const isLevel = (l: unknown): l is DataLevel => (DATA_LEVELS as readonly unknown[]).includes(l);
const max = (a: DataLevel, b: DataLevel): DataLevel => (rank(a) >= rank(b) ? a : b);
const min = (a: DataLevel, b: DataLevel): DataLevel => (rank(a) <= rank(b) ? a : b);

export const REASON = {
  builtin: '平台内置工具',
  executorBuiltin: '执行者会话不能使用该工具',
  executorWrite: '执行者会话只能读取',
  executorSubset: '不在本次委派的工具范围内',
  executorExternal: '执行者已看过高敏数据，不能调用域外连接器',
  forbidden: '平台禁止开放此工具',
  allowlist: '空间未对你的角色开放此工具',
  unavailable: '服务暂不可用',
  identifying: '该用途不能按个体标识查询',
  level: '用途不允许访问该级别的数据',
  write: '该用途不允许写操作',
  approval: '写操作需要用户确认',
  allow: '允许',
  redact: '超出可见级别的字段已裁剪',
} as const;

/** Whether a call carries a non-empty value in any declared identifying parameter (spec 017 AC4 rule 6). */
export function identifyingArgsOf(tool: ToolDescriptor, args: Record<string, unknown>): boolean {
  return Object.keys(tool.handleParams ?? {}).some((p) => Object.hasOwn(args, p) && args[p] !== null && args[p] !== undefined && args[p] !== '');
}

/** Rules before the matrix, then level, write, read (spec 017 AC2/AC4/AC5). Not exported: only via `createPdp`. */
function decide(input: PolicyInput, policy: AccessPolicy): Decision {
  if (!isChecked(policy)) throw new Error('access policy not registered');
  const purposes = policy.purposes as Record<string, PurposeRule>;
  const rule = typeof input.purpose === 'string' && Object.hasOwn(purposes, input.purpose) ? purposes[input.purpose]! : undefined;
  const ex = input.executor;
  // Before the purpose is known the level is the most restrictive one (it is only informative on a deny).
  // Spec 024 AC5 rule 6: an executor's limit is min(domainMaxLevel, in-domain ? executorMaxLevel : kernelMaxLevel), capped
  // at maxLevel for a member who entered the space through a grant only.
  let allowedLevel: DataLevel = rule?.maxLevel ?? 'L0';
  if (ex !== null && rule !== undefined) {
    allowedLevel = min(rule.domainMaxLevel, ex.inDomain ? policy.executorMaxLevel : policy.kernelMaxLevel);
    if (input.scope.viaGrant && !input.scope.regularMember) allowedLevel = min(allowedLevel, rule.maxLevel);
  }
  const space = input.scope.space === 'own' || input.scope.space === 'space' ? input.scope.space : 'own';
  const out = (decision: DecisionKind, reason: string, scope: Scope = space, scopeRaised = false): Decision => ({ decision, reason, allowedLevel, scope, scopeRaised, policy: policy.version });
  const t = input.tool;
  if (t.connector === null) return ex === null ? out('allow', REASON.builtin) : out('deny', REASON.executorBuiltin);
  if (ex !== null) {
    if (t.kind === 'write') return out('deny', REASON.executorWrite);
    if (ex.tools !== null && !ex.tools.includes(t.name)) return out('deny', REASON.executorSubset);
    if (ex.l3Served && !ex.connectorInDomain) return out('deny', REASON.executorExternal);
  }
  if (forbiddenTool(t.name) || forbiddenTool(t.tool)) return out('deny', REASON.forbidden);
  if (!input.roles.some((role) => (input.toolAllowlist[role] ?? []).includes(t.name))) return out('deny', REASON.allowlist);
  if (rule === undefined || (input.scope.space !== 'own' && input.scope.space !== 'space')) return out('deny', REASON.unavailable);
  if (input.identifyingArgs && rule.handleArgs === 'deny') return out('deny', REASON.identifying);
  let redacting = false;
  if (rank(t.level) > rank(allowedLevel)) {
    // Identifier fields become handles, visible at L2 (spec 012).
    const idsAllowed = Object.keys(t.identifiers ?? {}).length > 0 && rank(HANDLE_LEVEL) <= rank(allowedLevel);
    const someFieldAllowed = idsAllowed || Object.values(t.fieldLevels ?? {}).some((l) => isLevel(l) && rank(l) <= rank(allowedLevel));
    if (!someFieldAllowed) return out('deny', REASON.level);
    redacting = true;
  }
  // Writes never raise the scope (spec 017 AC13).
  if (t.kind === 'write') return rule.write === 'deny' ? out('deny', REASON.write) : out('needs_approval', REASON.approval);
  const s = input.scope;
  const raise =
    s.breakGlass && rule.breakGlass && s.regularMember && !s.viaGrant && ex === null &&
    Number.isFinite(s.breakGlassCap) && s.breakGlassCap > 0 &&
    Number.isFinite(s.breakGlassElapsedSeconds) && Number.isFinite(s.breakGlassMinutes) &&
    s.breakGlassElapsedSeconds < 60 * Math.min(s.breakGlassMinutes, s.breakGlassCap);
  const scope: Scope = raise ? 'space' : space;
  const scopeRaised = raise && space === 'own';
  return redacting ? out('redact', REASON.redact, scope, scopeRaised) : out('allow', REASON.allow, scope, scopeRaised);
}

/** A PDP bound to a registered policy; an unregistered policy throws here and on every evaluation. */
export function createPdp(policy: AccessPolicy): Pdp {
  if (!isChecked(policy)) throw new Error('access policy not registered');
  return (input) => decide(input, policy);
}

/** The production PDP (the data plane's composition root injects nothing else). */
export const rulePdp: Pdp = createPdp(ACCESS_POLICY);

/**
 * Replaces every leaf whose level exceeds `allowed`. A leaf's level is the highest level of the paths covering it
 * (its own path or an ancestor's); uncovered leaves count at the tool level, so same-named keys elsewhere never
 * borrow a lower level.
 */
/**
 * Spec 024 AC7: called for every scalar leaf that stays visible (and every handle, `handle: true`, at HANDLE_LEVEL) with its
 * level and the last segment of its declared path (null below undeclarable keys); returns the leaf to keep, or
 * `undefined` to redact it instead.
 */
export type LeafHook = (node: string | number | boolean, level: DataLevel, key: string | null, handle: boolean) => unknown;

const lastSegment = (path: string | null): string | null => (path === null || path === '' ? null : (path.split('.').at(-1) ?? '').replace(/\[\]/g, '') || null);

export function redact(value: unknown, tool: ToolDescriptor, allowed: DataLevel, handle?: (type: string, raw: string) => string, leaf?: LeafHook): { value: unknown; redacted: number } {
  const ids = new Map(Object.entries(tool.identifiers ?? {}));
  // A tool declaring identifiers never takes the shortcut: its identifiers must become handles.
  if (ids.size === 0 && rank(tool.level) <= rank(allowed) && leaf === undefined) return { value, redacted: 0 };
  // Own, valid entries only: a plain-object lookup would find `constructor`, `__proto__`… on the prototype.
  const levels = new Map(Object.entries(tool.fieldLevels ?? {}).filter((e): e is [string, DataLevel] => isLevel(e[1])));
  let redacted = 0;
  // path === null: below a key that cannot appear in a declared path (`a.b`, `x[]`…) — no lookups, so a literal key
  // never borrows the level of a declared path; only an ancestor's cover (or the tool level) applies.
  const identifier = (node: unknown, type: string, path: string): unknown => {
    const scalar = (typeof node === 'string' && node !== '' && Buffer.byteLength(node) <= MAX_IDENTIFIER_BYTES) || (typeof node === 'number' && Number.isFinite(node));
    redacted++;
    if (!scalar || handle === undefined) return '[已裁剪：L3]';
    if (rank(HANDLE_LEVEL) > rank(allowed)) return `[已裁剪：${HANDLE_LEVEL}]`;
    redacted--;
    const h = handle(type, String(node));
    if (leaf !== undefined) leaf(h, HANDLE_LEVEL, lastSegment(path), true);
    return h;
  };
  const walk = (node: unknown, path: string | null, covering: DataLevel | undefined): unknown => {
    // Identifiers win over field levels and covering paths.
    const type = path === null || path === '' ? undefined : ids.get(path);
    if (type !== undefined) return identifier(node, type, path!);
    const own = path === null || path === '' ? undefined : levels.get(path);
    const cover = own === undefined ? covering : covering === undefined ? own : max(covering, own);
    if (Array.isArray(node)) return node.map((item) => walk(item, path === null ? null : `${path}[]`, cover));
    if (node !== null && typeof node === 'object') {
      const child = (k: string) => (path === null || !KEY.test(k) ? null : path === '' ? k : `${path}.${k}`);
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, walk(v, child(k), cover)]));
    }
    const level = cover ?? tool.level;
    if (rank(level) > rank(allowed)) {
      redacted++;
      return `[已裁剪：${level}]`;
    }
    if (leaf !== undefined && (typeof node === 'string' || typeof node === 'boolean' || (typeof node === 'number' && Number.isFinite(node)))) {
      const kept = leaf(node, level, lastSegment(path), false);
      if (kept === undefined) {
        redacted++;
        return `[已裁剪：${level}]`;
      }
      return kept;
    }
    return node;
  };
  return { value: walk(value, '', undefined), redacted };
}

const KEY = /^[A-Za-z0-9_-]+$/;
/** Handles are pseudonyms: visible like other de-identified sensitive data (arc42 8.4). */
export const HANDLE_LEVEL: DataLevel = 'L2';
const MAX_IDENTIFIER_BYTES = 1024;
const ENTITY_TYPE = /^[a-z][a-z0-9_]{0,30}$/;
const PARAM_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;
const MAX_DECLARATIONS = 10;

function mapProblem(name: string, value: unknown, keyOk: (k: string) => boolean, keyLabel: string): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return `${name} must be an object`;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_DECLARATIONS) return `${name}: too many entries`;
  for (const [k, type] of entries) {
    if (!keyOk(k)) return `${name}: bad ${keyLabel} ${k}`;
    if (typeof type !== 'string' || !ENTITY_TYPE.test(type)) return `${name}: bad entity type at ${k}`;
  }
  return undefined;
}
const PATH = /^(?:\[\]|[A-Za-z0-9_-]+(?:\[\])*)(?:\.[A-Za-z0-9_-]+(?:\[\])*)*$/;

/**
 * Problem with a connector's `_meta.guling` declaration, or undefined when it is acceptable (spec 010 AC1). `params`: the
 * tool's top-level input parameter names, needed to check an `aggregate` declaration (spec 027 AC8).
 */
export function toolMetaProblem(meta: unknown, params?: readonly string[]): string | undefined {
  if (meta === null || typeof meta !== 'object') return 'missing _meta.guling';
  const m = meta as { kind?: unknown; level?: unknown; fieldLevels?: unknown; identifiers?: unknown; handleParams?: unknown; revision?: unknown; aggregate?: unknown };
  if (m.revision !== undefined && (typeof m.revision !== 'string' || !REVISION.test(m.revision))) return 'bad revision';
  if (m.aggregate !== undefined) {
    const agg = aggregateDeclProblem(m.aggregate, m, params);
    if (agg !== undefined) return agg;
  }
  if (m.kind !== 'read' && m.kind !== 'write') return `unknown kind ${String(m.kind)}`;
  if (!(DATA_LEVELS as readonly unknown[]).includes(m.level)) return `unknown level ${String(m.level)}`;
  const ids = mapProblem('identifiers', m.identifiers, (k) => PATH.test(k), 'path') ?? mapProblem('handleParams', m.handleParams, (k) => PARAM_NAME.test(k), 'param');
  if (ids !== undefined) return ids;
  if (m.identifiers !== undefined && Object.keys(m.identifiers as object).length > 0 && rank(m.level as DataLevel) < rank(HANDLE_LEVEL)) return 'a tool declaring identifiers must be at least L2';
  if (m.fieldLevels === undefined) return undefined;
  if (m.fieldLevels === null || typeof m.fieldLevels !== 'object' || Array.isArray(m.fieldLevels)) return 'fieldLevels must be an object';
  for (const [path, level] of Object.entries(m.fieldLevels as Record<string, unknown>)) {
    if (!PATH.test(path)) return `bad field path ${path}`;
    if (!(DATA_LEVELS as readonly unknown[]).includes(level)) return `unknown level ${String(level)} at ${path}`;
    if (rank(level as DataLevel) > rank(m.level as DataLevel)) return `field ${path} is above the tool level`;
  }
  return undefined;
}

/**
 * Words that suggest a parameter can locate a person (spec 017 AC4; the one list, shared by mcp-kit and the data plane's
 * catalog intake). Heuristic only: connectors must declare every identifying parameter in `handleParams` regardless.
 * Only top-level parameter names are checked.
 */
export const IDENTIFYING_PARAM_WORDS: readonly string[] = [
  'patient', 'mrn', 'name', '姓名', 'bed', '床', 'visit', 'encounter', 'admission', '就诊', 'card', 'idcard', 'identity', 'phone', 'mobile', '身份证', '手机', '病历', '住院号',
];

/** Lower case without `_`, `-`, `.` and whitespace (`id_card` → `idcard`, `Patient-ID` → `patientid`). */
export const normaliseParamName = (name: string): string => name.toLowerCase().replace(/[_\-.\s]/g, '');

/** Top-level parameter names that contain an identifying word but are not declared in `handleParams`. */
export function undeclaredIdentifyingParamNames(names: readonly string[], handleParams: Record<string, string> | undefined): string[] {
  return names.filter((p) => !Object.hasOwn(handleParams ?? {}, p) && IDENTIFYING_PARAM_WORDS.some((w) => normaliseParamName(p).includes(w)));
}

