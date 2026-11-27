// Spec 054: model discovery and connection tests for the server's "设置 › 模型" (`POST /internal/providers`). The gateway is
// the only service on the egress network, so the server asks it; the URL and key always come from the tenant's own rows
// (RLS) and OpenBao path — the server cannot name an address. Tenant providers are treated as egress: https outside
// compose-dev, public addresses only (pinned per connection), no redirects. The provider's response body is never
// returned or logged; the key travels only in the request headers.
import type { IncomingMessage } from 'node:http';
import { ModelKeySource, isMemberBackend, isMemberKeyRef, isProviderBackend, memberKeyRef, providerKeyRef, providerUrlProblem, type ModelRoute, type ProviderProbeResult } from '@guling/core';
import { backendRequest, InDomainAddressError, readBody, type BackendRequest } from './backend-address.ts';
import { providerNetwork, type Backends } from './http.ts';

const TIMEOUT_MS = 15_000;
const MODELS_LIMIT = 1024 * 1024;
const MODEL_ID = /^[^\s\p{Cc}]{1,128}$/u;
/** The fixed test request: no tenant data, one output token. */
const PING = { messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false };

export interface ProbeDeps {
  routes: {
    get(tenantId: string, name: string): Promise<ModelRoute | undefined>;
    provider(tenantId: string, id: string): Promise<{ url: string; kind: string; keyVersion: number } | undefined>;
    /** 2026-11-27: a member's own provider with its owner. */
    memberProvider(tenantId: string, id: string): Promise<{ memberId: string; url: string; kind: string; keyVersion: number } | undefined>;
  };
  keys?: ModelKeySource;
  platformKeys: ReadonlyMap<string, string>;
  /** Deployment backends: where (url, pinning, CA) and what (egress, auth). */
  backends: Backends;
  meta: ReadonlyMap<string, { egress: boolean; auth?: string }>;
  egressEnabled: boolean;
  dev: boolean;
  request?: (url: string, o: BackendRequest) => Promise<IncomingMessage>;
  log: (e: Record<string, unknown>) => void;
  now?: () => number;
}

const statusCode = (status: number) => (status === 401 || status === 403 ? 'auth-failed' : status === 404 ? 'not-found' : status === 429 ? 'rate-limited' : `http-${status}`);

const headers = (kind: string, key: string | undefined) => ({
  'content-type': 'application/json',
  ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
  // Anthropic's /v1/models takes x-api-key (its OpenAI-compatible chat endpoint takes the bearer).
  ...(kind === 'anthropic' && key !== undefined ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : {}),
});

/** How tenant and member providers are reached (public addresses only unless the dev switch; read per call). */
const providerNet = (): Pick<BackendRequest, 'inDomain' | 'ca' | 'provider'> => ({ provider: { allowPrivate: providerNetwork.allowPrivate, ...(providerNetwork.resolve === undefined ? {} : { resolve: providerNetwork.resolve }) }, ...(providerNetwork.ca === undefined ? {} : { ca: providerNetwork.ca }) });

