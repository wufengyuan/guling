// Tenant model providers (spec 054): DSH-style "设置 › 模型" — a tenant admin adds a provider (type, name, base URL, API
// key) and its models; members see what they can use and pick a default model. Each provider model is a model catalog
// row (backend `tp-<id>`, always egress, key_ref on the tenant's own OpenBao path) kept in step here, in the same tenant
// transaction as the provider row and the audit. The key is write-only: it goes to OpenBao and nowhere else.
import { directTransactor, type AuditSink, type Transactor } from './audit.ts';
import { authorize, can, type Principal } from './authz.ts';
import { possiblyEgress, type ModelCatalogStore, type ModelEntry } from './console.ts';
import { DomainError } from './errors.ts';
import { CONTROL, ID_BASE, MAX_PROVIDER_MODELS, MODEL_NAME, overrideKeyName, PROVIDER_BACKEND_PREFIX, PROVIDER_ID, PROVIDER_KINDS, isProviderBackend, providerBackend, providerKeyRef, providerUrlProblem, type ProviderKind } from './model-provider-rules.ts';

export { DEFAULT_BASE_URL, MAX_PROVIDER_MODELS, PROVIDER_BACKEND_PREFIX, PROVIDER_ID, PROVIDER_KINDS, assertNotProviderManaged, isProviderBackend, providerBackend, providerKeyRef, providerUrlProblem, type ProviderKind } from './model-provider-rules.ts';

/** The catalog name of a provider model: `<id>.<model>` lower-cased, other characters as `-`, at most 64 characters. */
export function providerModelName(id: string, backendModel: string): string {
  const tail = backendModel.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '');
  return `${id}.${tail}`.slice(0, 64).replace(/[^a-z0-9]+$/, '');
}

/** 8–4096 characters, no whitespace or control characters (the `secrets:model-key` rule, relaxed in length). */
export const apiKeyOk = (v: unknown): v is string => typeof v === 'string' && v.length >= 8 && v.length <= 4096 && !/[\s\p{Cc}\p{Cf}]/u.test(v);
const modelIdOk = (m: unknown): m is string => typeof m === 'string' && m.length >= 1 && m.length <= 128 && !/[\s]/.test(m) && !CONTROL.test(m);

/** A label for the catalog models of a deployment backend (spec 054: `claude` via `claude-gate` → "anthropic / Claude"). */
export function platformProviderLabel(backend: string, backendModels: readonly string[]): string {
  const all = backendModels.join(' ').toLowerCase();
  if (/claude/.test(all)) return 'anthropic / Claude';
  if (/deepseek/.test(all)) return 'DeepSeek';
  if (/qwen/.test(all)) return '通义千问 / Qwen';
  if (/\bgpt|\bo[134]\b/.test(all)) return 'OpenAI';
  return backend;
}

export interface ProviderRecord {
  id: string;
  kind: ProviderKind;
  displayName: string;
  baseUrl: string;
  keyVersion: number;
  updatedAt: Date;
}
export interface ProviderStatusRecord {
  provider: string;
  ok: boolean;
  code: string;
  model: string;
  testedAt: Date;
}
export interface ModelProviderStore {
  list(tenantId: string): Promise<ProviderRecord[]>;
  /** `for update` inside the caller's transaction. */
  lock(tenantId: string, id: string): Promise<ProviderRecord | undefined>;
  insert(tenantId: string, r: { id: string; kind: ProviderKind; displayName: string; baseUrl: string }, by: string): Promise<ProviderRecord>;
  update(tenantId: string, id: string, patch: { displayName?: string; baseUrl?: string; bumpKey?: boolean }, by: string): Promise<ProviderRecord>;
  remove(tenantId: string, id: string): Promise<void>;
  statuses(tenantId: string): Promise<ProviderStatusRecord[]>;
  setStatus(tenantId: string, s: Omit<ProviderStatusRecord, 'testedAt'>, by: string): Promise<ProviderStatusRecord>;
  removeStatus(tenantId: string, provider: string): Promise<void>;
  defaultModel(tenantId: string, memberId: string): Promise<string | undefined>;
  setDefaultModel(tenantId: string, memberId: string, model: string | null): Promise<void>;
  /** Deployment backends the tenant has its own key for (`model_backend_keys`). */
  backendKeys(tenantId: string): Promise<string[]>;
  /** Records (or re-versions) the tenant's key override of a deployment backend. */
  setBackendKey(tenantId: string, backend: string, by: string): Promise<void>;
}
/** OpenBao `kv/guling/<tenant>/models/<name>` (field `apiKey`): write and delete only — never read. Errors never carry the key. */
export interface ProviderKeyStore {
  write(tenantId: string, name: string, apiKey: string): Promise<void>;
  remove(tenantId: string, name: string): Promise<void>;
}
export interface ProviderProbeResult {
  ok: boolean;
  code: string;
  models?: string[];
  ms?: number;
}
/** The model gateway's internal `/internal/providers` (the only component on the egress network). */
export interface ProviderProbe {
  models(tenantId: string, providerId: string): Promise<ProviderProbeResult>;
  test(tenantId: string, model: string): Promise<ProviderProbeResult>;
}

