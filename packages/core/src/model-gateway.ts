// Model gateway decisions (spec 013, ADR-0020): who is calling (instance-bound credential), where the request goes
// (tenant catalog / platform default / all-in-domain reroute), whether it may leave (rule-based egress check, audited)
// and what it cost (usage). HTTP and streaming live in apps/model-gateway.
import type { KeyObject } from 'node:crypto';
import { INTL, verifyModelToken, type CryptoSuite, type Sm2PublicKey } from '@guling/crypto';
import type { AuditSink } from './audit.ts';
import { scanRequest, type IdentifierFormat } from './egress-guard.ts';

export const DEFAULT_MODEL = 'guling-default';

export interface ModelRoute {
  backend: string;
  backendModel: string;
  egress: boolean;
  keyRef: string | null;
}
/** What the gateway learns about a live instance (`auth_model_instance`; spec 039 adds class, domain-only and host). */
export interface InstanceFacts {
  tenantId: string;
  egressAllowed: boolean;
  /** 'space' | 'trial' | 'personal' | 'executor' (absent: 'space'). */
  instanceClass?: string;
  /** Spec 039 AC7: every request of the instance goes to the in-domain default. */
  domainOnly?: boolean;
  /** Personal instances: `kernel_instances.host_id`. */
  hostId?: string | null;
  /** Spec 044 (NFR-SEC-009): personal / authoring audit fields of `model.requested`. */
  kernelVersion?: string;
  compositionHash?: string | null;
  memberId?: string | null;
  spaceId?: string | null;
  /**
   * Spec 021: the algorithm the instance's credential was minted with (null before 4.3a); `legacyOk`: a glm3_
   * credential is still accepted (intl, or within 24 h of the switch for an ed25519 instance — decided by the
   * database's clock). Absent fields (older adapters, tests) count as an ed25519 instance under intl.
   */
  modelKeyAlg?: 'ed25519' | 'sm2' | null;
  legacyOk?: boolean;
}

export interface ModelInstanceAuth {
  /** A live instance (starting / ready / draining) of an active tenant, or undefined. */
  lookup(instanceId: string): Promise<InstanceFacts | undefined>;
}
export interface ModelRouteSource {
  get(tenantId: string, name: string): Promise<ModelRoute | undefined>;
  list(tenantId: string): Promise<string[]>;
}
export type UsageOutcome = 'ok' | 'denied' | 'error' | 'rerouted';
export interface UsageRow {
  tenantId: string;
  model: string;
  backend: string;
  egress: boolean;
  outcome: UsageOutcome;
  promptTokens: number;
  completionTokens: number;
}
/** Reads a tenant model-provider key (`kv/guling/<tenant>/models/<name>`, field `apiKey`); rejects on any failure. */
export interface ModelKeyReader {
  read(path: string): Promise<string>;
}

const KEY_REF = /^openbao:kv\/(guling\/([0-9a-f-]{36})\/models\/[a-z0-9-]{1,64})$/;

/**
 * Model keys cached per (tenant, path) for 5 minutes (spec 019 AC5). The path comes only from the tenant's own catalog
 * row read under RLS and must name that tenant — a mismatch (an owner-tampered row) is refused before any read.
 */
export class ModelKeySource {
  private readonly reader: ModelKeyReader;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, { key: string; at: number }>();
  constructor(reader: ModelKeyReader, opts: { ttlMs?: number; now?: () => number } = {}) {
    this.reader = reader;
    this.ttlMs = opts.ttlMs ?? 5 * 60_000;
    this.now = opts.now ?? Date.now;
  }
  /** The KV path for `keyRef` if it belongs to `tenantId`, else undefined. */
  static pathFor(tenantId: string, keyRef: string): string | undefined {
    const m = KEY_REF.exec(keyRef);
    return m !== null && m[2] === tenantId ? m[1] : undefined;
  }
  async get(tenantId: string, keyRef: string): Promise<string> {
    const path = ModelKeySource.pathFor(tenantId, keyRef);
    if (path === undefined) throw new Error('key_ref does not belong to the tenant');
    const id = `${tenantId}\0${path}`;
    const hit = this.cache.get(id);
    if (hit !== undefined && this.now() - hit.at < this.ttlMs) return hit.key;
    const key = await this.reader.read(path);
    this.cache.set(id, { key, at: this.now() });
    return key;
  }
}

