// Spec 036 AC1 (design section 2): preset content, its canonical hash and validation. Pure functions; every entry point
// (save, submit, approve, session creation, trial) uses them. A preset can only narrow a session: tools ⊆ the space's
// allowlist union, models never weaken the egress property per role, and delegation is never enabled by a preset.
import { INTL, type HashFn } from '@guling/crypto';
import { forbiddenTool, possiblyEgress, type ModelEntry, type SpaceConfig } from '../console.ts';
import { DomainError } from '../errors.ts';
import { DEFAULT_MODEL } from '../model-gateway.ts';
import { checkPresetText } from './text-check.ts';

import type { PresetContent, PresetRoutes } from './types.ts';

export type { PresetContent, PresetRoutes } from './types.ts';

export const PRESET_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const PRESET_TOOL = /^[a-z][a-z0-9_-]{0,95}$/;
const MODEL_NAME = /^[a-z0-9][a-z0-9._-]{1,63}$/;
export const PRESET_LIMITS = { titleChars: 40, descriptionChars: 200, instructionsBytes: 8192, tools: 64, noteChars: 500, reasonChars: 200 } as const;
const CONTENT_KEYS = ['title', 'description', 'instructions', 'tools', 'routes'];
const ROUTE_KEYS = ['orchestrator', 'executor'];

export type PresetIssueCode = 'preset-content-invalid' | 'preset-tools-not-allowed' | 'preset-route-not-allowed';
export interface PresetIssue {
  code: PresetIssueCode;
  field: string;
  message: string;
}

/** A catalog entry as the rules need it (the gateway's backend declarations are not trusted from requests). */
export type CatalogModel = Pick<ModelEntry, 'name' | 'egress' | 'backend'>;

/** Content as stored and hashed: tools de-duplicated and sorted, routes with known keys only. */
export function normalizePresetContent(c: PresetContent): PresetContent {
  const routes: PresetRoutes = {
    ...(typeof c.routes?.orchestrator === 'string' ? { orchestrator: c.routes.orchestrator } : {}),
    ...(typeof c.routes?.executor === 'string' ? { executor: c.routes.executor } : {}),
  };
  return { title: c.title, description: c.description, instructions: c.instructions, tools: [...new Set(c.tools)].toSorted(), routes };
}

/** The suite's hash (spec 021 A9: SHA-256 intl, SM3 sm) over canonical JSON (sorted keys, sorted tools; text is not rewritten). Hex. */
export function presetContentHash(c: PresetContent, hash: HashFn = INTL.hash): string {
  const n = normalizePresetContent(c);
  const canonical = JSON.stringify({ description: n.description, instructions: n.instructions, routes: { ...(n.routes.executor !== undefined ? { executor: n.routes.executor } : {}), ...(n.routes.orchestrator !== undefined ? { orchestrator: n.routes.orchestrator } : {}) }, title: n.title, tools: n.tools });
  return hash.hex(Buffer.from(canonical, 'utf8'));
}

/**
 * Models a preset may use, per role (security review H1 / M1): the space's own model for that role, or an in-domain model.
 * A possibly-egress model never moves to another role, and without a space executor a preset cannot set one.
 */
export function eligibleRoutes(space: Pick<SpaceConfig, 'modelRoute'>, catalog: readonly CatalogModel[]): { orchestrator: Set<string>; executor: Set<string> } {
  const inDomain = catalog.filter((m) => !possiblyEgress(m)).map((m) => m.name);
  const orchestrator = new Set([space.modelRoute.orchestrator ?? DEFAULT_MODEL, ...inDomain]);
  const executor = space.modelRoute.executor === undefined ? new Set<string>() : new Set([space.modelRoute.executor, ...inDomain]);
  return { orchestrator, executor };
}

export function routeIssues(routes: PresetRoutes, space: Pick<SpaceConfig, 'modelRoute'>, catalog: readonly CatalogModel[]): PresetIssue[] {
  const eligible = eligibleRoutes(space, catalog);
  const issues: PresetIssue[] = [];
  if (routes.orchestrator !== undefined && !eligible.orchestrator.has(routes.orchestrator)) {
    issues.push({ code: 'preset-route-not-allowed', field: 'routes.orchestrator', message: '编排模型只能是本空间的编排模型或域内模型' });
  }
  if (routes.executor !== undefined && space.modelRoute.executor === undefined) {
    issues.push({ code: 'preset-route-not-allowed', field: 'routes.executor', message: '本空间未配置执行模型，preset 不能启用委派' });
  } else if (routes.executor !== undefined && !eligible.executor.has(routes.executor)) {
    issues.push({ code: 'preset-route-not-allowed', field: 'routes.executor', message: '执行模型只能是本空间的执行模型或域内模型' });
  }
  return issues;
}