export interface ProviderModelView {
  name: string;
  backendModel: string;
  egress: boolean;
}
export interface ProviderView {
  key: string;
  id?: string;
  source: 'tenant' | 'platform';
  kind?: ProviderKind;
  displayName: string;
  baseUrl?: string;
  models: ProviderModelView[];
  status: { state: 'ok' | 'failed' | 'untested'; code?: string; model?: string; testedAt?: string };
  updatedAt?: string;
  /** Platform rows: the tenant admin may set the tenant's own key (deployment backend with `auth: tenant`). */
  keyEditable?: boolean;
  /** Platform rows: the tenant's own key replaces the deployment's key reference. */
  keyOverridden?: boolean;
}
export interface ProvidersView {
  canManage: boolean;
  providers: ProviderView[];
  defaultModel: string | null;
  spaceDefault?: string;
}

const RESULT_CODE = /^[a-z][a-z0-9-]{1,39}$/;
const notFound = () => new DomainError('not-found', '模型提供商不存在', { publicCode: 'not-found' });
const invalid = (message: string) => new DomainError('invalid', message, { publicCode: 'provider-invalid' });
const keyStoreUnavailable = () => new DomainError('unavailable', '密钥服务暂不可用，未保存；请稍后重试，持续出现请联系运维检查 OpenBao', { publicCode: 'credential-store-unavailable' });
const probeUnavailable = () => new DomainError('unavailable', '模型网关暂不可用，请稍后重试', { publicCode: 'provider-gateway-unavailable' });
const auditFailed = () => new DomainError('unavailable', '审计暂不可用，操作未生效', { publicCode: 'audit-unavailable' });
const originOf = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

export interface ModelProviderDeps {
  store: ModelProviderStore;
  catalog: ModelCatalogStore;
  audit: AuditSink;
  tx?: Transactor;
  /** Absent (file secrets backend): adding or re-keying answers 503 credential-store-unavailable. */
  keys?: ProviderKeyStore;
  /** Absent (no gateway internal URL): discovery and tests answer 503. */
  probe?: ProviderProbe;
  tenancy: { assertCanEnterSpace(p: Principal, spaceId: string): Promise<unknown>; spacesOf(tenantId: string): Promise<{ id: string; name: string }[]> };
  /** The models a session of the space may use (its kernel profile) and the space default. */
  available(tenantId: string, spaceId: string): Promise<{ ids: string[]; spaceDefault: string }>;
  /** The deployment's backends (names and egress), for the platform rows' "possibly egress". */
  backends?: ReadonlyMap<string, { egress: boolean; auth?: string }>;
  /** GULING_DEPLOYMENT=compose-dev: plain http base URLs allowed (synthetic data only). */
  dev: boolean;
  log?: (e: Record<string, unknown>) => void;
}

export class ModelProviderService {
  private readonly d: ModelProviderDeps;
  private readonly tx: Transactor;
  constructor(deps: ModelProviderDeps) {
    this.d = deps;
    this.tx = deps.tx ?? directTransactor;
  }

  private log(e: Record<string, unknown>): void {
    this.d.log?.(e);
  }