export interface UsageSink {
  add(row: UsageRow): Promise<void>;
}
export interface GatewayAuth {
  tenantId: string;
  instanceId: string;
  egressAllowed: boolean;
  /** Model ids of the instance's profile (from the credential): the only names it may request. */
  models: string[];
  /** Spec 039: absent on older call sites = 'space', false, null. */
  instanceClass?: string;
  domainOnly?: boolean;
  hostId?: string | null;
  /** Spec 044: personal / authoring audit fields. */
  kernelVersion?: string;
  compositionHash?: string | null;
  memberId?: string | null;
  spaceId?: string | null;
}
export interface ResolvedRoute {
  model: string;
  backend: string;
  backendModel: string;
  egress: boolean;
  rerouted: boolean;
  /** Spec 039 AC7: set when the instance is domain-only (response header `X-Guling-Rerouted: domain-only`). */
  reroutedReason?: 'domain-only';
  /** The catalog row's key reference (validated for this tenant), resolved by `backendKey` right before the call. */
  keyRef: string | null;
}

/** OpenAI-style error: `{ error: { type, code, message } }`. Messages are fixed text, never request content. */
export class GatewayError extends Error {
  readonly status: number;
  readonly code: string;
  readonly rules: string[] | undefined;
  /** 401 only: `legacy-token` tells a pre-4.3a instance to restart (spec 019 AC6); other reasons stay in the log. */
  readonly reason: string | undefined;
  constructor(status: number, code: string, message: string, rules?: string[], reason?: string) {
    super(message);
    this.name = 'GatewayError';
    this.status = status;
    this.code = code;
    this.rules = rules;
    this.reason = reason;
  }
}

const LOCAL_BACKENDS = new Set(['sim', 'ollama']);

/** Message content parts other than text (image_url, input_audio, file…), which the rules cannot inspect. */
function unscannableParts(body: unknown): number {
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return 0;
  let n = 0;
  for (const m of messages) {
    const content = (m as { content?: unknown } | null)?.content;
    if (Array.isArray(content)) for (const part of content) if ((part as { type?: unknown } | null)?.type !== 'text') n++;
  }
  return n;
}
const refuse = (reason?: string) => new GatewayError(401, 'invalid_credential', '模型凭据无效', undefined, reason);
/** A token count from a backend's usage, or 0. */
const tokens = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

export class ModelGatewayService {
  private readonly deps: {
    /** The current `guling-model-token` public key of a version (Transit set, replaced as a whole every 60 s). */
    tokenKeys: (version: number) => KeyObject | undefined;
    /** Rate-limited early refresh of the key set (at most once a minute): a version rotated in since the last refresh. */
    refreshTokenKeys?: () => Promise<boolean>;
    /** Spec 021 (sm suite): the SM2 public keys of glm4_ credentials by version; without them glm4_ is malformed. */
    sm2TokenKeys?: (version: number) => Sm2PublicKey | undefined;
    refreshSm2TokenKeys?: () => Promise<boolean>;
    instances: ModelInstanceAuth;
    /** Tenant model keys by `key_ref` (OpenBao, spec 019 AC5). Without it, routes with a key_ref are unavailable. */
    modelKeys?: ModelKeySource;
    routes: ModelRouteSource;
    usage: UsageSink;
    audit: AuditSink;
    formats: IdentifierFormat[];
    /** Configured backends and whether each one is outside the domain — a deployment fact, not the tenant's word. */
    backends: Map<string, { egress: boolean }>;
    defaultLocal: { backend: string; model: string };
    /** Global switch (all-in-domain deployment): false reroutes every egress request to the local default. */
    egressEnabled?: boolean;
    log?: (e: Record<string, unknown>) => void;
    /** The deployment suite (spec 021 table A A6: the forwarded body's digest in `model.requested`); default intl. */
    suite?: CryptoSuite;
  };

