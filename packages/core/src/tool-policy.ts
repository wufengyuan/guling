// Rule PDP of the tool bus (spec 010, ADR-0018). Pure functions: the PEP orchestration lives in tool-bus.ts.
import { forbiddenTool } from './console.ts';
import type { Purpose } from './sessions.ts';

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
}

export interface PolicyInput {
  tool: ToolDescriptor;
  spaceRoles: readonly string[];
  toolAllowlist: Record<string, string[]>;
  purpose: Purpose;
  /** Executor session (credential with a parent session, ADR-0012). */
  executor: boolean;
}

export type DecisionKind = 'allow' | 'redact' | 'deny' | 'needs_approval';
export interface Decision {
  decision: DecisionKind;
  reason: string;
  allowedLevel: DataLevel;
}

const rank = (l: DataLevel) => DATA_LEVELS.indexOf(l);
const isLevel = (l: unknown): l is DataLevel => (DATA_LEVELS as readonly unknown[]).includes(l);
const max = (a: DataLevel, b: DataLevel): DataLevel => (rank(a) >= rank(b) ? a : b);

/** L3 is never open to the kernel in this step (only to in-domain executors, step 4.10). */
export function allowedLevelFor(purpose: Purpose): DataLevel {
  return purpose === 'research' ? 'L1' : 'L2';
}

/** Deny rules first, then approval, then allow / redact (spec 010 AC3). */
export function decide(input: PolicyInput): Decision {
  const allowedLevel = allowedLevelFor(input.purpose);
  const deny = (reason: string): Decision => ({ decision: 'deny', reason, allowedLevel });
  const t = input.tool;
  if (t.connector === null) return { decision: 'allow', reason: '平台内置工具', allowedLevel };
  if (input.executor) return deny('执行者会话尚未开放数据工具');
  if (forbiddenTool(t.name) || forbiddenTool(t.tool)) return deny('平台禁止开放此工具');
  if (!input.spaceRoles.some((role) => (input.toolAllowlist[role] ?? []).includes(t.name))) return deny('空间未对你的角色开放此工具');
  let redacting = false;
  if (rank(t.level) > rank(allowedLevel)) {
    // Identifier fields become handles, visible at L2 (spec 012).
    const idsAllowed = Object.keys(t.identifiers ?? {}).length > 0 && rank(HANDLE_LEVEL) <= rank(allowedLevel);
    const someFieldAllowed = idsAllowed || Object.values(t.fieldLevels ?? {}).some((l) => isLevel(l) && rank(l) <= rank(allowedLevel));
    if (!someFieldAllowed) return deny('用途不允许访问该级别的数据');
    redacting = true;
  }
  if (t.kind === 'write') return { decision: 'needs_approval', reason: '写操作需要用户确认', allowedLevel };
  return redacting ? { decision: 'redact', reason: '超出可见级别的字段已裁剪', allowedLevel } : { decision: 'allow', reason: '允许', allowedLevel };
}

/**
 * Replaces every leaf whose level exceeds `allowed`. A leaf's level is the highest level of the paths covering it
 * (its own path or an ancestor's); uncovered leaves count at the tool level, so same-named keys elsewhere never
 * borrow a lower level.
 */
export function redact(value: unknown, tool: ToolDescriptor, allowed: DataLevel, handle?: (type: string, raw: string) => string): { value: unknown; redacted: number } {
  const ids = new Map(Object.entries(tool.identifiers ?? {}));
  // A tool declaring identifiers never takes the shortcut: its identifiers must become handles.
  if (ids.size === 0 && rank(tool.level) <= rank(allowed)) return { value, redacted: 0 };
  // Own, valid entries only: a plain-object lookup would find `constructor`, `__proto__`… on the prototype.
  const levels = new Map(Object.entries(tool.fieldLevels ?? {}).filter((e): e is [string, DataLevel] => isLevel(e[1])));
  let redacted = 0;
  // path === null: below a key that cannot appear in a declared path (`a.b`, `x[]`…) — no lookups, so a literal key
  // never borrows the level of a declared path; only an ancestor's cover (or the tool level) applies.
  const identifier = (node: unknown, type: string): unknown => {
    const scalar = (typeof node === 'string' && node !== '' && Buffer.byteLength(node) <= MAX_IDENTIFIER_BYTES) || (typeof node === 'number' && Number.isFinite(node));
    redacted++;
    if (!scalar || handle === undefined) return '[已裁剪：L3]';
    if (rank(HANDLE_LEVEL) > rank(allowed)) return `[已裁剪：${HANDLE_LEVEL}]`;
    redacted--;
    return handle(type, String(node));
  };
  const walk = (node: unknown, path: string | null, covering: DataLevel | undefined): unknown => {
    // Identifiers win over field levels and covering paths.
    const type = path === null || path === '' ? undefined : ids.get(path);
    if (type !== undefined) return identifier(node, type);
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

/** Problem with a connector's `_meta.guling` declaration, or undefined when it is acceptable (spec 010 AC1). */
export function toolMetaProblem(meta: unknown): string | undefined {
  if (meta === null || typeof meta !== 'object') return 'missing _meta.guling';
  const m = meta as { kind?: unknown; level?: unknown; fieldLevels?: unknown; identifiers?: unknown; handleParams?: unknown };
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