  /** Audit inside the caller's transaction; any failure refuses (and rolls the transaction back). */
  private async record(p: Principal, type: string, target: string, after: Record<string, unknown>, before?: Record<string, unknown>): Promise<void> {
    try {
      await this.d.audit.record({ type, tenantId: p.tenantId, actor: p.memberId, target, after, ...(before === undefined ? {} : { before }) });
    } catch {
      throw auditFailed();
    }
  }

  async view(p: Principal, spaceId?: string): Promise<ProvidersView> {
    const canManage = can(p, 'model.manage');
    let available: { ids: string[]; spaceDefault: string } | undefined;
    if (spaceId !== undefined) {
      await this.d.tenancy.assertCanEnterSpace(p, spaceId);
      available = await this.d.available(p.tenantId, spaceId);
    } else if (!canManage) throw new DomainError('invalid', '请指定空间', { publicCode: 'invalid' });
    const [catalog, providers, statuses, defaultModel, overrides] = await Promise.all([this.d.catalog.list(p.tenantId), this.d.store.list(p.tenantId), this.d.store.statuses(p.tenantId), this.d.store.defaultModel(p.tenantId, p.memberId), canManage ? this.d.store.backendKeys(p.tenantId) : Promise.resolve([] as string[])]);
    const status = new Map(statuses.map((s) => [s.provider, s]));
    const statusOf = (key: string): ProviderView['status'] => {
      const s = status.get(key);
      return s === undefined ? { state: 'untested' } : { state: s.ok ? 'ok' : 'failed', code: s.code, model: s.model, testedAt: s.testedAt.toISOString() };
    };
    // Members see only what their space's sessions may use; admins see everything of the tenant.
    const visible = (m: ModelEntry) => canManage || available === undefined || available.ids.includes(m.name);
    const modelView = (m: ModelEntry): ProviderModelView => ({ name: m.name, backendModel: m.backendModel, egress: isProviderBackend(m.backend) || possiblyEgress(m, this.d.backends) });
    const out: ProviderView[] = [];
    for (const r of providers) {
      const key = providerBackend(r.id);
      const models = catalog.filter((m) => m.backend === key && visible(m)).map(modelView);
      if (!canManage && models.length === 0) continue;
      out.push({ key, id: r.id, source: 'tenant', kind: r.kind, displayName: r.displayName, ...(canManage ? { baseUrl: r.baseUrl } : {}), models, status: statusOf(key), updatedAt: r.updatedAt.toISOString() });
    }
    const platform = new Map<string, ModelEntry[]>();
    for (const m of catalog) if (!isProviderBackend(m.backend) && visible(m)) platform.set(m.backend, [...(platform.get(m.backend) ?? []), m]);
    for (const [backend, rows] of [...platform].toSorted((a, b) => a[0].localeCompare(b[0]))) {
      out.push({ key: backend, source: 'platform', displayName: platformProviderLabel(backend, rows.map((m) => m.backendModel)), models: rows.map(modelView), status: statusOf(backend), ...(canManage ? { keyEditable: this.keyEditable(backend), keyOverridden: overrides.includes(backend) } : {}) });
    }
    return { canManage, providers: out, defaultModel: defaultModel ?? null, ...(available === undefined ? {} : { spaceDefault: available.spaceDefault }) };
  }

  private checkModels(models: unknown): string[] {
    if (models === undefined) return [];
    if (!Array.isArray(models) || models.length > MAX_PROVIDER_MODELS || !models.every(modelIdOk)) throw invalid(`模型名不合规：最多 ${MAX_PROVIDER_MODELS} 个，每个 1–128 个字符，不含空白`);
    return [...new Set(models)];
  }

  private checkName(v: unknown): string {
    const name = typeof v === 'string' ? v.trim() : '';
    if (name.length < 1 || name.length > 64 || CONTROL.test(name)) throw invalid('显示名为 1–64 个字符');
    return name;
  }

  private checkUrl(v: unknown): string {
    const url = typeof v === 'string' ? v.trim().replace(/\/+$/, '') : '';
    const problem = providerUrlProblem(url, this.d.dev);
    if (problem !== undefined) throw new DomainError('invalid', problem, { publicCode: 'provider-url-invalid' });
    return url;
  }

