// Versioned, declarative access policy (spec 017, ADR-0022): data, self-check and registration only.
// Any change to this file (or to its expectation table in access-policy.test.ts) needs a security review (arc42 8.3);
// changing a cell means bumping `version` together with the expectation table.
import type { Purpose } from './sessions.ts';

/** Same order as tool-policy's DATA_LEVELS (kept here so the policy module has no import cycle). */
const LEVELS = ['L0', 'L1', 'L2', 'L3'] as const;
type Level = (typeof LEVELS)[number];

export interface PurposeRule {
  /** Highest level the purpose may see (allowed level). */
  maxLevel: Level;
  /** Decision for write tools whose level is visible. */
  write: 'needs_approval' | 'deny';
  /** Calls carrying any non-empty value in a declared identifying parameter (`handleParams`). */
  handleArgs: 'allow' | 'deny';
  /** Whether a session of this purpose may start break-glass access. */
  breakGlass: boolean;
  /** Spec 023 AC1 (policy v2): whether the session owner may see the real identifier behind a handle (reveal path). */
  reveal: 'identifiers' | 'none';
}

export interface AccessPolicy {
  version: number;
  /** L3 is never open to the kernel (only to in-domain executors, step 4.10). */
  kernelMaxLevel: Level;
  purposes: Record<Purpose, PurposeRule>;
}

/** The purposes every policy must define, no more, no less. */
export const POLICY_PURPOSES: readonly Purpose[] = ['clinical', 'qc_audit', 'research'];

const CHECKED = new WeakSet<AccessPolicy>();
const rank = (l: Level) => LEVELS.indexOf(l);
const isLevel = (l: unknown): l is Level => typeof l === 'string' && (LEVELS as readonly string[]).includes(l);
const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/**
 * Validates a policy; throws on anything doubtful (the data plane then refuses to start). A valid policy is deep-frozen,
 * registered and returned: the PDP evaluates registered policies only.
 */
const fail = (why: string): never => {
  throw new Error(`invalid access policy: ${why}`);
};

export function checkPolicy(p: AccessPolicy): AccessPolicy {
  if (!isPlain(p)) fail('not an object');
  const keys = Object.keys(p);
  if (keys.length !== 3 || !['version', 'kernelMaxLevel', 'purposes'].every((k) => Object.hasOwn(p, k))) fail('unexpected top-level keys');
  if (typeof p.version !== 'number' || !Number.isInteger(p.version) || p.version < 1) fail('version must be a positive integer');
  if (!isLevel(p.kernelMaxLevel)) fail(`unknown kernelMaxLevel ${String(p.kernelMaxLevel)}`);
  if (rank(p.kernelMaxLevel) > rank('L2')) fail('kernelMaxLevel above L2');
  if (!isPlain(p.purposes)) fail('purposes must be an object');
  const names = Object.keys(p.purposes);
  for (const name of POLICY_PURPOSES) if (!Object.hasOwn(p.purposes, name)) fail(`missing purpose ${name}`);
  for (const name of names) if (!(POLICY_PURPOSES as readonly string[]).includes(name)) fail(`unknown purpose ${name}`);
  for (const name of POLICY_PURPOSES) {
    const r = (p.purposes as Record<string, unknown>)[name];
    if (!isPlain(r)) fail(`${name}: rule must be an object`);
    const rule = r as Record<string, unknown>;
    const ruleKeys = Object.keys(rule);
    if (ruleKeys.length !== 5 || !['maxLevel', 'write', 'handleArgs', 'breakGlass', 'reveal'].every((k) => Object.hasOwn(rule, k))) fail(`${name}: unexpected rule keys`);
    if (!isLevel(rule.maxLevel)) fail(`${name}: unknown level ${String(rule.maxLevel)}`);
    if (rank(rule.maxLevel as Level) > rank(p.kernelMaxLevel)) fail(`${name}: maxLevel above kernelMaxLevel`);
    if (rule.write !== 'needs_approval' && rule.write !== 'deny') fail(`${name}: unknown write rule ${String(rule.write)}`);
    if (rule.handleArgs !== 'allow' && rule.handleArgs !== 'deny') fail(`${name}: unknown handleArgs rule ${String(rule.handleArgs)}`);
    if (typeof rule.breakGlass !== 'boolean') fail(`${name}: breakGlass must be a boolean`);
    if (rule.reveal !== 'identifiers' && rule.reveal !== 'none') fail(`${name}: unknown reveal rule ${String(rule.reveal)}`);
  }
  deepFreeze(p);
  CHECKED.add(p);
  return p;
}

/** Whether the object went through `checkPolicy` (identity, not structure: a copy is not registered). */
export const isChecked = (p: AccessPolicy): boolean => CHECKED.has(p);

/**
 * Policy version 2 (spec 017 AC2; spec 023 AC1 adds `reveal`, the 66 decision cells are unchanged). qc_audit is `none`
 * until compliance confirms it (coordinator decision 2026-11-15; opening it needs the next policy version).
 */
export const ACCESS_POLICY: AccessPolicy = checkPolicy({
  version: 2,
  kernelMaxLevel: 'L2',
  purposes: {
    clinical: { maxLevel: 'L2', write: 'needs_approval', handleArgs: 'allow', breakGlass: true, reveal: 'identifiers' },
    qc_audit: { maxLevel: 'L2', write: 'needs_approval', handleArgs: 'allow', breakGlass: false, reveal: 'none' },
    research: { maxLevel: 'L1', write: 'deny', handleArgs: 'deny', breakGlass: false, reveal: 'none' },
  },
});

/**
 * Spec 023 AC1: the reveal rule of a registered policy; an unknown purpose is `none` (fail closed).
 */
export function createRevealRule(policy: AccessPolicy): (purpose: string) => 'identifiers' | 'none' {
  if (!isChecked(policy)) throw new Error('access policy is not registered');
  const purposes = policy.purposes as Record<string, PurposeRule>;
  return (purpose) => (typeof purpose === 'string' && Object.hasOwn(purposes, purpose) && purposes[purpose]!.reveal === 'identifiers' ? 'identifiers' : 'none');
}

export const ruleReveal = createRevealRule(ACCESS_POLICY);