export function providerProbe(d: ProbeDeps) {
  const request = d.request ?? backendRequest;
  const now = d.now ?? Date.now;
  const call = async (url: string, o: Omit<BackendRequest, 'signal'>): Promise<{ status: number; body?: Buffer } | { error: string }> => {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let res: IncomingMessage;
    try {
      res = await request(url, { ...o, signal });
    } catch (error) {
      return { error: error instanceof InDomainAddressError ? 'address-refused' : signal.aborted ? 'timeout' : 'unreachable' };
    }
    const status = res.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      res.destroy();
      return { status };
    }
    try {
      return { status, body: await readBody(res, MODELS_LIMIT) };
    } catch {
      return { error: 'bad-response' };
    }
  };
  const tenantKey = async (tenantId: string, keyRef: string | null, version?: number): Promise<string | undefined> => {
    if (keyRef === null || d.keys === undefined || ModelKeySource.pathFor(tenantId, keyRef) === undefined) return undefined;
    return d.keys.get(tenantId, keyRef, version).catch(() => undefined);
  };

  type Target = { url: string; kind: string; key: string | undefined; net: Pick<BackendRequest, 'inDomain' | 'ca' | 'provider'>; backend: string; backendModel: string };

  /**
   * Where a catalogue (or member) model goes and with which key — the same decisions as a session request. `memberId`
   * (2026-11-27): a member's own model only for that member (the server names the caller; another member: not-found).
   */
  const resolve = async (tenantId: string, model: string, memberId?: string): Promise<Target | { code: string }> => {
    const r = await d.routes.get(tenantId, model);
    if (r === undefined) return { code: 'not-found' };
    if (isMemberBackend(r.backend) && (memberId === undefined || r.owner !== memberId)) return { code: 'not-found' };
    if (isProviderBackend(r.backend) || isMemberBackend(r.backend)) {
      // Always egress (spec 054).
      if (!d.egressEnabled) return { code: 'egress-off' };
      if (r.provider === undefined) return { code: 'backend-unavailable' };
      if (providerUrlProblem(r.provider.url, d.dev) !== undefined) return { code: 'bad-url' };
      const key = await tenantKey(tenantId, r.keyRef, r.provider.keyVersion);
      if (key === undefined) return { code: 'key-unavailable' };
      return { url: r.provider.url, kind: r.provider.kind, key, net: providerNet(), backend: r.backend, backendModel: r.backendModel };
    }
    const meta = d.meta.get(r.backend);
    const b = d.backends[r.backend];
    if (meta === undefined || b === undefined) return { code: 'backend-unavailable' };
    if ((meta.egress !== false || r.egress) && !d.egressEnabled) return { code: 'egress-off' };
    // A member's own key never serves a catalogue row.
    if (isMemberKeyRef(r.keyRef)) return { code: 'key-unavailable' };
    let key: string | undefined;
    if (meta.auth === 'platform') key = d.platformKeys.get(r.backend);
    else if (meta.auth === 'tenant' || (meta.auth === undefined && r.keyRef !== null)) key = await tenantKey(tenantId, r.keyRef, r.keyVersion);
    if ((meta.auth === 'platform' || meta.auth === 'tenant') && key === undefined) return { code: 'key-unavailable' };
    return { url: b.url, kind: 'openai-compatible', key, net: { ...(b.inDomain === undefined ? {} : { inDomain: b.inDomain }), ...(b.ca === undefined ? {} : { ca: b.ca }) }, backend: r.backend, backendModel: r.backendModel };
  };

  /** GET {base}/models: model ids only (≤ 500), never the body. */
  const listModels = async (url: string, kind: string, key: string | undefined, net: Pick<BackendRequest, 'inDomain' | 'ca' | 'provider'>, logged: Record<string, unknown>): Promise<ProviderProbeResult> => {
    const t0 = now();
    const r = await call(`${url.replace(/\/+$/, '')}/models`, { method: 'GET', headers: headers(kind, key), ...net });
    const ms = Math.max(0, Math.round(now() - t0));
    d.log({ event: 'provider.models', ...logged, result: 'error' in r ? r.error : r.status, ms });
    if ('error' in r) return { ok: false, code: r.error, ms };
    if (r.body === undefined) return { ok: false, code: statusCode(r.status), ms };
    let ids: string[];
    try {
      const j = JSON.parse(r.body.toString('utf8')) as { data?: unknown; models?: unknown };
      const list = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
      ids = list.map((m) => (typeof m === 'string' ? m : (m as { id?: unknown; name?: unknown } | null)?.id ?? (m as { name?: unknown } | null)?.name)).filter((x): x is string => typeof x === 'string' && MODEL_ID.test(x));
    } catch {
      return { ok: false, code: 'bad-response', ms };
    }
    return { ok: true, code: 'ok', models: [...new Set(ids)].toSorted().slice(0, 500), ms };
  };

  return {
    async models(tenantId: string, providerId: string): Promise<ProviderProbeResult> {
      if (!d.egressEnabled) return { ok: false, code: 'egress-off' };
      const p = await d.routes.provider(tenantId, providerId);
      if (p === undefined) return { ok: false, code: 'not-found' };
      if (providerUrlProblem(p.url, d.dev) !== undefined) return { ok: false, code: 'bad-url' };
      const key = await tenantKey(tenantId, providerKeyRef(tenantId, providerId), p.keyVersion);
      if (key === undefined) return { ok: false, code: 'key-unavailable' };
      return listModels(p.url, p.kind, key, providerNet(), { tenantId, provider: providerId });
    },

    /** 2026-11-27: a member's own provider — only when `memberId` (named by the server) owns it. */
    async memberModels(tenantId: string, providerId: string, memberId: string): Promise<ProviderProbeResult> {
      if (!d.egressEnabled) return { ok: false, code: 'egress-off' };
      const p = await d.routes.memberProvider(tenantId, providerId);
      if (p === undefined || p.memberId !== memberId) return { ok: false, code: 'not-found' };
      if (providerUrlProblem(p.url, d.dev) !== undefined) return { ok: false, code: 'bad-url' };
      const key = await tenantKey(tenantId, memberKeyRef(tenantId, providerId), p.keyVersion);
      if (key === undefined) return { ok: false, code: 'key-unavailable' };
      return listModels(p.url, p.kind, key, providerNet(), { tenantId, provider: `mp-${providerId}` });
    },

    /** 2026-11-27: a platform row's models through one of its catalogue models (deployment URL, the row's key). */
    async backendModels(tenantId: string, model: string): Promise<ProviderProbeResult> {
      const t = await resolve(tenantId, model);
      if ('code' in t) return { ok: false, code: t.code };
      return listModels(t.url, t.kind, t.key, t.net, { tenantId, backend: t.backend });
    },

    async test(tenantId: string, model: string, memberId?: string): Promise<ProviderProbeResult> {
      const t = await resolve(tenantId, model, memberId);
      if ('code' in t) return { ok: false, code: t.code };
      const t0 = now();
      const res = await call(`${t.url.replace(/\/+$/, '')}/chat/completions`, { method: 'POST', headers: headers(t.kind, t.key), body: JSON.stringify({ model: t.backendModel, ...PING }), ...t.net });
      const ms = Math.max(0, Math.round(now() - t0));
      d.log({ event: 'provider.tested', tenantId, backend: t.backend, model, result: 'error' in res ? res.error : res.status, ms });
      if ('error' in res) return { ok: false, code: res.error, ms };
      if (res.body === undefined) return { ok: false, code: statusCode(res.status), ms };
      try {
        const j = JSON.parse(res.body.toString('utf8')) as { choices?: unknown };
        if (!Array.isArray(j.choices)) return { ok: false, code: 'bad-response', ms };
      } catch {
        return { ok: false, code: 'bad-response', ms };
      }
      return { ok: true, code: 'ok', ms };
    },
  };
}
export type ProviderProbeHandler = ReturnType<typeof providerProbe>;