/** Structure first (no patch, row config, unsafe capability or policy switch can even be expressed), then the rules. */
const bad = (field: string, message: string): PresetIssue[] => [{ code: 'preset-content-invalid', field, message }];
function structureIssues(raw: unknown): PresetIssue[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return bad('content', 'preset 内容格式不正确');
  const c = raw as Record<string, unknown>;
  const extra = Object.keys(c).filter((k) => !CONTENT_KEYS.includes(k));
  if (extra.length > 0) return bad('content', `preset 不接受这些字段：${extra.join('、')}`);
  if (typeof c.title !== 'string' || typeof c.description !== 'string' || typeof c.instructions !== 'string') return bad('content', 'preset 内容格式不正确');
  if (!Array.isArray(c.tools) || !c.tools.every((t) => typeof t === 'string' && PRESET_TOOL.test(t))) return bad('tools', '工具名格式不正确');
  if (c.tools.length > PRESET_LIMITS.tools) return bad('tools', `工具最多 ${PRESET_LIMITS.tools} 个`);
  const r = c.routes;
  if (r === null || typeof r !== 'object' || Array.isArray(r)) return bad('routes', '模型格式不正确');
  const routeExtra = Object.keys(r).filter((k) => !ROUTE_KEYS.includes(k));
  if (routeExtra.length > 0) return bad('routes', `模型只接受编排与执行两项：${routeExtra.join('、')}`);
  for (const [k, v] of Object.entries(r)) if (typeof v !== 'string' || !MODEL_NAME.test(v)) return bad(`routes.${k}`, '模型名格式不正确');
  return [];
}

/** Every AC1 check; an empty list passes. `catalog` is the tenant's model catalog (egress from the deployment). */
export function validatePreset(raw: PresetContent, space: Pick<SpaceConfig, 'modelRoute' | 'toolAllowlist'>, catalog: readonly CatalogModel[]): PresetIssue[] {
  const structure = structureIssues(raw);
  if (structure.length > 0) return structure;
  const c = normalizePresetContent(raw);
  const issues: PresetIssue[] = [];
  const text = (value: string, field: string, label: string, limits: Parameters<typeof checkPresetText>[2]) => {
    for (const message of checkPresetText(value, label, limits)) issues.push({ code: 'preset-content-invalid', field, message });
  };
  if (c.title.trim() === '') issues.push({ code: 'preset-content-invalid', field: 'title', message: '标题不能为空' });
  text(c.title, 'title', '标题', { maxChars: PRESET_LIMITS.titleChars });
  text(c.description, 'description', '描述', { maxChars: PRESET_LIMITS.descriptionChars });
  text(c.instructions, 'instructions', '说明', { maxBytes: PRESET_LIMITS.instructionsBytes });
  const allowed = new Set(Object.values(space.toolAllowlist).flat());
  const outside = c.tools.filter((t) => !allowed.has(t) || forbiddenTool(t));
  if (outside.length > 0) issues.push({ code: 'preset-tools-not-allowed', field: 'tools', message: `${outside.length} 个工具不在本空间开放的工具中` });
  issues.push(...routeIssues(c.routes, space, catalog));
  return issues;
}

/** Throws the first problem class as 400 with all messages (Chinese, no echo of matched text). */
export function assertPresetValid(c: PresetContent, space: Pick<SpaceConfig, 'modelRoute' | 'toolAllowlist'>, catalog: readonly CatalogModel[]): void {
  const issues = validatePreset(c, space, catalog);
  if (issues.length === 0) return;
  throw new DomainError('invalid', issues.map((i) => i.message).join('；'), { publicCode: issues[0]!.code, details: issues.map((i) => `${i.field}：${i.message}`) });
}

/**
 * Session-time route check (session creation, trial, evaluation): with the space configuration and catalog of NOW,
 * on the session's route snapshot too. 409 `preset-route-unavailable`.
 */
export function assertRoutesUsable(routes: PresetRoutes, space: Pick<SpaceConfig, 'modelRoute'>, catalog: readonly CatalogModel[]): void {
  if (routeIssues(routes, space, catalog).length > 0) throw new DomainError('conflict', '该 preset 的模型已不可用，请联系空间负责人', { publicCode: 'preset-route-unavailable' });
}

export function assertPresetName(name: string): void {
  if (!PRESET_NAME.test(name) || name === 'default') throw new DomainError('invalid', '名称只能用小写字母、数字、下划线与连字符，且不能为 default', { publicCode: 'preset-content-invalid' });
}

/** Free text of reviewers and owners (reject note, retire reason): the same text check. */
export function assertPresetNote(note: string, label: string, maxChars: number): void {
  const problems = checkPresetText(note, label, { maxChars });
  if (note.trim() === '') problems.push(`${label}不能为空`);
  if (problems.length > 0) throw new DomainError('invalid', problems.join('；'), { publicCode: 'preset-content-invalid' });
}
