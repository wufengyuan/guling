// Model gateway decisions (spec 013, ADR-0020): who is calling (instance-bound credential), where the request goes
// (tenant catalog / platform default / all-in-domain reroute), whether it may leave (rule-based egress check, audited)
// and what it cost (usage). HTTP and streaming live in apps/model-gateway.
import type { KeyObject } from 'node:crypto';
import { INTL, verifyModelToken, type CryptoSuite, type Sm2PublicKey } from '@guling/crypto';
import type { AuditSink } from './audit.ts';
import { AliasCheckFailed, EgressAliases, sortedJson } from './egress-alias.ts';
import { combinePlan, planScan, scanText, type EgressHit, type IdentifierFormat, type TextHits } from './egress-guard.ts';
import type { BackendAuth, BackendKind } from './model-backends.ts';
import { DEFAULT_MODEL_MAX_OUTPUT_TOKENS, UNKNOWN_MODEL_MAX_OUTPUT_TOKENS, effectiveMaxOutputTokens } from './model-output-limits.ts';
import { isMemberBackend, isMemberKeyRef, isProviderBackend, providerUrlProblem } from './model-provider-rules.ts';
import { ScopedCache, scopeKey } from './review-cache.ts';
import { ReviewFailed, SUPERVISOR_PROMPT_VERSION, type UnitVerdict } from './review-supervisor.ts';
import { UnitCollector } from './review-units.ts';
import { identifierRefusalMessage } from './turn-failure.ts';

export const DEFAULT_MODEL = 'guling-default';

/**
 * 2026-11-29: the reply cap a kernel profile gives a model id — the platform default model's for `guling-default`, else
 * the catalogue row's or member provider model's (set value or name-family default); a name without a row gets the
 * conservative unknown default. The gateway clamps to the same value (ResolvedRoute.maxOutputTokens).
 */
export function profileReplyCap(id: string, row: { backendModel: string; maxOutputTokens?: number | null } | undefined): number {
  if (id === DEFAULT_MODEL) return DEFAULT_MODEL_MAX_OUTPUT_TOKENS;
  return row === undefined ? UNKNOWN_MODEL_MAX_OUTPUT_TOKENS : effectiveMaxOutputTokens(row.maxOutputTokens, row.backendModel);
}

export interface ModelRoute {
  backend: string;
  backendModel: string;
  egress: boolean;
  keyRef: string | null;
  /** Spec 054: the version of the tenant's key override on a deployment backend (its key_ref is then `…/tp-o-<backend>`). */
  keyVersion?: number;
  /** Spec 054: the tenant provider of a `tp-` backend, read with the catalog row (same query, RLS). */
  provider?: TenantProvider;
  /** Spec 054 (2026-11-27): a member's own provider model (`mp-` backend) — the only member whose personal instance may use it. */
  owner?: string;
  /** 2026-11-29: the reply cap set for the model (null / absent: the name-family default). */
  maxOutputTokens?: number | null;
}
/** Spec 054: a tenant-added model provider as the gateway uses it — always egress, key on the tenant's own path. */
export interface TenantProvider {
  url: string;
  kind: string;
  keyVersion: number;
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
  /**
   * 4.10a re-review 2 (defence in depth behind the route lock): a live session on the instance received a mode-B executor
   * result (`sessions.l3_wrapped_at`); its possibly-egress requests are refused. Absent = false.
   */
  l3Wrapped?: boolean;
  /**
   * Spec 024 AC27 (review M6): an executor-pool instance hosts an executor that was served L3 (its executor unfinished or
   * its session live); its possibly-egress requests are refused, judged on every request. Absent = false.
   */
  executorL3Served?: boolean;
}