  /**
   * The provider's catalog rows follow `models` (backend model names): new ones are added, missing ones removed unless a
   * space routes to them (409 provider-in-use). A name taken by another catalog entry is refused (409 provider-exists).
   */
  private async syncModels(p: Principal, id: string, models: string[]): Promise<{ added: number; removed: number }> {
    const key = providerBackend(id);
    const catalog = await this.d.catalog.list(p.tenantId);
    const mine = catalog.filter((m) => m.backend === key);
    const wanted = new Map<string, string>();
    for (const bm of models) {
      const name = providerModelName(id, bm);
      if (!MODEL_NAME.test(name)) throw invalid(`模型名 ${bm.slice(0, 64)} 无法转为目录名`);
      if (wanted.has(name) && wanted.get(name) !== bm) throw invalid(`模型 ${bm.slice(0, 64)} 与 ${wanted.get(name)!.slice(0, 64)} 的目录名相同`);
      wanted.set(name, bm);
    }
    let removed = 0;
    for (const m of mine) {
      if (wanted.get(m.name) === m.backendModel) continue;
      const spaces = await this.d.catalog.referencedBy(p.tenantId, m.name);
      if (spaces.length > 0) throw new DomainError('conflict', `模型 ${m.name} 正被空间的模型路由引用，请先修改这些空间的配置`, { publicCode: 'provider-in-use', details: spaces.map((s) => `${s.name}（${s.id}）`) });
      await this.d.catalog.remove(p.tenantId, m.name);
      removed++;
    }
    let added = 0;
    for (const [name, bm] of wanted) {
      const existing = catalog.find((m) => m.name === name);
      if (existing !== undefined && existing.backend !== key) throw new DomainError('conflict', `模型目录中已有 ${name}`, { publicCode: 'provider-exists' });
      if (existing !== undefined && existing.backendModel === bm) continue;
      await this.d.catalog.upsert(p.tenantId, { name, backend: key, backendModel: bm, egress: true, keyRef: providerKeyRef(p.tenantId, id) }, p.memberId);
      added++;
    }
    return { added, removed };
  }

  /**
   * Security review M3: provider models are usable in every space of the tenant (always egress, reviewed). Adding models
   * names the spaces first — 409 egress-confirmation-required until the admin confirms; the audit records them.
   */
  private async confirmSpaces(p: Principal, adding: number, confirmEgress: unknown): Promise<string[]> {
    if (adding === 0) return [];
    const spaces = await this.d.tenancy.spacesOf(p.tenantId);
    if (spaces.length > 0 && confirmEgress !== true) {
      throw new DomainError('conflict', '这些模型在域外：保存后本单位以下空间的成员都可以选用（请求仍经出域网关逐次检查）；确认后才会保存', { publicCode: 'egress-confirmation-required', details: spaces.slice(0, 50).map((x) => `${x.name}（${x.id}）`) });
    }
    return spaces.map((x) => x.id);
  }

  async create(p: Principal, input: { kind?: unknown; displayName?: unknown; baseUrl?: unknown; apiKey?: unknown; models?: unknown; confirmEgress?: unknown }): Promise<ProviderView> {
    authorize(p, 'model.manage');
    if (typeof input.kind !== 'string' || !(PROVIDER_KINDS as readonly string[]).includes(input.kind)) throw invalid('类型必须是 OpenAI 兼容、Anthropic 兼容或 DeepSeek');
    const kind = input.kind as ProviderKind;
    const displayName = this.checkName(input.displayName);
    const baseUrl = this.checkUrl(input.baseUrl);
    if (!apiKeyOk(input.apiKey)) throw invalid('API 密钥为 8–4096 个字符，不含空格、换行等空白或控制字符');
    const apiKey = input.apiKey;
    const models = this.checkModels(input.models);
    const keys = this.d.keys;
    if (keys === undefined) throw keyStoreUnavailable();
    const affected = await this.confirmSpaces(p, models.length, input.confirmEgress);
    const created = await this.tx.inTenant(p.tenantId, async () => {
      const taken = new Set((await this.d.store.list(p.tenantId)).map((r) => r.id));
      const base = ID_BASE[kind];
      let id = base;
      for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
      if (!PROVIDER_ID.test(id)) throw invalid('提供商过多');
      const row = await this.d.store.insert(p.tenantId, { id, kind, displayName, baseUrl }, p.memberId);
      const sync = await this.syncModels(p, id, models);
      await this.record(p, 'model-provider.created', providerBackend(id), { id, kind, displayName, host: hostOf(baseUrl), models: sync.added, ...(affected.length > 0 ? { affectedSpaces: affected } : {}) });
      // Last: a failed write rolls the provider row and the audit back. The key never leaves this call.
      try {
        await keys.write(p.tenantId, providerBackend(id), apiKey);
      } catch {
        throw keyStoreUnavailable();
      }
      return row;
    });
    this.log({ event: 'model-provider.created', tenantId: p.tenantId, provider: created.id });
    return this.one(p, created.id);
  }

