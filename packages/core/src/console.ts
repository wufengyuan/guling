// Admin console domain (spec 007): versioned space configuration, model catalogue, audit query.
// Structure is validated against the OpenAPI schemas at the edge (ADR-0015); here only semantic checks.
import { verifyAuditChain, type AuditRow, type AuditSink, type ChainCheck, directTransactor, type Transactor } from './audit.ts';
import { authorize, type Principal } from './authz.ts';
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
  /** `select … for share` on the named rows; returns the names that exist. */
  lockShared(tenantId: string, names: string[]): Promise<string[]>;
  /** `select … for update`; false when the model does not exist. */
  lockForDelete(tenantId: string, name: string): Promise<boolean>;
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

function normaliseConfig(raw: Record<string, unknown>): SpaceConfig {
  const c = { ...DEFAULT_SPACE_CONFIG, ...raw } as SpaceConfig & Record<string, unknown>;
  for (const key of RESERVED) delete c[key];
  return { presets: c.presets, modelRoute: c.modelRoute, toolAllowlist: c.toolAllowlist, defaultScope: c.defaultScope, defaultPurpose: c.defaultPurpose };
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
      const refs = [...new Set([input.config.modelRoute.orchestrator, input.config.modelRoute.executor].filter((n): n is string => n !== undefined))];
      const found = await this.models.lockShared(p.tenantId, refs);
      const missing = refs.filter((n) => !found.includes(n));
      if (missing.length > 0) throw new DomainError('invalid', `模型目录中没有：${missing.join('、')}`);
      const before = normaliseConfig(row.raw);
      const revision = row.revision + 1;
      await this.configs.write(p.tenantId, spaceId, input.config, revision);
      await this.audit.record({ type: 'space.config', tenantId: p.tenantId, actor: p.memberId, target: spaceId, before: { revision: row.revision }, after: { revision, changedKeys: changedKeys(before, input.config) } });
      return { revision, kernelVersion: typeof row.raw.kernelVersion === 'string' ? row.raw.kernelVersion : null, config: input.config };
    });
  }

  async listModels(p: Principal): Promise<ModelEntry[]> {
    authorize(p, 'model.list');
    return this.models.list(p.tenantId);
  }

  async putModel(p: Principal, entry: Omit<ModelEntry, 'updatedAt'>): Promise<ModelEntry> {
    authorize(p, 'model.manage');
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
      if (!(await this.models.lockForDelete(p.tenantId, name))) throw new DomainError('not-found', '模型不存在');
      const spaces = await this.models.referencedBy(p.tenantId, name);
      if (spaces.length > 0) throw new DomainError('conflict', '该模型正被空间的模型路由引用，请先修改这些空间的配置');
      await this.models.remove(p.tenantId, name);
      await this.audit.record({ type: 'model.removed', tenantId: p.tenantId, actor: p.memberId, target: name });
    });
  }

  async searchAudit(p: Principal, filter: AuditFilter): Promise<AuditEntryDto[]> {
    authorize(p, 'audit.read');
    return this.auditQuery.search(p.tenantId, { ...filter, limit: Math.min(Math.max(filter.limit ?? 50, 1), 100) });
  }

  async verifyAudit(p: Principal): Promise<ChainCheck> {
    authorize(p, 'audit.read');
    return verifyAuditChain(p.tenantId, await this.auditQuery.rows(p.tenantId));
  }
}