  constructor(deps: ModelGatewayService['deps']) {
    const local = deps.backends.get(deps.defaultLocal.backend);
    if (!LOCAL_BACKENDS.has(deps.defaultLocal.backend) || local === undefined || local.egress) throw new Error('the default model must use a configured in-domain backend (sim / ollama)');
    this.deps = deps;
  }

  private log(e: Record<string, unknown>): void {
    this.deps.log?.(e);
  }

  async authorize(header: string | undefined): Promise<GatewayAuth> {
    if (header === undefined || !header.startsWith('Bearer ')) throw refuse();
    const raw = header.slice(7);
    const keys = { ed25519: this.deps.tokenKeys, ...(this.deps.sm2TokenKeys === undefined ? {} : { sm2: this.deps.sm2TokenKeys }) };
    let token = verifyModelToken(keys, raw);
    // A just-rotated key version (secrets:rotate model-token / model-token-sm2): refresh once, then decide.
    if (!token.ok && token.reason === 'unknown-version') {
      const refresh = raw.startsWith('glm4_') ? this.deps.refreshSm2TokenKeys : this.deps.refreshTokenKeys;
      if (refresh !== undefined && (await refresh())) token = verifyModelToken(keys, raw);
    }
    if (!token.ok) {
      this.log({ level: 'warn', event: 'model.auth-refused', reason: token.reason });
      throw refuse(token.reason === 'legacy-token' ? 'legacy-token' : undefined);
    }
    const found = await this.deps.instances.lookup(token.instanceId);
    if (found === undefined) throw refuse();
    // Spec 021 AC11: the prefix must match the instance row's algorithm (else malformed); a glm3_ credential needs the
    // database's transition verdict (intl, or an ed25519 instance within 24 h of the switch), else legacy-token.
    const alg = token.prefix === 'glm4_' ? 'sm2' : 'ed25519';
    if ((found.modelKeyAlg ?? 'ed25519') !== alg) {
      this.log({ level: 'warn', event: 'model.auth-refused', reason: 'malformed', detail: 'prefix-alg' });
      throw refuse();
    }
    if (token.prefix === 'glm3_' && found.legacyOk === false) {
      this.log({ level: 'warn', event: 'model.auth-refused', reason: 'legacy-token' });
      throw refuse('legacy-token');
    }
    // Spec 043 AC2: an authoring instance is domain-only by its class in the database (never the row flag or a header).
    return { tenantId: found.tenantId, instanceId: token.instanceId, egressAllowed: found.egressAllowed, models: token.models, instanceClass: found.instanceClass ?? 'space', domainOnly: found.instanceClass === 'authoring' || found.domainOnly === true, hostId: found.hostId ?? null,
      ...(found.kernelVersion === undefined ? {} : { kernelVersion: found.kernelVersion }), ...(found.compositionHash ? { compositionHash: found.compositionHash } : {}), ...(found.memberId ? { memberId: found.memberId } : {}), ...(found.spaceId ? { spaceId: found.spaceId } : {}) };
  }

  async listModels(auth: GatewayAuth): Promise<string[]> {
    const catalog = new Set(await this.deps.routes.list(auth.tenantId));
    return [DEFAULT_MODEL, ...auth.models.filter((n) => n !== DEFAULT_MODEL && catalog.has(n))];
  }

