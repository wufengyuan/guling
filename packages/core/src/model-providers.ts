// Tenant model providers (spec 054): DSH-style "设置 › 模型" — a tenant admin adds a provider (type, name, base URL, API
// key) and its models; members see what they can use and pick a default model. Each provider model is a model catalog
// row (backend `tp-<id>`, always egress, key_ref on the tenant's own OpenBao path) kept in step here, in the same tenant
// transaction as the provider row and the audit. The key is write-only: it goes to OpenBao and nowhere else.
import { directTransactor, type AuditSink, type Transactor } from './audit.ts';
import { authorize, can, type Principal } from './authz.ts';
import { possiblyEgress, type ModelCatalogStore, type ModelEntry } from './console.ts';
import { MAX_OUTPUT_TOKENS, MIN_OUTPUT_TOKENS, effectiveMaxOutputTokens, outputTokensOk } from './model-output-limits.ts';
import { DomainError } from './errors.ts';
import { CONTROL, ID_BASE, MAX_PROVIDER_MODELS, MEMBER_PROVIDER_ID, MEMBER_PROVIDER_PREFIX, MODEL_NAME, isMemberBackend, memberBackend, memberKeyName, memberModelName, overrideKeyName, PROVIDER_BACKEND_PREFIX, PROVIDER_ID, PROVIDER_KINDS, isProviderBackend, providerBackend, providerKeyRef, providerModelName, providerUrlProblem, type ProviderKind } from './model-provider-rules.ts';

export { DEFAULT_BASE_URL, MAX_PROVIDER_MODELS, MEMBER_PROVIDER_ID, MEMBER_PROVIDER_PREFIX, PROVIDER_BACKEND_PREFIX, PROVIDER_ID, PROVIDER_KINDS, assertNotMemberReserved, assertNotProviderManaged, isMemberBackend, isMemberKeyRef, isProviderBackend, memberBackend, memberKeyName, memberKeyRef, memberModelName, memberProviderIdOf, providerBackend, providerKeyRef, providerModelName, providerUrlProblem, type ProviderKind } from './model-provider-rules.ts';

/** 2026-11-27: the catalog name of a model added to a platform row — the backend model name, normalised (no prefix). */
export function platformModelName(backendModel: string): string {
  return backendModel.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '').slice(0, 64).replace(/[^a-z0-9]+$/, '');
}
/** 2026-11-27: at most this many own providers per member. */
export const MAX_MEMBER_PROVIDERS = 20;

/** 8–4096 characters, no whitespace or control characters (the `secrets:model-key` rule, relaxed in length). */
export const apiKeyOk = (v: unknown): v is string => typeof v === 'string' && v.length >= 8 && v.length <= 4096 && !/[\s\p{Cc}\p{Cf}]/u.test(v);
const modelIdOk = (m: unknown): m is string => typeof m === 'string' && m.length >= 1 && m.length <= 128 && !/[\s]/.test(m) && !CONTROL.test(m);
/** A model's view of its reply cap (2026-11-29). */
const capView = (set: number | null | undefined, backendModel: string) => ({ maxOutputTokens: effectiveMaxOutputTokens(set, backendModel), ...(outputTokensOk(set) ? { maxOutputTokensSet: true } : {}) });
/** A model's own cap in a caps map (own properties only: model names such as `constructor` are valid). */
const capIn = (caps: Record<string, number> | undefined, bm: string): number | null => (caps !== undefined && Object.hasOwn(caps, bm) ? caps[bm]! : null);
/** The reply caps of a member provider's models, only those still listed. */
const capsFor = (caps: Record<string, number> | undefined, models: readonly string[]): Record<string, number> => Object.fromEntries(Object.entries(caps ?? {}).filter(([bm, n]) => models.includes(bm) && outputTokensOk(n)));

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
  /** 2026-11-27: catalog models added to platform rows in 设置 › 模型 (usable in every space, like provider models). */
  platformModels(tenantId: string): Promise<string[]>;
  addPlatformModel(tenantId: string, name: string, by: string): Promise<void>;
  removePlatformModel(tenantId: string, name: string): Promise<void>;
}
/** 2026-11-27: a member's own provider (only that member sees, manages and uses it; the key is in OpenBao only). */
export interface MemberProviderRecord {
  id: string;
  memberId: string;
  kind: ProviderKind;
  displayName: string;
  baseUrl: string;
  /** Backend model names. */
  models: string[];
  /** 2026-11-29 (migration 0062): reply caps set per backend model name (absent: the name-family default). */
  maxOutputTokens?: Record<string, number>;
  keyVersion: number;
  updatedAt: Date;
}
/** Every method is scoped to (tenant, member): another member's row is never returned or changed. */
export interface MemberProviderStore {
  list(tenantId: string, memberId: string): Promise<MemberProviderRecord[]>;
  /** `for update` inside the caller's transaction. */
  lock(tenantId: string, memberId: string, id: string): Promise<MemberProviderRecord | undefined>;
  insert(tenantId: string, memberId: string, r: { id: string; kind: ProviderKind; displayName: string; baseUrl: string; models: string[]; maxOutputTokens?: Record<string, number> }): Promise<MemberProviderRecord>;
  /** `maxOutputTokens` (2026-11-29): replaces the whole map when given. */
  update(tenantId: string, memberId: string, id: string, patch: { displayName?: string; baseUrl?: string; models?: string[]; maxOutputTokens?: Record<string, number>; bumpKey?: boolean }): Promise<MemberProviderRecord>;
  remove(tenantId: string, memberId: string, id: string): Promise<void>;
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
  /** `memberId` (2026-11-27): required for a member's own model (`mp-…`); the gateway checks it owns the model. */
  test(tenantId: string, model: string, memberId?: string): Promise<ProviderProbeResult>;
  /** 2026-11-27: GET {base}/models of a platform row, through one of its catalog models (deployment URL and key). */
  backendModels(tenantId: string, model: string): Promise<ProviderProbeResult>;
  /** 2026-11-27: GET {base}/models of a member's own provider (the gateway checks the owner). */
  memberModels(tenantId: string, providerId: string, memberId: string): Promise<ProviderProbeResult>;
}

