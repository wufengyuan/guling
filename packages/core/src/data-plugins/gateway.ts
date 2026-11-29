// Data gateway decisions (spec 044 design 2.7, AC2, AC11, AC12): the ordered checks around the unchanged PDP, the fixed
// refusal texts and the inputs data mounts add to "involves patient data" and "executable content". Pure functions; the
// orchestration lives in ToolBusService.callData.
import { DATA_LEVELS, type Decision, type ToolDescriptor } from '../tool-policy.ts';
import { PERSONAL_MAX_LEVEL, type ReachableTool } from '../personal-instances.ts';
import { rolesAllow, toolEffectiveRoles, type DataToolDescriptor } from './confirmation.ts';

export type DataRefusalCode =
  | 'outside-turn' | 'rate-limited' | 'rate-unavailable' | 'data-plugin-unavailable' | 'data-version-retired' | 'egress-flag-stale'
  | 'role-not-allowed' | 'purpose-not-allowed' | 'level-exceeds-personal-instance' | 'level-exceeds-executor' | 'executor-unverifiable' | 'executor-fetch-limit' | 'preset' | 'scope-unsupported' | 'bad-handle'
  | 'data-mount-not-found' | 'tool-not-found' | 'runner-error' | 'credential-leak' | 'audit-unavailable' | 'data-not-in-authoring' | 'pdp';

/** Fixed texts returned to the model (docs/04-api/mcp/guling-tools.md "数据挂载"). */
export const DATA_REFUSAL_TEXT: Readonly<Record<Exclude<DataRefusalCode, 'pdp'>, string>> = {
  'outside-turn': '当前不在对话回合中，工具调用被拒绝',
  'rate-limited': '调用过于频繁，请稍后再试',
  'rate-unavailable': '服务暂不可用',
  'data-plugin-unavailable': '服务暂不可用',
  'audit-unavailable': '服务暂不可用',
  'data-version-retired': '数据插件已更新，请新建会话后再使用该工具',
  'egress-flag-stale': '插件或空间数据源已变化，请重启实例后再使用该工具',
  'role-not-allowed': '空间未对你的角色开放此工具',
  'purpose-not-allowed': '该工具不允许用于本会话的用途',
  'level-exceeds-personal-instance': '该工具的数据级别超出个人实例的上限',
  // Spec 024 AC27 / AC30.
  'level-exceeds-executor': '该工具的数据级别超出执行者的上限',
  'executor-unverifiable': '执行者状态无法核验，已停止',
  'executor-fetch-limit': '执行者本次取数已达上限',
  preset: '本 agent 未启用此工具',
  'scope-unsupported': '该工具只能在全空间数据范围下使用',
  'bad-handle': '句柄无效',
  'data-mount-not-found': '工具不存在或暂不可用',
  'tool-not-found': '工具不存在或暂不可用',
  'runner-error': '工具暂不可用',
  'credential-leak': '工具暂不可用',
  'data-not-in-authoring': '工具不存在或暂不可用',
};
export const DATA_TOOL_ERROR_TEXT = '工具返回错误（详情已隐藏）';

/** Default and bounds of the data mount result length (coordinator decision 4): 2 000–16 000, 16 000 hard cap. */
export const DATA_RESULT_MAX_CHARS_DEFAULT = 8000;
export const DATA_RESULT_MAX_CHARS_MIN = 2000;
export const DATA_RESULT_MAX_CHARS_HARD = 16000;

export function dataResultMaxChars(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DATA_RESULT_MAX_CHARS_DEFAULT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < DATA_RESULT_MAX_CHARS_MIN || n > DATA_RESULT_MAX_CHARS_HARD) throw new Error(`DATA_GATEWAY_RESULT_MAX_CHARS must be an integer between ${DATA_RESULT_MAX_CHARS_MIN} and ${DATA_RESULT_MAX_CHARS_HARD}`);
  return n;
}

const rank = (l: unknown) => (DATA_LEVELS as readonly unknown[]).indexOf(l);

/** Spec 024 AC27: what the executor rule of a confirmed-L3 data tool needs, judged afresh on every call. */
export interface ExecutorLevelInput {
  /** The execution model's backend is `egress: false` in MODEL_BACKENDS_FILE now (missing / unknown = egress, review M6). */
  inDomain: boolean;
  regularMember: boolean;
  /** The session purpose's `domainMaxLevel` (access policy v3). */
  domainMaxLevel: string;
}

/**
 * Checks before the PDP (design 2.7 step 5): roles (ceiling ∩ narrowing), purpose, confirmed level L3 (never calls the
 * runner). Spec 024 AC27: a confirmed-L3 tool passes only for an executor whose model is in the domain, a regular member,
 * and a purpose whose domainMaxLevel is L3 (`level-exceeds-executor`); a personal-instance session keeps its refusal.
 */
export function dataPreChecks(tool: DataToolDescriptor, input: { effectiveRoles: readonly string[] | null; callerRoles: readonly string[]; purpose: string; executor?: ExecutorLevelInput }): DataRefusalCode | undefined {
  // Spec 056 P1: the tool's role rule narrows the space's effective roles; one caller role must be in both (fail closed).
  const effective = toolEffectiveRoles(input.effectiveRoles, tool.data.toolRoles);
  if (effective === undefined || !rolesAllow(effective, input.callerRoles)) return 'role-not-allowed';
  if (!(tool.data.purposes as readonly string[]).includes(input.purpose)) return 'purpose-not-allowed';
  if (rank(tool.level) > rank(PERSONAL_MAX_LEVEL)) {
    const ex = input.executor;
    if (ex === undefined) return 'level-exceeds-personal-instance';
    if (!ex.inDomain || !ex.regularMember || ex.domainMaxLevel !== 'L3' || rank(tool.level) > rank('L3')) return 'level-exceeds-executor';
  }
  return undefined;
}

/**
 * The PDP allowlist input for a data tool (design 2.7): "allowed for every role" by the role check above, so the internal
 * name is added for each of the caller's roles; the PDP itself is unchanged.
 */
export function dataAllowlist(base: Record<string, string[]>, callerRoles: readonly string[], tool: ToolDescriptor): Record<string, string[]> {
  const out: Record<string, string[]> = { ...base };
  for (const r of callerRoles) out[r] = [...(base[r] ?? []), tool.name];
  return out;
}

/** Checks after the PDP (design 2.7 step 5): preset snapshot, then the data scope. */
export function dataPostChecks(tool: DataToolDescriptor, d: Decision, presetTools: readonly string[] | null): DataRefusalCode | undefined {
  // Coordinator decision 5: a non-empty preset snapshot lists the data tools it enables (`dp.<mount id>.<tool>`).
  if (presetTools !== null && presetTools.length > 0 && !presetTools.includes(tool.name)) return 'preset';
  // `none` or an unaccepted `claims` works only with the space scope (nominal for a data source, break-glass included).
  const claims = tool.data.scopeSupport === 'claims' && tool.data.claimsAccepted;
  if (!claims && d.scope !== 'space') return 'scope-unsupported';
  return undefined;
}

/** "Involves patient data" inputs of the data tools reachable in a space (design 2.7). */
export function dataReachableTools(tools: readonly DataToolDescriptor[]): ReachableTool[] {
  return tools.map((t) => ({ level: t.level, identifiers: Object.keys(t.identifiers ?? {}), handleParams: Object.keys(t.handleParams ?? {}) }));
}

/** Security L14: a composition with any data mount counts as executable third-party content. */
export const executableWithDataMounts = (executable: boolean, dataMounts: number): boolean => executable || dataMounts > 0;
