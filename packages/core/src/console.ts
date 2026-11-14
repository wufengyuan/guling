// Admin console domain (spec 007): versioned space configuration, model catalogue, audit query.
// Structure is validated against the OpenAPI schemas at the edge (ADR-0015); here only semantic checks.
import { verifyAuditChain, type AuditRow, type AuditSink, type ChainCheck, directTransactor, type Transactor } from './audit.ts';
import { authorize, can, type Principal } from './authz.ts';
import { DomainError } from './errors.ts';
import type { Purpose } from './sessions.ts';

export interface SpaceConfig {
  presets: string[];
  modelRoute: { orchestrator?: string; executor?: string };
  toolAllowlist: Record<string, string[]>;
  defaultScope: 'own' | 'space';
  defaultPurpose: Purpose;
}

export const DEFAULT_SPACE_CONFIG: SpaceConfig = { presets: [], modelRoute: {}, toolAllowlist: {}, defaultScope: 'own', defaultPurpose: 'clinical' };

/** Reserved key inside `spaces.config`: written only by setSpaceKernel. */
const RESERVED = ['kernelVersion'] as const;

export interface SpaceConfigVersion {
  revision: number;
  kernelVersion: string | null;
  config: SpaceConfig;
}

export interface SpaceConfigStore {
  /** Locks the space row (inside the caller's transaction); undefined when missing or hidden by RLS. */
  lockForUpdate(tenantId: string, spaceId: string): Promise<{ raw: Record<string, unknown>; revision: number } | undefined>;
  read(tenantId: string, spaceId: string): Promise<{ raw: Record<string, unknown>; revision: number } | undefined>;
  /** Writes the config keeping reserved keys, sets revision + 1. */
  write(tenantId: string, spaceId: string, config: SpaceConfig, newRevision: number): Promise<void>;
}

export interface ModelEntry {
  name: string;
  backend: 'sim' | 'ollama' | 'deepseek' | 'openai-compatible';
  backendModel: string;
  egress: boolean;
  keyRef: string | null;
  updatedAt: Date;
}

export interface ModelCatalogStore {
  list(tenantId: string): Promise<ModelEntry[]>;
  upsert(tenantId: string, entry: Omit<ModelEntry, 'updatedAt'>, by: string): Promise<ModelEntry>;
  /** `select … for share` on the named rows; returns the rows that exist. */
  lockShared(tenantId: string, names: string[]): Promise<{ name: string; egress: boolean }[]>;
  /** `select … for update`; the locked row, undefined when the model does not exist. */
  lockForDelete(tenantId: string, name: string): Promise<ModelEntry | undefined>;
  /** Ids of spaces whose modelRoute references the model. */
  referencedBy(tenantId: string, name: string): Promise<string[]>;
  remove(tenantId: string, name: string): Promise<void>;
}

export interface AuditFilter {
  type?: string;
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
  return { presets: isStringArray(c.presets) ? [...c.presets] : [], modelRoute, toolAllowlist, defaultScope: c.defaultScope, defaultPurpose: c.defaultPurpose };
}

/** The stored configuration with defaults filled in (tool bus PEP, spec 010). */
export function spaceConfigOf(raw: Record<string, unknown>): SpaceConfig {
  return normaliseConfig(raw);
}

const changedKeys = (before: SpaceConfig, after: SpaceConfig): string[] =>
  (Object.keys(DEFAULT_SPACE_CONFIG) as (keyof SpaceConfig)[]).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]));

export class ConsoleService {
  private readonly configs: SpaceConfigStore;
  private readonly models: ModelCatalogStore;
  private readonly auditQuery: AuditQueryStore;
  private readonly audit: AuditSink;
  private readonly tx: Transactor;

  constructor(deps: { configs: SpaceConfigStore; models: ModelCatalogStore; auditQuery: AuditQueryStore; audit: AuditSink; tx?: Transactor }) {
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
    return { revision: row.revision, kernelVersion: typeof row.raw.kernelVersion === 'string' ? row.raw.kernelVersion : null, config: normaliseConfig(row.raw) };
  }