export interface ModelInstanceAuth {
  /** A live instance (starting / ready / draining) of an active tenant, or undefined. */
  lookup(instanceId: string): Promise<InstanceFacts | undefined>;
}
export interface ModelRouteSource {
  /** `mp-<id>.<model>` names resolve to the member provider row only (never a catalog row), with its `owner`. */
  get(tenantId: string, name: string): Promise<ModelRoute | undefined>;
  list(tenantId: string): Promise<string[]>;
  /** Spec 054 (2026-11-27): the model names of a member's own providers. */
  memberModels?(tenantId: string, memberId: string): Promise<string[]>;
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
  /** `version` (spec 054): the provider's key version — a re-keyed provider never gets the cached old key. */
  async get(tenantId: string, keyRef: string, version?: number): Promise<string> {
    const path = ModelKeySource.pathFor(tenantId, keyRef);
    if (path === undefined) throw new Error('key_ref does not belong to the tenant');
    const id = `${tenantId}\0${path}\0${version ?? 0}`;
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
  /** 4.10a re-review 2: see InstanceFacts.l3Wrapped. */
  l3Wrapped?: boolean;
  /** Spec 024 AC27: see InstanceFacts.executorL3Served. */
  executorL3Served?: boolean;
}
export interface ResolvedRoute {
  model: string;
  backend: string;
  backendModel: string;
  egress: boolean;
  rerouted: boolean;
  /** Spec 039 AC7: set when the instance is domain-only (response header `X-Guling-Rerouted: domain-only`). */
  reroutedReason?: 'domain-only';
  /** Dev-only switch (compose-dev): a domain-only instance's egress catalog model used as routed; audited. */
  override?: 'domain-only-override';
  /** The catalog row's key reference (validated for this tenant), resolved by `backendKey` right before the call. */
  keyRef: string | null;
  /** Spec 054: key version of a tenant key override (the key cache is keyed by it: a new key applies on the next request). */
  keyVersion?: number;
  /** Spec 054: a tenant provider route — its URL (checked again here) and key version. */
  provider?: TenantProvider;
  /**
   * 2026-11-29: the reply cap of the model actually used (the set value or the name-family default; the platform default
   * model's when rerouted). `max_tokens` / `max_completion_tokens` are clamped to it before forwarding.
   */
  maxOutputTokens?: number;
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

/** Rule judgements above this many uncached characters leave the event loop (spec 022 AC9). */
export const MAIN_THREAD_SCAN_CHARS = 64 * 1024;

export interface EgressTiming {
  ruleMs: number;
  reviewMs: number;
  auditMs: number;
  units: number;
  cached: number;
  providerOrigin: number;
}

/** Spec 022 AC4: review counts of `egress.*` audit rows (counts and prompt version only). */
export interface ReviewCounts {
  units: number;
  cached: number;
  providerOrigin: number;
  flagged: number;
  version: string;
  /** Security review M1: the supervisor's backend kind and model. */
  supervisor?: { kind: string; model: string };
}

/** What `checkEgress` decided: the body to forward (aliased on egress routes) and the aliases to restore. */
export interface EgressDecision {
  forward: unknown;
  aliases: Map<string, string>;
  /** Rule findings (spec 044 `model.requested`), when the rules ran. */
  findings?: EgressHit[];
}

interface Origin {
  /** Suite digests of each tool call's raw arguments, in order (security review N2). */
  args: string[];
}

/** The parts of an assistant message that the provider-origin digest covers (spec 022 AC5): content and tool calls. */
function originForm(m: { content?: unknown; tool_calls?: unknown }): { form: string; rawArgs: string[] } | undefined {
  const content = typeof m.content === 'string' ? m.content.trim() : m.content === null || m.content === undefined ? '' : undefined;
  if (content === undefined) return undefined;
  const calls = Array.isArray(m.tool_calls) ? m.tool_calls : m.tool_calls === undefined || m.tool_calls === null ? [] : undefined;
  if (calls === undefined) return undefined;
  const rawArgs: string[] = [];
  const tools: { name: string; arguments: string }[] = [];
  for (const c of calls as { function?: { name?: unknown; arguments?: unknown } }[]) {
    const name = c?.function?.name;
    const args = c?.function?.arguments;
    if (typeof name !== 'string' || typeof args !== 'string') return undefined;
    rawArgs.push(args);
    let norm = args;
    try {
      norm = sortedJson(JSON.parse(args));
    } catch {
      // not JSON: the raw text is the form
    }
    tools.push({ name, arguments: norm });
  }
  return { form: sortedJson({ content, tool_calls: tools }), rawArgs };
}

/** Spec 052: an inline image part the gateway may forward: `image_url` with a base64 data URI of an accepted type. */
const DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]*={0,2}$/;
/** Spec 052: what a request's message content holds besides text (counts and decoded sizes only, never content). */
export interface MediaParts {
  /** Decoded byte sizes of the inline images, in order. */
  images: number[];
  /** Other non-text parts (remote image URLs, audio, files…), which nothing can inspect. */
  other: number;
}
/** The data URI of a canonical inline image part — exactly `{type, image_url: {url, detail?}}`; anything else is not one. */
function isDataImage(part: unknown): string | undefined {
  const p = part as { type?: unknown; image_url?: unknown } | null;
  if (p === null || typeof p !== 'object' || p.type !== 'image_url' || p.image_url === null || typeof p.image_url !== 'object') return undefined;
  // Security review L1: no extra fields ride along unscanned with an image part.
  if (Object.keys(p).some((k) => k !== 'type' && k !== 'image_url')) return undefined;
  const iu = p.image_url as { url?: unknown; detail?: unknown };
  if (Object.keys(iu).some((k) => k !== 'url' && k !== 'detail')) return undefined;
  if (iu.detail !== undefined && iu.detail !== 'low' && iu.detail !== 'high' && iu.detail !== 'auto') return undefined;
  return typeof iu.url === 'string' && DATA_IMAGE.test(iu.url) ? iu.url : undefined;
}
export function mediaParts(body: unknown): MediaParts {
  const out: MediaParts = { images: [], other: 0 };
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return out;
  for (const m of messages) {
    const content = (m as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if ((part as { type?: unknown } | null)?.type === 'text') continue;
      const url = isDataImage(part);
      if (url === undefined) out.other++;
      else {
        const b64 = url.slice(url.indexOf(',') + 1);
        out.images.push(Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0));
      }
    }
  }
  return out;
}
const imagesUnsupported = () => new GatewayError(400, 'images_unsupported', '该模型不支持图片输入');
/** Spec 052: the audit form of a request's images — count and decoded sizes (≤ 32 listed), never content or digests. */
const imageSummary = (m: MediaParts) => ({ count: m.images.length, bytes: m.images.slice(0, 32) });

/**
 * Spec 052: the request without its inline image parts (rules, review units and aliases only ever see this), and a way to
 * put the parts back, at their original positions, into a body of the same shape. Fails closed on a shape change.
 */
export function withoutImages(body: unknown): { body: unknown; restore(rewritten: unknown): unknown } {
  const b = body as { messages?: unknown } | null;
  if (b === null || typeof b !== 'object' || !Array.isArray(b.messages)) return { body, restore: (r) => r };
  const removed = new Map<number, { at: number; part: unknown }[]>();
  const messages = b.messages.map((m: unknown, i: number) => {
    const content = (m as { content?: unknown } | null)?.content;
    if (!Array.isArray(content) || !content.some((p) => isDataImage(p) !== undefined)) return m;
    const kept: unknown[] = [];
    const parts: { at: number; part: unknown }[] = [];
    content.forEach((p, at) => (isDataImage(p) === undefined ? kept.push(p) : parts.push({ at, part: p })));
    removed.set(i, parts);
    return { ...(m as Record<string, unknown>), content: kept };
  });
  if (removed.size === 0) return { body, restore: (r) => r };
  return {
    body: { ...(b as Record<string, unknown>), messages },
    restore(rewritten: unknown) {
      const rw = rewritten as { messages?: unknown } | null;
      if (rw === null || typeof rw !== 'object' || !Array.isArray(rw.messages) || rw.messages.length !== messages.length) throw new Error('image restore: shape changed');
      const out = rw.messages.map((m: unknown, i: number) => {
        const parts = removed.get(i);
        if (parts === undefined) return m;
        const content = (m as { content?: unknown } | null)?.content;
        if (!Array.isArray(content) || content.length !== (messages[i] as { content: unknown[] }).content.length) throw new Error('image restore: shape changed');
        const merged = [...content];
        for (const { at, part } of parts) merged.splice(at, 0, part);
        return { ...(m as Record<string, unknown>), content: merged };
      });
      return { ...(rw as Record<string, unknown>), messages: out };
    },
  };
}
const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then((v) => {
      clearTimeout(t);
      resolve(v);
    }, (e: unknown) => {
      clearTimeout(t);
      reject(e instanceof Error ? e : new Error('lookup failed'));
    });
  });