export interface ProviderModelView {
  name: string;
  backendModel: string;
  egress: boolean;
  /** Platform rows: added in 设置 › 模型 (the admin may remove it there). */
  custom?: boolean;
  /** 2026-11-29: the reply cap in force (tokens) and whether it was set here (else the name-family default). */
  maxOutputTokens: number;
  maxOutputTokensSet?: boolean;
}
export interface ProviderView {
  key: string;
  id?: string;
  /** `personal` (2026-11-27): the caller's own provider, usable only by the caller. */
  source: 'tenant' | 'platform' | 'personal';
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
  /** 2026-11-27: the caller may add own providers (workbench, with a space). */
  canAddPersonal?: boolean;
  providers: ProviderView[];
  defaultModel: string | null;
  spaceDefault?: string;
}

const RESULT_CODE = /^[a-z][a-z0-9-]{1,39}$/;
const BACKEND = /^[a-z][a-z0-9-]{1,31}$/;
const randomProviderId = () => [...globalThis.crypto.getRandomValues(new Uint8Array(8))].map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
const notFound = () => new DomainError('not-found', '模型提供商不存在', { publicCode: 'not-found' });
const invalid = (message: string) => new DomainError('invalid', message, { publicCode: 'provider-invalid' });
const keyStoreUnavailable = () => new DomainError('unavailable', '密钥服务暂不可用，未保存；请稍后重试，持续出现请联系运维检查 OpenBao', { publicCode: 'credential-store-unavailable' });
const probeUnavailable = () => new DomainError('unavailable', '模型网关暂不可用，请稍后重试', { publicCode: 'provider-gateway-unavailable' });
const keyRequired = () => new DomainError('invalid', '修改了 Base URL 的主机，请同时重新填写 API 密钥', { publicCode: 'provider-key-required' });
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
  /** 2026-11-27: members' own providers. Absent: nobody can add one (the view says so). */
  members?: MemberProviderStore;
  /** Random provider ids (tests pass a fixed sequence). */
  newId?: () => string;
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
    const [catalog, providers, statuses, defaultModel, overrides, added, own] = await Promise.all([
      this.d.catalog.list(p.tenantId),
      this.d.store.list(p.tenantId),
      this.d.store.statuses(p.tenantId),
      this.d.store.defaultModel(p.tenantId, p.memberId),
      canManage ? this.d.store.backendKeys(p.tenantId) : Promise.resolve([] as string[]),
      this.d.store.platformModels(p.tenantId),
      // 2026-11-27: the caller's own providers, in the workbench (with a space) only — never another member's.
      spaceId !== undefined && this.d.members !== undefined ? this.d.members.list(p.tenantId, p.memberId) : Promise.resolve([] as MemberProviderRecord[]),
    ]);
    const custom = new Set(added);
    const status = new Map(statuses.map((s) => [s.provider, s]));
    const statusOf = (key: string): ProviderView['status'] => {
      const s = status.get(key);
      return s === undefined ? { state: 'untested' } : { state: s.ok ? 'ok' : 'failed', code: s.code, model: s.model, testedAt: s.testedAt.toISOString() };
    };
    // Members see only what their space's sessions may use; admins see everything of the tenant.
    const visible = (m: ModelEntry) => canManage || available === undefined || available.ids.includes(m.name);
    const modelView = (m: ModelEntry): ProviderModelView => ({ name: m.name, backendModel: m.backendModel, egress: isProviderBackend(m.backend) || possiblyEgress(m, this.d.backends), ...(custom.has(m.name) ? { custom: true } : {}), ...capView(m.maxOutputTokens, m.backendModel) });
    const out: ProviderView[] = [];
    for (const r of own) out.push(this.personalView(r, statusOf(memberBackend(r.id))));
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
    return { canManage, canAddPersonal: spaceId !== undefined && this.d.members !== undefined, providers: out, defaultModel: defaultModel ?? null, ...(available === undefined ? {} : { spaceDefault: available.spaceDefault }) };
  }

  private checkModels(models: unknown): string[] {
    if (models === undefined) return [];
    if (!Array.isArray(models) || models.length > MAX_PROVIDER_MODELS || !models.every(modelIdOk)) throw invalid(`模型名不合规：最多 ${MAX_PROVIDER_MODELS} 个，每个 1–128 个字符，不含空白`);
    return [...new Set(models)];
  }

  /**
   * 2026-11-29: reply caps by backend model name — every key one of `models`, every value an integer within the bounds.
   * Undefined: not given (stored values are kept).
   */
  private checkCaps(v: unknown, models: readonly string[]): Record<string, number> | undefined {
    if (v === undefined) return undefined;
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw invalid('回复上限须按模型名给出');
    const entries = Object.entries(v as Record<string, unknown>);
    for (const [bm, n] of entries) {
      if (!models.includes(bm)) throw invalid(`回复上限中的模型 ${bm.slice(0, 64)} 不在模型清单中`);
      if (!outputTokensOk(n)) throw invalid(`回复上限须为 ${MIN_OUTPUT_TOKENS}–${MAX_OUTPUT_TOKENS} 之间的整数（token）`);
    }
    // fromEntries defines own properties (a `__proto__` model name is a key, not the prototype).
    return Object.fromEntries(entries) as Record<string, number>;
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
  private async syncModels(p: Principal, id: string, models: string[], caps?: Record<string, number>): Promise<{ added: number; removed: number; capsChanged: number }> {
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
    let capsChanged = 0;
    for (const [name, bm] of wanted) {
      const existing = catalog.find((m) => m.name === name);
      if (existing !== undefined && existing.backend !== key) throw new DomainError('conflict', `模型目录中已有 ${name}`, { publicCode: 'provider-exists' });
      // 2026-11-29: `caps` given → every model's cap follows it (unlisted: the default); absent → stored caps are kept.
      const cap = caps === undefined ? undefined : capIn(caps, bm);
      const same = existing !== undefined && existing.backendModel === bm;
      if (same && (cap === undefined || (existing.maxOutputTokens ?? null) === cap)) continue;
      await this.d.catalog.upsert(p.tenantId, { name, backend: key, backendModel: bm, egress: true, keyRef: providerKeyRef(p.tenantId, id), ...(cap === undefined ? {} : { maxOutputTokens: cap }) }, p.memberId);
      if (same) capsChanged++;
      else added++;
    }
    return { added, removed, capsChanged };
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

  async create(p: Principal, input: { scope?: unknown; kind?: unknown; displayName?: unknown; baseUrl?: unknown; apiKey?: unknown; models?: unknown; maxOutputTokens?: unknown; confirmEgress?: unknown }): Promise<ProviderView> {
    if (input.scope === 'personal') return this.createPersonal(p, input);
    if (input.scope !== undefined && input.scope !== 'tenant') throw invalid('范围必须是 tenant 或 personal');
    authorize(p, 'model.manage');
    if (typeof input.kind !== 'string' || !(PROVIDER_KINDS as readonly string[]).includes(input.kind)) throw invalid('类型必须是 OpenAI 兼容、Anthropic 兼容或 DeepSeek');
    const kind = input.kind as ProviderKind;
    const displayName = this.checkName(input.displayName);
    const baseUrl = this.checkUrl(input.baseUrl);
    if (!apiKeyOk(input.apiKey)) throw invalid('API 密钥为 8–4096 个字符，不含空格、换行等空白或控制字符');
    const apiKey = input.apiKey;
    const models = this.checkModels(input.models);
    const caps = this.checkCaps(input.maxOutputTokens, models);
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
      const sync = await this.syncModels(p, id, models, caps);
      await this.record(p, 'model-provider.created', providerBackend(id), { id, kind, displayName, host: hostOf(baseUrl), models: sync.added, ...(caps === undefined || Object.keys(caps).length === 0 ? {} : { maxOutputTokens: caps }), ...(affected.length > 0 ? { affectedSpaces: affected } : {}) });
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

  // ── 2026-11-27: members' own providers (`mp-<id>`): any member, only their own, usable only by them ──

  private membersOrUnavailable(): MemberProviderStore {
    if (this.d.members === undefined) throw new DomainError('unavailable', '暂不能添加个人模型提供商', { publicCode: 'provider-gateway-unavailable' });
    return this.d.members;
  }

  /** The caller's own provider by key, or 404 (another member's row is indistinguishable from a missing one). */
  private async ownProvider(p: Principal, key: string): Promise<MemberProviderRecord> {
    const id = key.slice(MEMBER_PROVIDER_PREFIX.length);
    if (!MEMBER_PROVIDER_ID.test(id)) throw notFound();
    const row = (await this.membersOrUnavailable().list(p.tenantId, p.memberId)).find((r) => r.id === id);
    if (row === undefined) throw notFound();
    return row;
  }

  private memberModels(id: string, models: string[]): void {
    const names = new Map<string, string>();
    for (const bm of models) {
      const name = memberModelName(id, bm);
      if (!MODEL_NAME.test(name)) throw invalid(`模型名 ${bm.slice(0, 64)} 无法转为模型名`);
      if (names.has(name) && names.get(name) !== bm) throw invalid(`模型 ${bm.slice(0, 64)} 与 ${names.get(name)!.slice(0, 64)} 的名称相同`);
      names.set(name, bm);
    }
  }

  private personalView(r: MemberProviderRecord, status: ProviderView['status']): ProviderView {
    const key = memberBackend(r.id);
    return { key, id: r.id, source: 'personal', kind: r.kind, displayName: r.displayName, baseUrl: r.baseUrl, models: r.models.map((bm) => ({ name: memberModelName(r.id, bm), backendModel: bm, egress: true, ...capView(capIn(r.maxOutputTokens, bm), bm) })), status, updatedAt: r.updatedAt.toISOString() };
  }

  private async createPersonal(p: Principal, input: { kind?: unknown; displayName?: unknown; baseUrl?: unknown; apiKey?: unknown; models?: unknown; maxOutputTokens?: unknown }): Promise<ProviderView> {
    const members = this.membersOrUnavailable();
    if (typeof input.kind !== 'string' || !(PROVIDER_KINDS as readonly string[]).includes(input.kind)) throw invalid('类型必须是 OpenAI 兼容、Anthropic 兼容或 DeepSeek');
    const kind = input.kind as ProviderKind;
    const displayName = this.checkName(input.displayName);
    const baseUrl = this.checkUrl(input.baseUrl);
    if (!apiKeyOk(input.apiKey)) throw invalid('API 密钥为 8–4096 个字符，不含空格、换行等空白或控制字符');
    const apiKey = input.apiKey;
    const models = this.checkModels(input.models);
    const caps = this.checkCaps(input.maxOutputTokens, models) ?? {};
    const keys = this.d.keys;
    if (keys === undefined) throw keyStoreUnavailable();
    if ((await members.list(p.tenantId, p.memberId)).length >= MAX_MEMBER_PROVIDERS) throw invalid(`每人最多 ${MAX_MEMBER_PROVIDERS} 个个人模型提供商`);
    const id = (this.d.newId ?? randomProviderId)();
    if (!MEMBER_PROVIDER_ID.test(id)) throw invalid('提供商 id 无效');
    this.memberModels(id, models);
    const created = await this.tx.inTenant(p.tenantId, async () => {
      // Security review L5: counted again inside the transaction.
      if ((await members.list(p.tenantId, p.memberId)).length >= MAX_MEMBER_PROVIDERS) throw invalid(`每人最多 ${MAX_MEMBER_PROVIDERS} 个个人模型提供商`);
      const row = await members.insert(p.tenantId, p.memberId, { id, kind, displayName, baseUrl, models, maxOutputTokens: caps });
      await this.record(p, 'model-provider.created', memberBackend(id), { scope: 'member', id, kind, displayName, host: hostOf(baseUrl), models: models.length, ...(Object.keys(caps).length === 0 ? {} : { maxOutputTokens: caps }) });
      // Last: a failed write rolls the provider row and the audit back. The key never leaves this call.
      try {
        await keys.write(p.tenantId, memberKeyName(id), apiKey);
      } catch {
        throw keyStoreUnavailable();
      }
      return row;
    });
    this.log({ event: 'model-provider.created', tenantId: p.tenantId, provider: memberBackend(created.id), scope: 'member' });
    return this.personalView(created, { state: 'untested' });
  }

  private async updatePersonal(p: Principal, key: string, patch: { displayName?: unknown; baseUrl?: unknown; apiKey?: unknown; models?: unknown; maxOutputTokens?: unknown }): Promise<ProviderView> {
    const members = this.membersOrUnavailable();
    const current = await this.ownProvider(p, key);
    const id = current.id;
    const displayName = patch.displayName === undefined ? undefined : this.checkName(patch.displayName);
    const baseUrl = patch.baseUrl === undefined ? undefined : this.checkUrl(patch.baseUrl);
    const rekey = patch.apiKey !== undefined && patch.apiKey !== '';
    if (rekey && !apiKeyOk(patch.apiKey)) throw invalid('API 密钥为 8–4096 个字符，不含空格、换行等空白或控制字符');
    const models = patch.models === undefined ? undefined : this.checkModels(patch.models);
    if (models !== undefined) this.memberModels(id, models);
    // 2026-11-29: given → replaces the map; models changed without it → the caps of the remaining models are kept.
    const given = this.checkCaps(patch.maxOutputTokens, models ?? current.models);
    const caps = given ?? (models === undefined ? undefined : capsFor(current.maxOutputTokens, models));
    const keys = this.d.keys;
    if (rekey && keys === undefined) throw keyStoreUnavailable();
    if (baseUrl !== undefined && originOf(baseUrl) !== originOf(current.baseUrl) && !rekey) throw keyRequired();
    const updated = await this.tx.inTenant(p.tenantId, async () => {
      const before = await members.lock(p.tenantId, p.memberId, id);
      if (before === undefined) throw notFound();
      if (baseUrl !== undefined && originOf(baseUrl) !== originOf(before.baseUrl) && !rekey) throw keyRequired();
      if (given !== undefined && models === undefined && Object.keys(given).some((bm) => !before.models.includes(bm))) throw invalid('回复上限中的模型不在模型清单中');
      const row = await members.update(p.tenantId, p.memberId, id, { ...(displayName === undefined ? {} : { displayName }), ...(baseUrl === undefined ? {} : { baseUrl }), ...(models === undefined ? {} : { models }), ...(caps === undefined ? {} : { maxOutputTokens: caps }), ...(rekey ? { bumpKey: true } : {}) });
      if (baseUrl !== undefined || rekey) await this.d.store.removeStatus(p.tenantId, key);
      await this.record(p, 'model-provider.updated', key, { scope: 'member', id, ...(displayName === undefined ? {} : { displayName }), ...(baseUrl === undefined ? {} : { host: hostOf(baseUrl) }), keyChanged: rekey, ...(models === undefined ? {} : { models: models.length }), ...(given === undefined ? {} : { maxOutputTokens: given }) }, { displayName: before.displayName, host: hostOf(before.baseUrl), models: before.models.length });
      if (rekey) {
        try {
          await keys!.write(p.tenantId, memberKeyName(id), patch.apiKey as string);
        } catch {
          throw keyStoreUnavailable();
        }
      }
      return row;
    });
    this.log({ event: 'model-provider.updated', tenantId: p.tenantId, provider: key, scope: 'member' });
    const status = (await this.d.store.statuses(p.tenantId)).find((s) => s.provider === key);
    return this.personalView(updated, status === undefined ? { state: 'untested' } : { state: status.ok ? 'ok' : 'failed', code: status.code, model: status.model, testedAt: status.testedAt.toISOString() });
  }

  private async removePersonal(p: Principal, key: string): Promise<void> {
    const members = this.membersOrUnavailable();
    const { id } = await this.ownProvider(p, key);
    const keys = this.d.keys;
    if (keys === undefined) throw keyStoreUnavailable();
    await this.tx.inTenant(p.tenantId, async () => {
      const before = await members.lock(p.tenantId, p.memberId, id);
      if (before === undefined) throw notFound();
      await this.d.store.removeStatus(p.tenantId, key);
      await members.remove(p.tenantId, p.memberId, id);
      // The member's default model of this provider would no longer resolve: back to the space default.
      if ((await this.d.store.defaultModel(p.tenantId, p.memberId))?.startsWith(`${key}.`) === true) await this.d.store.setDefaultModel(p.tenantId, p.memberId, null);
      await this.record(p, 'model-provider.deleted', key, { scope: 'member', id }, { kind: before.kind, displayName: before.displayName, host: hostOf(before.baseUrl) });
      try {
        await keys.remove(p.tenantId, memberKeyName(id));
      } catch {
        throw keyStoreUnavailable();
      }
    });
    this.log({ event: 'model-provider.deleted', tenantId: p.tenantId, provider: key, scope: 'member' });
  }

  private async discoverPersonal(p: Principal, key: string): Promise<{ ok: boolean; code: string; models: string[] }> {
    const row = await this.ownProvider(p, key);
    if (!(await this.d.catalog.getEgress(p.tenantId))) return { ok: false, code: 'egress-off', models: [] };
    if (this.d.probe === undefined) throw probeUnavailable();
    await this.tx.inTenant(p.tenantId, () => this.record(p, 'model-provider.discovered', key, { scope: 'member', id: row.id, host: hostOf(row.baseUrl) }));
    let r: ProviderProbeResult;
    try {
      r = await this.d.probe.memberModels(p.tenantId, row.id, p.memberId);
    } catch {
      throw probeUnavailable();
    }
    return this.discovered(r);
  }

  private discovered(r: ProviderProbeResult): { ok: boolean; code: string; models: string[] } {
    const models = r.ok && Array.isArray(r.models) ? r.models.filter(modelIdOk).slice(0, 500) : [];
    return { ok: r.ok, code: RESULT_CODE.test(r.code) ? r.code : 'bad-response', models };
  }

  private async testPersonal(p: Principal, key: string, model?: string): Promise<ProviderView['status']> {
    const row = await this.ownProvider(p, key);
    const names = row.models.map((bm) => memberModelName(row.id, bm));
    if (names.length === 0) throw invalid('请先为该提供商添加模型');
    const target = model === undefined ? names[0]! : names.find((n) => n === model);
    if (target === undefined) throw invalid('该模型不属于此提供商');
    return this.runTest(p, key, target, true, { scope: 'member' }, p.memberId);
  }

  /** Audit → probe → status and audit together (shared by every row kind; spec 054 security review L1). */
  private async runTest(p: Principal, key: string, target: string, egress: boolean, extra: Record<string, unknown>, memberId?: string): Promise<ProviderView['status']> {
    let r: ProviderProbeResult;
    if (egress && !(await this.d.catalog.getEgress(p.tenantId))) r = { ok: false, code: 'egress-off' };
    else {
      if (this.d.probe === undefined) throw probeUnavailable();
      await this.tx.inTenant(p.tenantId, () => this.record(p, 'model-provider.test-requested', key, { ...extra, model: target }));
      try {
        r = await this.d.probe.test(p.tenantId, target, memberId);
      } catch {
        throw probeUnavailable();
      }
    }
    const code = RESULT_CODE.test(r.code) ? r.code : 'bad-response';
    const saved = await this.tx.inTenant(p.tenantId, async () => {
      const s = await this.d.store.setStatus(p.tenantId, { provider: key, ok: r.ok, code, model: target }, p.memberId);
      await this.record(p, 'model-provider.tested', key, { ...extra, model: target, ok: r.ok, code, ...(r.ms === undefined ? {} : { ms: r.ms }) });
      return s;
    });
    return { state: saved.ok ? 'ok' : 'failed', code: saved.code, model: saved.model, testedAt: saved.testedAt.toISOString() };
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
  private async overrideKey(p: Principal, backend: string, patch: { displayName?: unknown; baseUrl?: unknown; apiKey?: unknown; models?: unknown; maxOutputTokens?: unknown; confirmEgress?: unknown }): Promise<ProviderView> {
    const rows = BACKEND.test(backend) ? (await this.d.catalog.list(p.tenantId)).filter((m) => m.backend === backend) : [];
    if (rows.length === 0) throw notFound();
    if (patch.displayName !== undefined || patch.baseUrl !== undefined) throw new DomainError('invalid', '平台提供的模型只能修改本单位使用的 API 密钥与添加的模型', { publicCode: 'provider-managed' });
    const rekey = patch.apiKey !== undefined && patch.apiKey !== '';
    if (rekey && !this.keyEditable(backend)) throw new DomainError('invalid', '该平台提供商的密钥由平台管理员配置，不能在此修改', { publicCode: 'provider-managed' });
    if (rekey && !apiKeyOk(patch.apiKey)) throw invalid('API 密钥为 8–4096 个字符，不含空格、换行等空白或控制字符');
    // 2026-11-29: reply caps are set for the models added here, sent with their list.
    if (patch.maxOutputTokens !== undefined && patch.models === undefined) throw invalid('回复上限须与添加的模型清单一起提交');
    if (!rekey && patch.models === undefined) throw invalid(this.keyEditable(backend) ? 'API 密钥为 8–4096 个字符，不含空格、换行等空白或控制字符' : '没有要保存的修改');
    // Security review 2026-11-27 M2: only a backend whose key is the tenant's (`auth: tenant`) — never new models on the
    // platform's own key.
    if (patch.models !== undefined && !this.keyEditable(backend)) throw new DomainError('invalid', '该平台提供商的模型由平台管理员配置，不能在此添加', { publicCode: 'provider-managed' });
    const models = patch.models === undefined ? undefined : this.checkModels(patch.models);
    const caps = models === undefined ? undefined : this.checkCaps(patch.maxOutputTokens, models);
    const keys = this.d.keys;
    if (rekey && keys === undefined) throw keyStoreUnavailable();
    // 2026-11-27: models added here run on the same backend with the same key (the tenant's override when set).
    const plan = models === undefined ? undefined : await this.planPlatformModels(p, backend, rows, models, caps);
    const affected = plan === undefined || plan.add.length === 0 || !plan.egress ? [] : await this.confirmSpaces(p, plan.add.length, patch.confirmEgress);
    await this.tx.inTenant(p.tenantId, async () => {
      if (plan !== undefined && (plan.add.length > 0 || plan.remove.length > 0 || plan.caps.length > 0)) {
        for (const name of plan.remove) {
          const spaces = await this.d.catalog.referencedBy(p.tenantId, name);
          if (spaces.length > 0) throw new DomainError('conflict', `模型 ${name} 正被空间的模型路由引用，请先修改这些空间的配置`, { publicCode: 'provider-in-use', details: spaces.map((x) => `${x.name}（${x.id}）`) });
          await this.d.store.removePlatformModel(p.tenantId, name);
          await this.d.catalog.remove(p.tenantId, name);
        }
        for (const m of plan.add) {
          await this.d.catalog.upsert(p.tenantId, { name: m.name, backend, backendModel: m.backendModel, egress: plan.egress, keyRef: plan.keyRef, ...(m.maxOutputTokens === undefined ? {} : { maxOutputTokens: m.maxOutputTokens }) }, p.memberId);
          await this.d.store.addPlatformModel(p.tenantId, m.name, p.memberId);
        }
        // 2026-11-29: a changed reply cap of a model added here (same row otherwise).
        for (const m of plan.caps) await this.d.catalog.upsert(p.tenantId, { ...m.row, maxOutputTokens: m.maxOutputTokens }, p.memberId);
        await this.record(p, 'model-provider.updated', backend, { backend, modelsAdded: plan.add.length, modelsRemoved: plan.remove.length, ...(caps === undefined ? {} : { maxOutputTokens: caps }), ...(affected.length > 0 ? { affectedSpaces: affected } : {}) });
      }
      if (rekey) {
        await this.d.store.setBackendKey(p.tenantId, backend, p.memberId);
        await this.d.store.removeStatus(p.tenantId, backend);
        await this.record(p, 'model-provider.key-overridden', backend, { backend });
        try {
          await keys!.write(p.tenantId, overrideKeyName(backend), patch.apiKey as string);
        } catch {
          throw keyStoreUnavailable();
        }
      }
    });
    this.log({ event: rekey ? 'model-provider.key-overridden' : 'model-provider.updated', tenantId: p.tenantId, backend });
    const v = (await this.view(p)).providers.find((x) => x.key === backend);
    if (v === undefined) throw notFound();
    return v;
  }

  /**
   * 2026-11-27: the models added to a platform row follow `models` (backend model names). Rows the platform configured
   * (console catalogue) are never touched; a name another catalogue entry holds is refused (409 provider-exists).
   */
  private async planPlatformModels(p: Principal, backend: string, rows: ModelEntry[], models: string[], caps?: Record<string, number>): Promise<{ add: { name: string; backendModel: string; maxOutputTokens?: number | null }[]; remove: string[]; caps: { row: Omit<ModelEntry, 'updatedAt' | 'maxOutputTokens'>; maxOutputTokens: number | null }[]; egress: boolean; keyRef: string | null }> {
    const [catalog, added] = await Promise.all([this.d.catalog.list(p.tenantId), this.d.store.platformModels(p.tenantId)]);
    const custom = new Set(added);
    const configured = new Set(rows.filter((m) => !custom.has(m.name)).map((m) => m.backendModel));
    const mine = rows.filter((m) => custom.has(m.name));
    const wanted = new Map<string, string>();
    for (const bm of models) {
      if (configured.has(bm)) {
        // The platform's own rows keep the platform's caps (only models added here are set here).
        if (capIn(caps, bm) !== null) throw invalid(`模型 ${bm.slice(0, 64)} 由平台配置，不能在此设置回复上限`);
        continue;
      }
      const name = platformModelName(bm);
      if (!MODEL_NAME.test(name) || name === 'guling-default' || name.startsWith(MEMBER_PROVIDER_PREFIX)) throw invalid(`模型名 ${bm.slice(0, 64)} 无法转为目录名`);
      if (wanted.has(name) && wanted.get(name) !== bm) throw invalid(`模型 ${bm.slice(0, 64)} 与 ${wanted.get(name)!.slice(0, 64)} 的目录名相同`);
      wanted.set(name, bm);
    }
    const remove = mine.filter((m) => wanted.get(m.name) !== m.backendModel).map((m) => m.name);
    const add: { name: string; backendModel: string; maxOutputTokens?: number | null }[] = [];
    const changed: { row: Omit<ModelEntry, 'updatedAt' | 'maxOutputTokens'>; maxOutputTokens: number | null }[] = [];
    for (const [name, bm] of wanted) {
      const existing = catalog.find((m) => m.name === name);
      const cap = caps === undefined ? undefined : capIn(caps, bm);
      if (existing !== undefined && existing.backend === backend && existing.backendModel === bm && custom.has(name)) {
        if (cap !== undefined && (existing.maxOutputTokens ?? null) !== cap) changed.push({ row: { name, backend, backendModel: bm, egress: existing.egress, keyRef: existing.keyRef }, maxOutputTokens: cap });
        continue;
      }
      if (existing !== undefined) throw new DomainError('conflict', `模型目录中已有 ${name}`, { publicCode: 'provider-exists' });
      add.push({ name, backendModel: bm, ...(cap === undefined ? {} : { maxOutputTokens: cap }) });
    }
    const meta = this.d.backends?.get(backend);
    const egress = rows.some((m) => m.egress) || meta?.egress !== false;
    // The same key as the row: `auth: tenant` → the rows' key reference (or the tenant's override path); otherwise none.
    const keyRef = meta?.auth === 'platform' || meta?.auth === 'none' ? null : (rows.find((m) => m.keyRef !== null)?.keyRef ?? (meta?.auth === 'tenant' ? `openbao:kv/guling/${p.tenantId}/models/${overrideKeyName(backend)}` : null));
    return { add, remove, caps: changed, egress, keyRef };
  }

  async update(p: Principal, key: string, patch: { displayName?: unknown; baseUrl?: unknown; apiKey?: unknown; models?: unknown; maxOutputTokens?: unknown; confirmEgress?: unknown }): Promise<ProviderView> {
    if (isMemberBackend(key)) return this.updatePersonal(p, key, patch);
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
    const currentModels = (await this.d.catalog.list(p.tenantId)).filter((m) => m.backend === providerBackend(id)).map((m) => m.backendModel);
    const existing = new Set(currentModels);
    // 2026-11-29: reply caps of the provider's models (the new list when given, else the current one).
    const caps = this.checkCaps(patch.maxOutputTokens, models ?? currentModels);
    const affected = await this.confirmSpaces(p, (models ?? []).filter((m) => !existing.has(m)).length, patch.confirmEgress);
    await this.tx.inTenant(p.tenantId, async () => {
      const before = await this.d.store.lock(p.tenantId, id);
      if (before === undefined) throw notFound();
      if (baseUrl !== undefined && originOf(baseUrl) !== originOf(before.baseUrl) && !rekey) throw new DomainError('invalid', '修改了 Base URL 的主机，请同时重新填写 API 密钥', { publicCode: 'provider-key-required' });
      if (displayName !== undefined || baseUrl !== undefined || rekey) await this.d.store.update(p.tenantId, id, { ...(displayName === undefined ? {} : { displayName }), ...(baseUrl === undefined ? {} : { baseUrl }), ...(rekey ? { bumpKey: true } : {}) }, p.memberId);
      const sync = models === undefined && caps === undefined ? undefined : await this.syncModels(p, id, models ?? currentModels, caps);
      // A new address or key makes the last test meaningless: the dot turns red until tested again.
      if (baseUrl !== undefined || rekey) await this.d.store.removeStatus(p.tenantId, providerBackend(id));
      await this.record(p, 'model-provider.updated', providerBackend(id), {
        id, ...(displayName === undefined ? {} : { displayName }), ...(baseUrl === undefined ? {} : { host: hostOf(baseUrl) }), keyChanged: rekey, ...(sync === undefined ? {} : { modelsAdded: sync.added, modelsRemoved: sync.removed }), ...(caps === undefined ? {} : { maxOutputTokens: caps }), ...(affected.length > 0 ? { affectedSpaces: affected } : {}),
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
    if (isMemberBackend(key)) return this.removePersonal(p, key);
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
    if (isMemberBackend(key)) return this.discoverPersonal(p, key);
    authorize(p, 'model.manage');
    if (!isProviderBackend(key)) return this.discoverPlatform(p, key);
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
    return this.discovered(r);
  }

  /** 2026-11-27: a platform row's model list, through one of its catalogue models (the deployment's URL and key). */
  private async discoverPlatform(p: Principal, backend: string): Promise<{ ok: boolean; code: string; models: string[] }> {
    const rows = BACKEND.test(backend) ? (await this.d.catalog.list(p.tenantId)).filter((m) => m.backend === backend) : [];
    if (rows.length === 0) throw notFound();
    if (rows.some((m) => possiblyEgress(m, this.d.backends)) && !(await this.d.catalog.getEgress(p.tenantId))) return { ok: false, code: 'egress-off', models: [] };
    if (this.d.probe === undefined) throw probeUnavailable();
    await this.tx.inTenant(p.tenantId, () => this.record(p, 'model-provider.discovered', backend, { backend, model: rows[0]!.name }));
    let r: ProviderProbeResult;
    try {
      r = await this.d.probe.backendModels(p.tenantId, rows[0]!.name);
    } catch {
      throw probeUnavailable();
    }
    return this.discovered(r);
  }

  /**
   * One constant request through the gateway (`ping`, max_tokens 1). The result and its audit are written together; an
   * audit failure keeps the previous status and refuses (503).
   */
  async test(p: Principal, key: string, model?: string): Promise<ProviderView['status']> {
    if (isMemberBackend(key)) return this.testPersonal(p, key, model);
    authorize(p, 'model.manage');
    if (!BACKEND.test(key)) throw notFound();
    const catalog = await this.d.catalog.list(p.tenantId);
    if (isProviderBackend(key) && !(await this.d.store.list(p.tenantId)).some((r) => providerBackend(r.id) === key)) throw notFound();
    const rows = catalog.filter((m) => m.backend === key);
    if (rows.length === 0) throw isProviderBackend(key) ? invalid('请先为该提供商添加模型') : notFound();
    const target = model === undefined ? rows[0]! : rows.find((m) => m.name === model);
    if (target === undefined) throw invalid('该模型不属于此提供商');
    return this.runTest(p, key, target.name, possiblyEgress(target, this.d.backends), {});
  }

  /** The member's own default model: one the space's sessions may use, or null (the space default). */
  async setDefaultModel(p: Principal, spaceId: string, model: string | null): Promise<string | null> {
    await this.d.tenancy.assertCanEnterSpace(p, spaceId);
    if (model !== null) {
      // 2026-11-27: or one of the caller's own provider models (usable by the caller's personal instances in any space).
      const own = async () => this.d.members !== undefined && (await this.d.members.list(p.tenantId, p.memberId)).some((r) => r.models.some((bm) => memberModelName(r.id, bm) === model));
      if (!MODEL_NAME.test(model) || !((await this.d.available(p.tenantId, spaceId)).ids.includes(model) || (isMemberBackend(model) && (await own())))) throw new DomainError('invalid', '该模型在本空间不可用', { publicCode: 'invalid' });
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