  async route(auth: GatewayAuth, model: string): Promise<ResolvedRoute> {
    const local = (rerouted: boolean): ResolvedRoute => ({ model, backend: this.deps.defaultLocal.backend, backendModel: this.deps.defaultLocal.model, egress: false, rerouted, keyRef: null });
    // Spec 043 AC2: an authoring instance only ever uses an in-domain backend; without one it is refused, never rerouted out.
    if (auth.instanceClass === 'authoring') {
      const b = this.deps.backends.get(this.deps.defaultLocal.backend);
      if (b === undefined || b.egress) throw new GatewayError(503, 'domain-backend-unavailable', '没有可用的域内模型，创作会话暂不可用');
    }
    if (model === DEFAULT_MODEL) return local(false);
    // Spec 039 AC7: a domain-only instance (patient data + executable content) never leaves the domain, whatever it
    // asks for. Audited before the request goes on (ADR-0016: an audit failure refuses).
    if (auth.domainOnly === true) {
      if (!auth.models.includes(model)) throw new GatewayError(403, 'model_not_allowed', '该模型未分配给本空间');
      try {
        await this.deps.audit.record({ type: 'egress.rerouted', tenantId: auth.tenantId, actor: 'system', target: auth.instanceId, after: { instanceId: auth.instanceId, model, reason: 'domain-only' } });
      } catch {
        this.log({ level: 'alert', event: 'egress.check-failed', tenantId: auth.tenantId, instanceId: auth.instanceId });
        throw new GatewayError(503, 'audit_unavailable', '审计暂不可用，已拒绝');
      }
      return { ...local(true), reroutedReason: 'domain-only' };
    }
    // Only the models the instance's space routes to (security review M2): another model of the tenant's catalog —
    // say an egress model routed to another space — is refused.
    if (!auth.models.includes(model)) throw new GatewayError(403, 'model_not_allowed', '该模型未分配给本空间');
    const r = await this.deps.routes.get(auth.tenantId, model);
    if (r === undefined) throw new GatewayError(404, 'model_not_found', '模型不存在');
    const egressOff = !auth.egressAllowed || this.deps.egressEnabled === false;
    // REQ-EGR-004: with egress off, a model the catalog marks as egress goes local even if its backend is missing.
    if (r.egress && egressOff) return local(true);
    const backend = this.deps.backends.get(r.backend);
    if (backend === undefined) throw new GatewayError(503, 'backend_unavailable', '模型后端暂不可用');
    // Actual egress: the backend's declared location OR the catalog flag — never the tenant's word alone.
    const egress = backend.egress || r.egress;
    // All-in-domain mode (REQ-EGR-004): nothing leaves; the request goes to the local default instead.
    if (egress && egressOff) return local(true);
    // Key references resolve through OpenBao (spec 019 AC5): only a path naming this tenant, else unavailable.
    if (r.keyRef !== null && (this.deps.modelKeys === undefined || ModelKeySource.pathFor(auth.tenantId, r.keyRef) === undefined)) throw this.keyUnavailable(auth, model);
    return { model, backend: r.backend, backendModel: r.backendModel, egress, rerouted: false, keyRef: r.keyRef };
  }

  private keyUnavailable(auth: GatewayAuth, model: string): GatewayError {
    // Tenant and catalog name only — never the path's secret nor anything read.
    this.log({ level: 'alert', event: 'model.key-unavailable', tenantId: auth.tenantId, model });
    return new GatewayError(503, 'key_unavailable', '模型密钥暂不可用');
  }

  /** The provider key for the route (undefined without a key_ref). Any failure is 503 key_unavailable. */
  async backendKey(auth: GatewayAuth, route: ResolvedRoute): Promise<string | undefined> {
    if (route.keyRef === null) return undefined;
    try {
      if (this.deps.modelKeys === undefined) throw new Error('no key source');
      return await this.deps.modelKeys.get(auth.tenantId, route.keyRef);
    } catch {
      throw this.keyUnavailable(auth, route.model);
    }
  }