/** Resolves when `p` settles or after `ms`, whichever comes first (never rejects). */
const settledWithin = (p: Promise<unknown>, ms: number): Promise<void> => withTimeout(p, ms).then(() => undefined, () => undefined);
type ReviewVerdict = { injection: boolean; identifiers: boolean };
/** Spec 054: how the gateway treats every tenant provider backend. */
const TENANT_PROVIDER_BACKEND = { egress: true, auth: 'tenant' as const, kind: 'openai-compatible' as const };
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
    /**
     * Configured backends (MODEL_BACKENDS_FILE, spec 022 AC1) and whether each one is outside the domain — a deployment
     * fact, not the tenant's word. `auth` absent (older call sites): a catalog key_ref is used when present.
     */
    backends: Map<string, { egress: boolean; auth?: BackendAuth; kind?: BackendKind; imageInput?: boolean }>;
    /**
     * Spec 052: inline images may go to egress backends (`GULING_EGRESS_IMAGES`, `parseEgressImages`). Rules and the
     * supervisor cannot read images, so this is a deployment decision, not a check. Absent / false: refused.
     */
    egressImages?: boolean;
    /** Spec 022 AC2: `auth: platform` keys read from OpenBao at start-up (memory only). */
    platformKeys?: ReadonlyMap<string, string>;
    /** Spec 022 AC3 / AC4: the local supervisor. Absent: every egress review fails (refused). */
    supervisor?: { review(tenantId: string, units: string[], deadline: number): Promise<UnitVerdict[]> };
    /** Security review M1: which supervisor reviewed (kind and model), written into the `review` audit payload. */
    supervisorInfo?: { kind: BackendKind; model: string };
    /** Egress review deadline including queueing (SUPERVISOR_EGRESS_DEADLINE_MS, default 5000). */
    egressDeadlineMs?: number;
    /** Spec 022 AC9: rule judgements over more than 64 Ki uncached characters go to the worker pool. */
    scanOffload?: (texts: string[]) => Promise<TextHits[]>;
    /** Spec 022 AC8: the per-process alias key (default: 32 random bytes). */
    aliasKey?: Uint8Array;
    /** Spec 022 AC12: instance fact lookups slower than this refuse (default 5000 ms). */
    instanceLookupTimeoutMs?: number;
    /** Benchmark only (design 4): per-request timings; never set by the production composition root. */
    onTiming?: (t: EgressTiming) => void;
    now?: () => number;
    defaultLocal: { backend: string; model: string };
    /** Global switch (all-in-domain deployment): false reroutes every egress request to the local default. */
    egressEnabled?: boolean;
    /** Spec 054: GULING_DEPLOYMENT=compose-dev — tenant provider URLs may be plain http (synthetic data only). */
    devProviderUrls?: boolean;
    /**
     * Development only (prototype period): GULING_DEV_DOMAIN_ONLY_EGRESS=1, honoured only with GULING_DEPLOYMENT=compose-dev
     * (`parseDomainOnlyEgressOverride`). A domain-only or authoring instance may then use an egress catalog model of its
     * own space routes instead of being rerouted / refused. Everything else is unchanged: tenant egress switch, keys,
     * L3 checks, EgressGuard rules, supervisor review, aliases; each such route is audited `egress.domain-only-override`
     * before it is used (an audit failure refuses).
     */
    domainOnlyEgressOverride?: boolean;
    log?: (e: Record<string, unknown>) => void;
    /** The deployment suite (spec 021 table A A6: the forwarded body's digest in `model.requested`); default intl. */
    suite?: CryptoSuite;
  };

  /** Spec 022 AC5: rule results per (tenant, instance); supervisor verdicts per (tenant, space) and (tenant, instance); provider origin per (tenant, instance, backend). */
  readonly ruleCache: ScopedCache<TextHits>;
  readonly reviewCache: ScopedCache<{ injection: boolean; identifiers: boolean }>;
  readonly originCache: ScopedCache<Origin>;
  /** Supervisor reviews in progress per (instance scope, unit digest): concurrent requests await instead of re-queueing. */
  private readonly reviewInflight = new Map<string, { tenantId: string; done: Promise<ReviewVerdict | undefined> }>();
  private readonly aliases: EgressAliases;

  constructor(deps: ModelGatewayService['deps']) {
    const local = deps.backends.get(deps.defaultLocal.backend);
    // Legacy maps without `kind`: only the in-domain kinds by name (spec 013); with kind: any configured egress: false backend.
    const legacyLocal = local !== undefined && local.kind === undefined && (deps.defaultLocal.backend === 'sim' || deps.defaultLocal.backend === 'ollama');
    if (local === undefined || local.egress !== false || (local.kind === undefined && !legacyLocal)) throw new Error('the default model must use a configured in-domain backend (egress: false)');
    this.deps = deps;
    const suite = deps.suite ?? INTL;
    this.ruleCache = new ScopedCache({ suite, ...(deps.now ? { now: deps.now } : {}) });
    this.reviewCache = new ScopedCache({ suite, ...(deps.now ? { now: deps.now } : {}) });
    this.originCache = new ScopedCache({ suite, ...(deps.now ? { now: deps.now } : {}) });
    this.aliases = new EgressAliases({ suite, key: deps.aliasKey ?? globalThis.crypto.getRandomValues(new Uint8Array(32)) });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Spec 022 AC12: whether a backend is in-domain — only `egress === false` in the backends file counts. */
  private inDomain(backend: string): boolean {
    return this.deps.backends.get(backend)?.egress === false;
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
    // Spec 022 AC12: a failed or slow instance-facts lookup refuses (never a default class or domain flag).
    let found: InstanceFacts | undefined;
    try {
      found = await withTimeout(this.deps.instances.lookup(token.instanceId), this.deps.instanceLookupTimeoutMs ?? 5000);
    } catch {
      this.log({ level: 'alert', event: 'model.instance-facts-unavailable', instanceId: token.instanceId });
      throw new GatewayError(503, 'instance-facts-unavailable', '实例信息暂不可用，已拒绝');
    }
    if (found === undefined) throw refuse();
    if (found.instanceClass === 'personal' && typeof found.domainOnly !== 'boolean') {
      this.log({ level: 'alert', event: 'model.instance-facts-unavailable', instanceId: token.instanceId, detail: 'incomplete' });
      throw new GatewayError(503, 'instance-facts-unavailable', '实例信息暂不可用，已拒绝');
    }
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
      ...(found.kernelVersion === undefined ? {} : { kernelVersion: found.kernelVersion }), ...(found.compositionHash ? { compositionHash: found.compositionHash } : {}), ...(found.memberId ? { memberId: found.memberId } : {}), ...(found.spaceId ? { spaceId: found.spaceId } : {}), ...(found.l3Wrapped === true ? { l3Wrapped: true } : {}), ...(found.executorL3Served === true ? { executorL3Served: true } : {}) };
  }

  async listModels(auth: GatewayAuth): Promise<string[]> {
    const catalog = new Set(await this.deps.routes.list(auth.tenantId));
    // 2026-11-27: a personal instance also lists its member's own provider models (when its profile holds them).
    if (auth.instanceClass === 'personal' && typeof auth.memberId === 'string' && this.deps.routes.memberModels !== undefined) for (const n of await this.deps.routes.memberModels(auth.tenantId, auth.memberId)) catalog.add(n);
    return [DEFAULT_MODEL, ...auth.models.filter((n) => n !== DEFAULT_MODEL && catalog.has(n))];
  }

  async route(auth: GatewayAuth, model: string): Promise<ResolvedRoute> {
    const local = (rerouted: boolean): ResolvedRoute => ({ model, backend: this.deps.defaultLocal.backend, backendModel: this.deps.defaultLocal.model, egress: false, rerouted, keyRef: null, maxOutputTokens: DEFAULT_MODEL_MAX_OUTPUT_TOKENS });
    // Spec 043 AC2: an authoring instance only ever uses an in-domain backend; without one it is refused, never rerouted out.
    if (auth.instanceClass === 'authoring' && !this.inDomain(this.deps.defaultLocal.backend)) throw new GatewayError(503, 'domain-backend-unavailable', '没有可用的域内模型，创作会话暂不可用');
    if (model === DEFAULT_MODEL) return this.domainOnlyCheck(auth, local(false));
    // Spec 039 AC7: a domain-only instance (patient data + executable content) never leaves the domain, whatever it
    // asks for. Audited before the request goes on (ADR-0016: an audit failure refuses).
    // Spec 043 revision (2026-11-23): a catalog model that is in the domain on both layers (backend `egress: false`,
    // catalog flag false) is used as routed even by a domain-only instance — the request still never leaves the domain;
    // its key (none, tenant key_ref or platform key) is checked by the common path below. Anything else (egress on either
    // layer, a missing row or backend) is rerouted to the local default as before.
    const own = auth.domainOnly === true ? await this.deps.routes.get(auth.tenantId, model) : undefined;
    const ownInDomain = own !== undefined && !own.egress && this.deps.backends.get(own.backend)?.egress === false;
    // Development override: an existing catalog row goes through the common path below (and domainOnlyCheck audits it).
    const overridden = this.deps.domainOnlyEgressOverride === true && own !== undefined;
    if (auth.domainOnly === true && !ownInDomain && !overridden) {
      if (!auth.models.includes(model)) throw new GatewayError(403, 'model_not_allowed', '该模型未分配给本空间');
      return this.domainOnlyReroute(auth, local(true));
    }
    // Development override with egress off (security review L1): the same reroute audit and header as without it.
    const offLocal = () => (overridden && auth.domainOnly === true ? this.domainOnlyReroute(auth, local(true)) : local(true));
    // Only the models the instance's space routes to (security review M2): another model of the tenant's catalog —
    // say an egress model routed to another space — is refused.
    if (!auth.models.includes(model)) throw new GatewayError(403, 'model_not_allowed', '该模型未分配给本空间');
    const r = await this.deps.routes.get(auth.tenantId, model);
    if (r === undefined) throw new GatewayError(404, 'model_not_found', '模型不存在');
    // Spec 054 (2026-11-27): a member's own provider model only for that member's personal instance — the member comes from
    // the instance row (auth_model_instance), never the request; anything uncertain refuses (宪章 4).
    const memberProvider = isMemberBackend(r.backend);
    if (memberProvider && (auth.instanceClass !== 'personal' || typeof auth.memberId !== 'string' || auth.memberId === '' || typeof r.owner !== 'string' || r.owner !== auth.memberId)) {
      this.log({ level: 'warn', event: 'model.member-model-refused', tenantId: auth.tenantId, instanceId: auth.instanceId, model });
      throw new GatewayError(403, 'model_not_allowed', '该模型只属于添加它的成员');
    }
    // A member's own key is never the key of anything else (a catalogue row naming `tp-m-*`).
    if (!memberProvider && isMemberKeyRef(r.keyRef)) throw this.keyUnavailable(auth, model);
    const egressOff = !auth.egressAllowed || this.deps.egressEnabled === false;
    // REQ-EGR-004: with egress off, a model the catalog marks as egress goes local even if its backend is missing.
    if (r.egress && egressOff) return offLocal();
    // Spec 054: a `tp-` backend is a tenant provider — ALWAYS egress with a tenant key, whatever any file says; only its
    // own row (same tenant, same query) supplies the URL, checked again here (https outside compose-dev).
    const tenantProvider = isProviderBackend(r.backend) || memberProvider;
    if (tenantProvider && (r.provider === undefined || providerUrlProblem(r.provider.url, this.deps.devProviderUrls === true) !== undefined)) throw new GatewayError(503, 'backend_unavailable', '模型后端暂不可用');
    const backend = tenantProvider ? TENANT_PROVIDER_BACKEND : this.deps.backends.get(r.backend);
    if (backend === undefined) throw new GatewayError(503, 'backend_unavailable', '模型后端暂不可用');
    // Actual egress: the backend's declared location OR the catalog flag — never the tenant's word alone. Spec 022 AC12:
    // only `egress === false` in the backends file is in-domain.
    const egress = backend.egress !== false || r.egress;
    // All-in-domain mode (REQ-EGR-004): nothing leaves; the request goes to the local default instead.
    if (egress && egressOff) return offLocal();
    // Spec 022 AC2: the backend's `auth` decides the key source; the two sources never mix.
    if (backend.auth === 'none' && r.keyRef !== null) throw this.keyUnavailable(auth, model);
    if (backend.auth === 'tenant' && r.keyRef === null) throw this.keyUnavailable(auth, model);
    if (backend.auth === 'platform' && (r.keyRef !== null || this.deps.platformKeys?.get(r.backend) === undefined)) throw this.keyUnavailable(auth, model);
    // Key references resolve through OpenBao (spec 019 AC5): only a path naming this tenant, else unavailable.
    if (r.keyRef !== null && (this.deps.modelKeys === undefined || ModelKeySource.pathFor(auth.tenantId, r.keyRef) === undefined)) throw this.keyUnavailable(auth, model);
    // Security review L2: the L3 refusals come before the domain-only decision (no override audit for a refused route).
    return this.domainOnlyCheck(auth, await this.l3Check(auth, { model, backend: r.backend, backendModel: r.backendModel, egress, rerouted: false, keyRef: r.keyRef, maxOutputTokens: effectiveMaxOutputTokens(r.maxOutputTokens, r.backendModel), ...(r.keyVersion === undefined ? {} : { keyVersion: r.keyVersion }), ...(tenantProvider ? { provider: r.provider! } : {}) }));
  }

  /** Spec 039 AC7: a domain-only instance's request goes to the local default, audited first (an audit failure refuses). */
  private async domainOnlyReroute(auth: GatewayAuth, local: ResolvedRoute): Promise<ResolvedRoute> {
    try {
      await this.deps.audit.record({ type: 'egress.rerouted', tenantId: auth.tenantId, actor: 'system', target: auth.instanceId, after: { instanceId: auth.instanceId, model: local.model, reason: 'domain-only' } });
    } catch {
      this.log({ level: 'alert', event: 'egress.check-failed', tenantId: auth.tenantId, instanceId: auth.instanceId });
      throw new GatewayError(503, 'audit_unavailable', '审计暂不可用，已拒绝');
    }
    return this.domainOnlyCheck(auth, { ...local, reroutedReason: 'domain-only' });
  }

  /**
   * 4.10a re-review 2 (defence in depth): an instance with a live session whose history holds marked L3 values (mode B)
   * never sends a request to a possibly-egress route — independent of the route lock and of the `l3-marker` rule. Audited
   * before refusing (an audit failure refuses with 503).
   */
  private async l3Check(auth: GatewayAuth, route: ResolvedRoute): Promise<ResolvedRoute> {
    // Spec 024 AC27 (review M6): the same for an executor-pool instance with an executor that was served L3 (the route is
    // resolved afresh on every request: a catalog row moved to an egress backend mid-session is caught here).
    const rule = auth.executorL3Served === true ? 'executor-l3-served' : auth.l3Wrapped === true ? 'l3-wrapped-session' : undefined;
    if (rule === undefined || (!route.egress && this.inDomain(route.backend))) return route;
    this.log({ level: 'alert', event: 'egress.l3-refused', tenantId: auth.tenantId, instanceId: auth.instanceId, model: route.model, rule });
    try {
      await this.deps.audit.record({ type: 'egress.denied', tenantId: auth.tenantId, actor: 'system', target: auth.instanceId, after: { instanceId: auth.instanceId, model: route.model, backend: route.backend, rules: [{ rule, count: 1 }] } });
    } catch {
      throw new GatewayError(503, 'audit_unavailable', '审计暂不可用，已拒绝');
    }
    throw new GatewayError(403, 'egress_denied', '该实例上的会话含高敏数据，不能使用可能出域的模型', [rule]);
  }

  /**
   * Spec 022 AC12: an authoring or domain-only instance whose request resolves to an egress backend is refused (never
   * reviewed and sent out); the refusal is audited in `model.requested`.
   */
  private async domainOnlyCheck(auth: GatewayAuth, route: ResolvedRoute): Promise<ResolvedRoute> {
    if (!(auth.instanceClass === 'authoring' || auth.domainOnly === true) || (this.inDomain(route.backend) && !route.egress)) return route;
    // Development override (compose-dev only): used as routed — never rerouted — and still reviewed by checkEgress.
    // Only a configured backend; audited first (an audit failure refuses).
    if (this.deps.domainOnlyEgressOverride === true && !route.rerouted && this.deps.backends.has(route.backend)) {
      this.log({ level: 'alert', event: 'egress.domain-only-override', tenantId: auth.tenantId, instanceId: auth.instanceId, backend: route.backend, model: route.model });
      try {
        await this.deps.audit.record({ type: 'egress.domain-only-override', tenantId: auth.tenantId, actor: auth.memberId ?? 'system', target: auth.instanceId, after: {
          instanceId: auth.instanceId, memberId: auth.memberId ?? null, spaceId: auth.spaceId ?? null, instanceClass: auth.instanceClass ?? 'space', domainOnly: auth.domainOnly === true, model: route.model, backend: route.backend, reason: 'domain-only-override',
        } });
      } catch {
        throw new GatewayError(503, 'audit_unavailable', '审计暂不可用，已拒绝');
      }
      return { ...route, egress: true, override: 'domain-only-override' };
    }
    this.log({ level: 'alert', event: 'egress.domain-only-refused', tenantId: auth.tenantId, instanceId: auth.instanceId, backend: route.backend });
    try {
      await this.deps.audit.record({ type: 'model.requested', tenantId: auth.tenantId, actor: auth.memberId ?? 'system', target: auth.instanceId, after: {
        instanceId: auth.instanceId, memberId: auth.memberId ?? null, spaceId: auth.spaceId ?? null, instanceClass: auth.instanceClass ?? 'space', domainOnly: auth.domainOnly === true, model: route.model, route: 'egress', backend: route.backend, result: 'denied', reason: 'domain-only-egress-backend',
      } });
    } catch {
      throw new GatewayError(503, 'audit_unavailable', '审计暂不可用，已拒绝');
    }
    throw new GatewayError(403, 'egress_denied', '该实例只能使用域内模型，已拒绝', ['domain-only-egress-backend']);
  }

  private keyUnavailable(auth: GatewayAuth, model: string): GatewayError {
    // Tenant and catalog name only — never the path's secret nor anything read.
    this.log({ level: 'alert', event: 'model.key-unavailable', tenantId: auth.tenantId, model });
    return new GatewayError(503, 'key_unavailable', '模型密钥暂不可用');
  }

  /** The provider key for the route (undefined without a key_ref). Any failure is 503 key_unavailable. */
  async backendKey(auth: GatewayAuth, route: ResolvedRoute): Promise<string | undefined> {
    // Spec 054: a tenant provider's key is only ever its own catalog key_ref (never a platform key).
    const b = route.provider === undefined ? this.deps.backends.get(route.backend) : undefined;
    if (b?.auth === 'platform') {
      const key = this.deps.platformKeys?.get(route.backend);
      if (key === undefined) throw this.keyUnavailable(auth, route.model);
      return key;
    }
    if (route.keyRef === null) return undefined;
    try {
      if (this.deps.modelKeys === undefined) throw new Error('no key source');
      return await this.deps.modelKeys.get(auth.tenantId, route.keyRef, route.provider?.keyVersion ?? route.keyVersion);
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

  async recordModelRequest(auth: GatewayAuth, route: ResolvedRoute, body: unknown, rawSha256: string, purpose?: string | null, known?: EgressHit[]): Promise<void> {
    if (auth.instanceClass !== 'personal' && auth.instanceClass !== 'authoring') return;
    const media = mediaParts(body);
    let findings: { rule: string; count: number }[] = [];
    try {
      // Spec 022 AC9: the rule findings of the egress check when it ran; otherwise the cached / worker path.
      findings = (known ?? (await this.ruleScan(auth, body))).slice(0, 32);
    } catch {
      findings = [{ rule: 'scan-failed', count: 1 }];
    }
    try {
      await this.deps.audit.record({ type: 'model.requested', tenantId: auth.tenantId, actor: auth.memberId ?? 'system', target: auth.instanceId, after: {
        instanceId: auth.instanceId, memberId: auth.memberId ?? null, spaceId: auth.spaceId ?? null, purpose: purpose ?? null, instanceClass: auth.instanceClass, kernelVersion: auth.kernelVersion ?? null,
        compositionHash: auth.compositionHash ?? null, domainOnly: auth.domainOnly === true, model: route.model, route: route.egress ? 'egress' : 'domain', backend: route.backend, requestSha256: rawSha256, findings, ...(media.images.length > 0 ? { images: imageSummary(media) } : {}), ...(route.rerouted ? { rerouted: true } : {}), ...(route.override === undefined ? {} : { override: route.override }), origin: auth.instanceClass === 'authoring' ? 'authoring-instance' : 'personal-instance',
      } });
    } catch {
      this.log({ level: 'alert', event: 'model.request-audit-failed', tenantId: auth.tenantId, instanceId: auth.instanceId });
      throw new GatewayError(503, 'audit_unavailable', '审计暂不可用，已拒绝');
    }
  }

  /** Rule findings with the (tenant, instance) rule cache; more than 64 Ki uncached characters go to the worker pool. */
  private async ruleScan(auth: GatewayAuth, body: unknown): Promise<EgressHit[]> {
    // Spec 052: image data is never scanned as text (base64 is not text, and the rules would only find noise in it).
    const plan = planScan(withoutImages(body).body);
    const scope = scopeKey({ tenantId: auth.tenantId, instanceId: auth.instanceId });
    const keys = plan.texts.map((t) => this.ruleCache.key(t));
    const results: (TextHits | undefined)[] = keys.map((k) => this.ruleCache.getByKey(scope, k));
    const missing = plan.texts.flatMap((t, i) => (results[i] === undefined ? [i] : []));
    const chars = missing.reduce((n, i) => n + plan.texts[i]!.length, 0);
    const scanned = chars > MAIN_THREAD_SCAN_CHARS && this.deps.scanOffload !== undefined ? await this.deps.scanOffload(missing.map((i) => plan.texts[i]!)) : missing.map((i) => scanText(plan.texts[i]!, this.deps.formats));
    if (scanned.length !== missing.length) throw new Error('scan result count');
    missing.forEach((i, k) => {
      results[i] = scanned[k]!;
      this.ruleCache.setByKey(scope, keys[i]!, scanned[k]!);
    });
    return combinePlan(plan, results as TextHits[]);
  }

  /**
   * Review units of an egress request (spec 022 AC5): every unit except those of assistant messages this backend itself
   * produced for this instance (provider origin) — content and tool call names / arguments only; a tool call's raw
   * arguments view only when its digest equals the recorded raw arguments.
   */
  private egressUnits(auth: GatewayAuth, route: ResolvedRoute, body: unknown): { units: string[]; providerOrigin: number } {
    const c = new UnitCollector();
    let providerOrigin = 0;
    const scope = scopeKey({ tenantId: auth.tenantId, instanceId: auth.instanceId, backend: route.backend });
    const b = body as { messages?: unknown };
    const rest: Record<string, unknown> = { ...(b as Record<string, unknown>) };
    const extra: string[] = [];
    if (Array.isArray(b.messages)) {
      rest.messages = b.messages.map((m: unknown) => {
        const msg = m as { role?: unknown; content?: unknown; tool_calls?: unknown } | null;
        if (msg?.role !== 'assistant') return m;
        const f = originForm(msg);
        if (f === undefined) return m;
        const origin = this.originCache.get(scope, f.form);
        if (origin === undefined) return m;
        providerOrigin++;
        const { content: _c, tool_calls: _t, ...others } = msg as Record<string, unknown>;
        f.rawArgs.forEach((raw, k) => {
          if (origin.args[k] !== this.originCache.key(raw)) extra.push(raw);
        });
        return others;
      });
    }
    c.value(rest);
    for (const raw of extra) c.string(raw, { rawView: 'only' });
    return { units: c.units().map((u) => u.text), providerOrigin };
  }

  /**
   * Supervisor review of the uncached units (2026-11-29: first turn refused right after a gateway restart). With an empty
   * cache, concurrent requests of one instance carry the same units (system prompt, tool definitions) and each queued
   * all of them, so the later ones were refused at admission (`estimate`) and only a resend, after the first had filled
   * the cache, went through. Now a unit another request of the same scope is already reviewing is awaited instead of
   * queued again, and the review is retried once — within the same deadline — when the first attempt failed only
   * because of other work: an admission refusal (`estimate` / `share`) while other reviews of this tenant were running,
   * or an awaited review of another request that failed. Every other failure, and a second one, throws ReviewFailed
   * (the caller refuses: fail closed). Verdicts in unit order.
   */
  private async reviewUncached(tenantId: string, scope: string, units: string[], deadline: number): Promise<ReviewVerdict[]> {
    const supervisor = this.deps.supervisor;
    if (supervisor === undefined) throw new ReviewFailed('backend');
    const got = new Map<string, ReviewVerdict>();
    const all = () => (units.every((u) => got.has(u)) ? units.map((u) => got.get(u)!) : undefined);
    for (let round = 0; ; round++) {
      const pending = [...new Set(units)].filter((u) => {
        if (got.has(u)) return false;
        const hit = this.reviewCache.get(scope, u);
        if (hit !== undefined) got.set(u, hit);
        return hit === undefined;
      });
      const before = all();
      if (before !== undefined) return before;
      const others = [...this.reviewInflight.values()].filter((f) => f.tenantId === tenantId).map((f) => f.done);
      const failure = await this.reviewRound(supervisor, tenantId, scope, pending, deadline, got);
      const after = all();
      if (after !== undefined) return after;
      const left = deadline - this.now();
      const otherWork = failure === undefined || ((failure.reason === 'estimate' || failure.reason === 'share') && others.length > 0);
      if (round > 0 || !otherWork || left <= 0) throw failure ?? new ReviewFailed(left <= 0 ? 'deadline' : 'backend');
      await settledWithin(Promise.allSettled(others), left);
    }
  }

  /** One attempt: own units to the supervisor, units in flight elsewhere awaited (bounded by the deadline). */
  private async reviewRound(supervisor: NonNullable<ModelGatewayService['deps']['supervisor']>, tenantId: string, scope: string, pending: string[], deadline: number, got: Map<string, ReviewVerdict>): Promise<ReviewFailed | undefined> {
    const mine: string[] = [];
    const keys: string[] = [];
    const settle: ((v: ReviewVerdict | undefined) => void)[] = [];
    const waits: Promise<void>[] = [];
    // Keys first: nothing is registered unless every key could be computed (security review L2).
    const digests = pending.map((u) => `${scope}\n${this.reviewCache.key(u)}`);
    for (const [i, u] of pending.entries()) {
      const key = digests[i]!;
      const inflight = this.reviewInflight.get(key);
      if (inflight !== undefined) {
        waits.push(inflight.done.then((v) => void (v !== undefined && got.set(u, v))));
        continue;
      }
      const { promise: done, resolve } = Promise.withResolvers<ReviewVerdict | undefined>();
      this.reviewInflight.set(key, { tenantId, done });
      mine.push(u);
      keys.push(key);
      settle.push(resolve);
    }
    let failure: ReviewFailed | undefined;
    if (mine.length > 0) {
      try {
        const verdicts = await supervisor.review(tenantId, mine, deadline);
        if (verdicts.length !== mine.length) throw new ReviewFailed('malformed');
        verdicts.forEach((v, i) => {
          const r = { injection: v.injection, identifiers: v.identifiers };
          if (v.cacheable) this.reviewCache.set(scope, mine[i]!, r);
          got.set(mine[i]!, r);
          // Security review M1: a verdict from a batch with an injection flag holds for this request only (M4), so
          // waiters get none and review the unit themselves in their retry.
          if (v.cacheable) settle[i]!(r);
        });
      } catch (error) {
        if (!(error instanceof ReviewFailed)) throw error;
        failure = error;
      } finally {
        // Waiters of a failed (or thrown) review get no verdict; resolving twice is a no-op.
        for (const s of settle) s(undefined);
        for (const k of keys) this.reviewInflight.delete(k);
      }
    }
    await settledWithin(Promise.all(waits), Math.max(0, deadline - this.now()));
    return failure;
  }

  /**
   * Egress routes (spec 013 AC4, spec 022 AC4 / AC8): non-text content → rules (cached, worker above 64 Ki) → supervisor
   * review of the uncached units → handle aliases with the outbound re-check → `egress.allowed`. Every refusal is audited
   * first; an audit failure, and any other exception (cache, units, aliases, stack overflow), refuses (fail closed).
   */
  async checkEgress(auth: GatewayAuth, route: ResolvedRoute, body: unknown): Promise<EgressDecision> {
    const media = mediaParts(body);
    // Spec 052: images only reach a backend the deployment declares as accepting them (e.g. never a text-only local default
    // a request was rerouted to). On egress routes the audited refusal below comes first.
    const imageInput = this.deps.backends.get(route.backend)?.imageInput === true;
    if (!route.egress) {
      if (media.images.length > 0 && !imageInput) throw imagesUnsupported();
      // Spec 052: in-domain images are always allowed; shared instances' image requests are audited (count and sizes only).
      if (media.images.length > 0 && auth.instanceClass !== 'personal' && auth.instanceClass !== 'authoring') await this.auditImages(auth, route, media);
      return { forward: body, aliases: new Map() };
    }
    const base = { instanceId: auth.instanceId, model: route.model, backend: route.backend, ...(media.images.length > 0 ? { images: imageSummary(media) } : {}) };
    const deny = async (rules: EgressHit[], code: string, message: string, review?: ReviewCounts) => {
      await this.deps.audit.record({ type: 'egress.denied', tenantId: auth.tenantId, actor: 'system', target: auth.instanceId, after: { ...base, rules, ...(review ? { review } : {}) } });
      this.log({ level: 'warn', event: 'egress.denied', tenantId: auth.tenantId, instanceId: auth.instanceId, model: route.model, rules: rules.map((h) => h.rule) });
      return new GatewayError(403, code, message, rules.map((h) => h.rule));
    };
    try {
      const t0 = this.now();
      // Content the rules cannot read (audio, files, remote URLs; images unless the deployment allows them, spec 052) never
      // leaves (security review M1).
      const unscannable = media.other + (this.deps.egressImages === true ? 0 : media.images.length);
      if (unscannable > 0) throw await deny([{ rule: 'non-text-content', count: unscannable }], 'egress_denied', '请求包含不能检查的内容（图片等），已拒绝出域');
      if (media.images.length > 0 && !imageInput) throw imagesUnsupported();
      // Spec 052: rules, review units and aliases see the request without its images; the images go back unchanged.
      const textual = withoutImages(body);
      const findings = await this.ruleScan(auth, textual.body);
      const ruleMs = this.now() - t0;
      if (findings.length > 0) throw await deny(findings, 'egress_denied', identifierRefusalMessage(findings.map((h) => h.rule)));

      // Supervisor review of what neither the provider produced nor the cache knows.
      const t1 = this.now();
      const { units, providerOrigin } = this.egressUnits(auth, route, textual.body);
      const scope = scopeKey({ tenantId: auth.tenantId, instanceId: auth.instanceId });
      const review: ReviewCounts = { units: units.length, cached: 0, providerOrigin, flagged: 0, version: SUPERVISOR_PROMPT_VERSION, ...(this.deps.supervisorInfo === undefined ? {} : { supervisor: this.deps.supervisorInfo }) };
      const todo: string[] = [];
      let flagged = false;
      for (const u of units) {
        const hit = this.reviewCache.get(scope, u);
        if (hit === undefined) todo.push(u);
        else {
          review.cached++;
          if (hit.identifiers) {
            flagged = true;
            review.flagged++;
          }
        }
      }
      if (!flagged && todo.length > 0) {
        let verdicts: ReviewVerdict[];
        try {
          verdicts = await this.reviewUncached(auth.tenantId, scope, todo, t1 + (this.deps.egressDeadlineMs ?? 5000));
        } catch (error) {
          if (!(error instanceof ReviewFailed)) throw error;
          throw await deny([{ rule: 'review-failed', count: 1 }], 'egress_review_failed', '出域复核失败，已拒绝', review);
        }
        for (const v of verdicts) if (v.identifiers) review.flagged++;
      }
      const reviewMs = this.now() - t1;
      if (review.flagged > 0) throw await deny([{ rule: 'supervisor-identifier', count: review.flagged }], 'egress_denied', identifierRefusalMessage(['supervisor-identifier']), review);

      // Handle aliases and the outbound re-check (R19 (b)).
      let rewritten: ReturnType<EgressAliases['rewrite']>;
      try {
        rewritten = this.aliases.rewrite(auth.tenantId, auth.instanceId, textual.body);
      } catch (error) {
        if (!(error instanceof AliasCheckFailed)) throw error;
        throw await deny([{ rule: 'alias-check', count: 1 }], 'egress_check_failed', '出域检查失败，已拒绝', review);
      }
      const t2 = this.now();
      await this.deps.audit.record({ type: 'egress.allowed', tenantId: auth.tenantId, actor: 'system', target: auth.instanceId, after: { ...base, review } });
      this.deps.onTiming?.({ ruleMs, reviewMs, auditMs: this.now() - t2, units: review.units, cached: review.cached, providerOrigin });
      return { forward: textual.restore(rewritten.body), aliases: rewritten.map, findings };
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      this.log({ level: 'alert', event: 'egress.check-failed', tenantId: auth.tenantId, instanceId: auth.instanceId, error: error instanceof Error ? error.name : 'unknown' });
      throw new GatewayError(403, 'egress_check_failed', '出域检查失败，已拒绝');
    }
  }

  /** Spec 052: an in-domain image request of a shared instance — count and decoded sizes, never content (failure refuses). */
  private async auditImages(auth: GatewayAuth, route: ResolvedRoute, media: MediaParts): Promise<void> {
    try {
      await this.deps.audit.record({ type: 'model.images', tenantId: auth.tenantId, actor: 'system', target: auth.instanceId, after: { instanceId: auth.instanceId, model: route.model, backend: route.backend, route: 'domain', images: imageSummary(media) } });
    } catch {
      this.log({ level: 'alert', event: 'model.images-audit-failed', tenantId: auth.tenantId, instanceId: auth.instanceId });
      throw new GatewayError(503, 'audit_unavailable', '审计暂不可用，已拒绝');
    }
  }

  /**
   * Spec 022 AC5 (security review H1 / M5 / N2): after an egress route completed successfully, the assistant message it
   * returned (aliases restored) is recorded as this backend's own output for this instance. Domain routes never record.
   */
  recordProviderOrigin(auth: GatewayAuth, route: ResolvedRoute, message: { content?: unknown; tool_calls?: unknown }): void {
    if (!route.egress) return;
    try {
      const f = originForm(message);
      if (f === undefined) return;
      this.originCache.set(scopeKey({ tenantId: auth.tenantId, instanceId: auth.instanceId, backend: route.backend }), f.form, { args: f.rawArgs.map((a) => this.originCache.key(a)) });
    } catch {
      // Not recording only means the next request reviews these units again.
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