  /** Spec 007 AC4: optimistic concurrency on the revision; model routes must exist; kernelVersion is preserved. */
  async putSpaceConfig(p: Principal, spaceId: string, input: { revision: number; config: SpaceConfig }): Promise<SpaceConfigVersion> {
    authorize(p, 'space.update', { spaceId });
    return this.tx.inTenant(p.tenantId, async () => {
      const row = await this.configs.lockForUpdate(p.tenantId, spaceId);
      if (row === undefined) throw new DomainError('not-found', '空间不存在');
      if (row.revision !== input.revision) throw new DomainError('conflict', '配置已被他人修改，请刷新后重试');
      // Rebuild from known keys only: nothing else (reserved keys included) reaches the stored config.
      const config: SpaceConfig = normaliseConfig(input.config as unknown as Record<string, unknown>);
      const banned = Object.values(config.toolAllowlist).flat().filter(forbiddenTool);
      if (banned.length > 0) throw new DomainError('invalid', `平台禁止在空间中开放这些工具：${[...new Set(banned)].join('、')}`);
      const refs = [...new Set([config.modelRoute.orchestrator, config.modelRoute.executor].filter((n): n is string => n !== undefined))];
      const found = await this.models.lockShared(p.tenantId, refs);
      const missing = refs.filter((n) => !found.some((m) => m.name === n));
      if (missing.length > 0) throw new DomainError('invalid', `模型目录中没有：${missing.join('、')}`);
      const before = normaliseConfig(row.raw);
      // Newly routing a role to an egress model sends space data out of the domain: tenant admins only (M3).
      const egress = new Set(found.filter((m) => m.egress).map((m) => m.name));
      for (const role of ['orchestrator', 'executor'] as const) {
        const target = config.modelRoute[role];
        if (target !== undefined && target !== before.modelRoute[role] && egress.has(target)) authorize(p, 'model.manage');
      }
      const revision = row.revision + 1;
      await this.configs.write(p.tenantId, spaceId, config, revision);
      await this.audit.record({ type: 'space.config', tenantId: p.tenantId, actor: p.memberId, target: spaceId, before: { revision: row.revision }, after: { revision, changedKeys: changedKeys(before, config) } });
      return { revision, kernelVersion: typeof row.raw.kernelVersion === 'string' ? row.raw.kernelVersion : null, config };
    });
  }

  async listModels(p: Principal): Promise<ModelEntry[]> {
    authorize(p, 'model.list');
    const all = await this.models.list(p.tenantId);
    // Space owners pick routes; where the key lives is the tenant admin's business (L5).
    return can(p, 'model.manage') ? all : all.map((m) => ({ ...m, keyRef: null }));
  }

  async putModel(p: Principal, entry: Omit<ModelEntry, 'updatedAt'>): Promise<ModelEntry> {
    authorize(p, 'model.manage');
    // Semantic check first (clear 400); the database constraints stay as the second line.
    if ((entry.backend === 'sim' || entry.backend === 'ollama') && entry.egress) throw new DomainError('invalid', `${entry.backend} 后端在域内运行，不能标为出域`);
    if (entry.backend === 'deepseek' && !entry.egress) throw new DomainError('invalid', 'deepseek 后端是云端模型，必须标为出域');
    if (entry.keyRef !== null) {
      const prefix = keyRefPrefix(p.tenantId);
      if (!entry.keyRef.startsWith(prefix) || !KEY_REF_TAIL.test(entry.keyRef.slice(prefix.length))) {
        throw new DomainError('invalid', `密钥引用必须是本租户的 OpenBao 路径：${prefix}<名称>（名称为小写字母、数字或连字符）`);
      }
    }
    return this.tx.inTenant(p.tenantId, async () => {
      const saved = await this.models.upsert(p.tenantId, entry, p.memberId);
      await this.audit.record({ type: 'model.upserted', tenantId: p.tenantId, actor: p.memberId, target: entry.name, after: { backend: entry.backend, egress: entry.egress, keyRef: entry.keyRef } });
      return saved;
    });
  }

  /** Lock order with putSpaceConfig (exclusive here, shared there) leaves no dangling route. */
  async removeModel(p: Principal, name: string): Promise<void> {
    authorize(p, 'model.manage');
    await this.tx.inTenant(p.tenantId, async () => {
      const existing = await this.models.lockForDelete(p.tenantId, name);
      if (existing === undefined) throw new DomainError('not-found', '模型不存在');
      const spaces = await this.models.referencedBy(p.tenantId, name);
      if (spaces.length > 0) throw new DomainError('conflict', '该模型正被空间的模型路由引用，请先修改这些空间的配置');
      await this.models.remove(p.tenantId, name);
      await this.audit.record({ type: 'model.removed', tenantId: p.tenantId, actor: p.memberId, target: name, before: { backend: existing.backend, egress: existing.egress, keyRef: existing.keyRef } });
    });
  }

  async searchAudit(p: Principal, filter: AuditFilter): Promise<AuditEntryDto[]> {
    authorize(p, 'audit.read');
    return this.auditQuery.search(p.tenantId, { ...filter, limit: Math.min(Math.max(filter.limit ?? 50, 1), 100) });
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
    const scan = (async () => verifyAuditChain(p.tenantId, await this.auditQuery.rows(p.tenantId)))();
    const run = Promise.race([scan, timeout]).finally(() => {
      clearTimeout(timer);
      this.verifying.delete(p.tenantId);
    });
    this.verifying.set(p.tenantId, run);
    return run;
  }
}