  /**
   * Spec 044 (NFR-SEC-009): every request of a personal or authoring instance is audited before it is forwarded —
   * instance, member, space, class, kernel version, composition hash, domain-only flag, model, route, the request body's
   * SHA-256 and the rule categories EgressGuard finds (≤ 32, counts only, never the text). An audit failure refuses (503).
   */
  /** The forwarded body's digest for `model.requested` (spec 021 table A A6: SHA-256 intl, SM3 sm), hex. */
  requestDigest(forwarded: string): string {
    return (this.deps.suite ?? INTL).hash.hex(Buffer.from(forwarded, 'utf8'));
  }

  async recordModelRequest(auth: GatewayAuth, route: ResolvedRoute, body: unknown, rawSha256: string, purpose?: string | null): Promise<void> {
    if (auth.instanceClass !== 'personal' && auth.instanceClass !== 'authoring') return;
    let findings: { rule: string; count: number }[] = [];
    try {
      findings = scanRequest(body, this.deps.formats).slice(0, 32);
    } catch {
      findings = [{ rule: 'scan-failed', count: 1 }];
    }
    try {
      await this.deps.audit.record({ type: 'model.requested', tenantId: auth.tenantId, actor: auth.memberId ?? 'system', target: auth.instanceId, after: {
        instanceId: auth.instanceId, memberId: auth.memberId ?? null, spaceId: auth.spaceId ?? null, purpose: purpose ?? null, instanceClass: auth.instanceClass, kernelVersion: auth.kernelVersion ?? null,
        compositionHash: auth.compositionHash ?? null, domainOnly: auth.domainOnly === true, model: route.model, route: route.egress ? 'egress' : 'domain', backend: route.backend, requestSha256: rawSha256, findings, origin: auth.instanceClass === 'authoring' ? 'authoring-instance' : 'personal-instance',
      } });
    } catch {
      this.log({ level: 'alert', event: 'model.request-audit-failed', tenantId: auth.tenantId, instanceId: auth.instanceId });
      throw new GatewayError(503, 'audit_unavailable', '审计暂不可用，已拒绝');
    }
  }

  /** Egress routes only: refuse on any identifier; every decision is audited first (fail closed). */
  async checkEgress(auth: GatewayAuth, route: ResolvedRoute, body: unknown): Promise<void> {
    if (!route.egress) return;
    try {
      // Content the rules cannot read (images, audio, files: base64) never leaves (security review M1).
      const hits = unscannableParts(body) > 0 ? [{ rule: 'non-text-content', count: unscannableParts(body) }] : scanRequest(body, this.deps.formats);
      const after = { instanceId: auth.instanceId, model: route.model, backend: route.backend, ...(hits.length > 0 ? { rules: hits } : {}) };
      await this.deps.audit.record({ type: hits.length > 0 ? 'egress.denied' : 'egress.allowed', tenantId: auth.tenantId, actor: 'system', target: auth.instanceId, after });
      if (hits.length > 0) {
        this.log({ level: 'warn', event: 'egress.denied', tenantId: auth.tenantId, instanceId: auth.instanceId, model: route.model, rules: hits.map((h) => h.rule) });
        throw new GatewayError(403, 'egress_denied', '请求包含真实标识，已拒绝出域', hits.map((h) => h.rule));
      }
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      this.log({ level: 'alert', event: 'egress.check-failed', tenantId: auth.tenantId, instanceId: auth.instanceId });
      throw new GatewayError(403, 'egress_check_failed', '出域检查失败，已拒绝');
    }
  }

  async meter(auth: GatewayAuth, route: ResolvedRoute, outcome: UsageOutcome, usage?: { prompt_tokens?: number; completion_tokens?: number }): Promise<void> {
    const row: UsageRow = {
      tenantId: auth.tenantId,
      model: route.model,
      backend: route.backend,
      egress: route.egress,
      outcome: outcome === 'ok' && route.rerouted ? 'rerouted' : outcome,
      promptTokens: tokens(usage?.prompt_tokens),
      completionTokens: tokens(usage?.completion_tokens),
    };
    await this.deps.usage.add(row).catch(() => this.log({ level: 'warn', event: 'usage.write-failed', tenantId: auth.tenantId, model: route.model }));
  }
}