  /** A deployment backend whose key is the tenant's (`auth: tenant`): its tenant admin may set the key (write-only). */
  private keyEditable(backend: string): boolean {
    return !isProviderBackend(backend) && this.d.backends?.get(backend)?.auth === 'tenant';
  }

  /**
   * Spec 054: the tenant's own key for a platform row. Written to `kv/guling/<tenant>/models/tp-o-<backend>`; the gateway
   * uses it in place of the catalog key_ref from the next request on (versioned). `auth: platform` keys are the platform
   * admin's (`pnpm secrets:platform`, read by the gateway at start-up) and are refused here.
   */
  private async overrideKey(p: Principal, backend: string, patch: { displayName?: unknown; baseUrl?: unknown; apiKey?: unknown; models?: unknown }): Promise<ProviderView> {
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(backend) || !(await this.d.catalog.list(p.tenantId)).some((m) => m.backend === backend)) throw notFound();
    if (!this.keyEditable(backend)) throw new DomainError('invalid', '该平台提供商的密钥由平台管理员配置，不能在此修改', { publicCode: 'provider-managed' });
    if (patch.displayName !== undefined || patch.baseUrl !== undefined || patch.models !== undefined) throw new DomainError('invalid', '平台提供的模型只能修改本单位使用的 API 密钥', { publicCode: 'provider-managed' });
    if (!apiKeyOk(patch.apiKey)) throw invalid('API 密钥为 8–4096 个字符，不含空格、换行等空白或控制字符');
    const keys = this.d.keys;
    if (keys === undefined) throw keyStoreUnavailable();
    await this.tx.inTenant(p.tenantId, async () => {
      await this.d.store.setBackendKey(p.tenantId, backend, p.memberId);
      await this.d.store.removeStatus(p.tenantId, backend);
      await this.record(p, 'model-provider.key-overridden', backend, { backend });
      try {
        await keys.write(p.tenantId, overrideKeyName(backend), patch.apiKey as string);
      } catch {
        throw keyStoreUnavailable();
      }
    });
    this.log({ event: 'model-provider.key-overridden', tenantId: p.tenantId, backend });
    const v = (await this.view(p)).providers.find((x) => x.key === backend);
    if (v === undefined) throw notFound();
    return v;
  }

  async update(p: Principal, key: string, patch: { displayName?: unknown; baseUrl?: unknown; apiKey?: unknown; models?: unknown; confirmEgress?: unknown }): Promise<ProviderView> {
    authorize(p, 'model.manage');
    if (!isProviderBackend(key)) return this.overrideKey(p, key, patch);
    const id = this.idOf(key);
    const displayName = patch.displayName === undefined ? undefined : this.checkName(patch.displayName);
    const baseUrl = patch.baseUrl === undefined ? undefined : this.checkUrl(patch.baseUrl);
    const rekey = patch.apiKey !== undefined && patch.apiKey !== '';
    if (rekey && !apiKeyOk(patch.apiKey)) throw invalid('API 密钥为 8–4096 个字符，不含空格、换行等空白或控制字符');
    const models = patch.models === undefined ? undefined : this.checkModels(patch.models);
    const keys = this.d.keys;
    if (rekey && keys === undefined) throw keyStoreUnavailable();
    const current = (await this.d.store.list(p.tenantId)).find((r) => r.id === id);
    if (current === undefined) throw notFound();
    // Security review M2: the stored key never follows the provider to another origin — a new address needs a new key.
    if (baseUrl !== undefined && originOf(baseUrl) !== originOf(current.baseUrl) && !rekey) throw new DomainError('invalid', '修改了 Base URL 的主机，请同时重新填写 API 密钥', { publicCode: 'provider-key-required' });
    const existing = new Set((await this.d.catalog.list(p.tenantId)).filter((m) => m.backend === providerBackend(id)).map((m) => m.backendModel));
    const affected = await this.confirmSpaces(p, (models ?? []).filter((m) => !existing.has(m)).length, patch.confirmEgress);
    await this.tx.inTenant(p.tenantId, async () => {
      const before = await this.d.store.lock(p.tenantId, id);
      if (before === undefined) throw notFound();
      if (baseUrl !== undefined && originOf(baseUrl) !== originOf(before.baseUrl) && !rekey) throw new DomainError('invalid', '修改了 Base URL 的主机，请同时重新填写 API 密钥', { publicCode: 'provider-key-required' });
      if (displayName !== undefined || baseUrl !== undefined || rekey) await this.d.store.update(p.tenantId, id, { ...(displayName === undefined ? {} : { displayName }), ...(baseUrl === undefined ? {} : { baseUrl }), ...(rekey ? { bumpKey: true } : {}) }, p.memberId);
      const sync = models === undefined ? undefined : await this.syncModels(p, id, models);
      // A new address or key makes the last test meaningless: the dot turns red until tested again.
      if (baseUrl !== undefined || rekey) await this.d.store.removeStatus(p.tenantId, providerBackend(id));
      await this.record(p, 'model-provider.updated', providerBackend(id), {
        id, ...(displayName === undefined ? {} : { displayName }), ...(baseUrl === undefined ? {} : { host: hostOf(baseUrl) }), keyChanged: rekey, ...(sync === undefined ? {} : { modelsAdded: sync.added, modelsRemoved: sync.removed }), ...(affected.length > 0 ? { affectedSpaces: affected } : {}),
      }, { displayName: before.displayName, host: hostOf(before.baseUrl) });
      if (rekey) {
        try {
          await keys!.write(p.tenantId, providerBackend(id), patch.apiKey as string);
        } catch {
          throw keyStoreUnavailable();
        }
      }
    });
    this.log({ event: 'model-provider.updated', tenantId: p.tenantId, provider: id });
    return this.one(p, id);
  }

  async remove(p: Principal, key: string): Promise<void> {
    authorize(p, 'model.manage');
    const id = this.idOf(key);
    const keys = this.d.keys;
    if (keys === undefined) throw keyStoreUnavailable();
    await this.tx.inTenant(p.tenantId, async () => {
      const before = await this.d.store.lock(p.tenantId, id);
      if (before === undefined) throw notFound();
      await this.syncModels(p, id, []);
      await this.d.store.removeStatus(p.tenantId, providerBackend(id));
      await this.d.store.remove(p.tenantId, id);
      await this.record(p, 'model-provider.deleted', providerBackend(id), { id }, { kind: before.kind, displayName: before.displayName, host: hostOf(before.baseUrl) });
      try {
        await keys.remove(p.tenantId, providerBackend(id));
      } catch {
        throw keyStoreUnavailable();
      }
    });
    this.log({ event: 'model-provider.deleted', tenantId: p.tenantId, provider: id });
  }

  /** GET {base}/models through the gateway; audited first (an audit failure refuses before anything leaves). */
  async discover(p: Principal, key: string): Promise<{ ok: boolean; code: string; models: string[] }> {
    authorize(p, 'model.manage');
    const id = this.idOf(key);
    const row = (await this.d.store.list(p.tenantId)).find((r) => r.id === id);
    if (row === undefined) throw notFound();
    if (!(await this.d.catalog.getEgress(p.tenantId))) return { ok: false, code: 'egress-off', models: [] };
    if (this.d.probe === undefined) throw probeUnavailable();
    await this.tx.inTenant(p.tenantId, () => this.record(p, 'model-provider.discovered', key, { id, host: hostOf(row.baseUrl) }));
    let r: ProviderProbeResult;
    try {
      r = await this.d.probe.models(p.tenantId, id);
    } catch {
      throw probeUnavailable();
    }
    const models = r.ok && Array.isArray(r.models) ? r.models.filter(modelIdOk).slice(0, 500) : [];
    return { ok: r.ok, code: RESULT_CODE.test(r.code) ? r.code : 'bad-response', models };
  }

  /**
   * One constant request through the gateway (`ping`, max_tokens 1). The result and its audit are written together; an
   * audit failure keeps the previous status and refuses (503).
   */
  async test(p: Principal, key: string, model?: string): Promise<ProviderView['status']> {
    authorize(p, 'model.manage');
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(key)) throw notFound();
    const catalog = await this.d.catalog.list(p.tenantId);
    if (isProviderBackend(key) && !(await this.d.store.list(p.tenantId)).some((r) => providerBackend(r.id) === key)) throw notFound();
    const rows = catalog.filter((m) => m.backend === key);
    if (rows.length === 0) throw isProviderBackend(key) ? invalid('请先为该提供商添加模型') : notFound();
    const target = model === undefined ? rows[0]! : rows.find((m) => m.name === model);
    if (target === undefined) throw invalid('该模型不属于此提供商');
    let r: ProviderProbeResult;
    if (possiblyEgress(target, this.d.backends) && !(await this.d.catalog.getEgress(p.tenantId))) r = { ok: false, code: 'egress-off' };
    else {
      if (this.d.probe === undefined) throw probeUnavailable();
      // Security review L1: audited before anything leaves (an audit failure refuses); the result is audited below.
      await this.tx.inTenant(p.tenantId, () => this.record(p, 'model-provider.test-requested', key, { model: target.name }));
      try {
        r = await this.d.probe.test(p.tenantId, target.name);
      } catch {
        throw probeUnavailable();
      }
    }
    const code = RESULT_CODE.test(r.code) ? r.code : 'bad-response';
    const saved = await this.tx.inTenant(p.tenantId, async () => {
      const s = await this.d.store.setStatus(p.tenantId, { provider: key, ok: r.ok, code, model: target.name }, p.memberId);
      await this.record(p, 'model-provider.tested', key, { model: target.name, ok: r.ok, code, ...(r.ms === undefined ? {} : { ms: r.ms }) });
      return s;
    });
    return { state: saved.ok ? 'ok' : 'failed', code: saved.code, model: saved.model, testedAt: saved.testedAt.toISOString() };
  }

  /** The member's own default model: one the space's sessions may use, or null (the space default). */
  async setDefaultModel(p: Principal, spaceId: string, model: string | null): Promise<string | null> {
    await this.d.tenancy.assertCanEnterSpace(p, spaceId);
    if (model !== null) {
      if (!MODEL_NAME.test(model) || !(await this.d.available(p.tenantId, spaceId)).ids.includes(model)) throw new DomainError('invalid', '该模型在本空间不可用', { publicCode: 'invalid' });
    }
    await this.tx.inTenant(p.tenantId, () => this.d.store.setDefaultModel(p.tenantId, p.memberId, model));
    return model;
  }

  /** Session start (spec 054): the member's default model when the space may use it, else undefined. */
  async defaultFor(tenantId: string, memberId: string, ids: readonly string[]): Promise<string | undefined> {
    const m = await this.d.store.defaultModel(tenantId, memberId).catch(() => undefined);
    return m !== undefined && ids.includes(m) ? m : undefined;
  }

  private idOf(key: string): string {
    const id = isProviderBackend(key) ? key.slice(PROVIDER_BACKEND_PREFIX.length) : '';
    if (!PROVIDER_ID.test(id)) throw isProviderBackend(key) ? notFound() : new DomainError('invalid', '平台提供的模型由平台配置，不能在此修改', { publicCode: 'provider-managed' });
    return id;
  }

  private async one(p: Principal, id: string): Promise<ProviderView> {
    const v = (await this.view(p)).providers.find((x) => x.id === id);
    if (v === undefined) throw notFound();
    return v;
  }
}

