// Spec 054: model discovery and connection tests for the server's "设置 › 模型" (`POST /internal/providers`). The gateway is
// the only service on the egress network, so the server asks it; the URL and key always come from the tenant's own rows
// (RLS) and OpenBao path — the server cannot name an address. Tenant providers are treated as egress: https outside
// compose-dev, public addresses only (pinned per connection), no redirects. The provider's response body is never
// returned or logged; the key travels only in the request headers.
import type { IncomingMessage } from 'node:http';
import { ModelKeySource, isProviderBackend, providerKeyRef, providerUrlProblem, type ModelRoute, type ProviderProbeResult } from '@guling/core';
import { backendRequest, InDomainAddressError, readBody, type BackendRequest } from './backend-address.ts';
import { providerNetwork, type Backends } from './http.ts';

const TIMEOUT_MS = 15_000;
const MODELS_LIMIT = 1024 * 1024;
const MODEL_ID = /^[^\s\p{Cc}]{1,128}$/u;
/** The fixed test request: no tenant data, one output token. */
const PING = { messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false };

export interface ProbeDeps {
  routes: { get(tenantId: string, name: string): Promise<ModelRoute | undefined>; provider(tenantId: string, id: string): Promise<{ url: string; kind: string; keyVersion: number } | undefined> };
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

  return {
    async models(tenantId: string, providerId: string): Promise<ProviderProbeResult> {
      if (!d.egressEnabled) return { ok: false, code: 'egress-off' };
      const p = await d.routes.provider(tenantId, providerId);
      if (p === undefined) return { ok: false, code: 'not-found' };
      if (providerUrlProblem(p.url, d.dev) !== undefined) return { ok: false, code: 'bad-url' };
      const key = await tenantKey(tenantId, providerKeyRef(tenantId, providerId), p.keyVersion);
      if (key === undefined) return { ok: false, code: 'key-unavailable' };
      const t0 = now();
      const r = await call(`${p.url.replace(/\/+$/, '')}/models`, { method: 'GET', headers: headers(p.kind, key), provider: { allowPrivate: providerNetwork.allowPrivate, ...(providerNetwork.resolve === undefined ? {} : { resolve: providerNetwork.resolve }) }, ...(providerNetwork.ca === undefined ? {} : { ca: providerNetwork.ca }) });
      const ms = Math.max(0, Math.round(now() - t0));
      d.log({ event: 'provider.models', tenantId, provider: providerId, result: 'error' in r ? r.error : r.status, ms });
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
    },

    async test(tenantId: string, model: string): Promise<ProviderProbeResult> {
      const r = await d.routes.get(tenantId, model);
      if (r === undefined) return { ok: false, code: 'not-found' };
      let url: string;
      let key: string | undefined;
      let kind = 'openai-compatible';
      let net: Pick<BackendRequest, 'inDomain' | 'ca' | 'provider'>;
      if (isProviderBackend(r.backend)) {
        // Always egress (spec 054).
        if (!d.egressEnabled) return { ok: false, code: 'egress-off' };
        if (r.provider === undefined) return { ok: false, code: 'backend-unavailable' };
        if (providerUrlProblem(r.provider.url, d.dev) !== undefined) return { ok: false, code: 'bad-url' };
        key = await tenantKey(tenantId, r.keyRef, r.provider.keyVersion);
        if (key === undefined) return { ok: false, code: 'key-unavailable' };
        url = r.provider.url;
        kind = r.provider.kind;
        net = { provider: { allowPrivate: providerNetwork.allowPrivate, ...(providerNetwork.resolve === undefined ? {} : { resolve: providerNetwork.resolve }) }, ...(providerNetwork.ca === undefined ? {} : { ca: providerNetwork.ca }) };
      } else {
        const meta = d.meta.get(r.backend);
        const b = d.backends[r.backend];
        if (meta === undefined || b === undefined) return { ok: false, code: 'backend-unavailable' };
        if ((meta.egress !== false || r.egress) && !d.egressEnabled) return { ok: false, code: 'egress-off' };
        if (meta.auth === 'platform') key = d.platformKeys.get(r.backend);
        else if (meta.auth === 'tenant' || (meta.auth === undefined && r.keyRef !== null)) key = await tenantKey(tenantId, r.keyRef, r.keyVersion);
        if ((meta.auth === 'platform' || meta.auth === 'tenant') && key === undefined) return { ok: false, code: 'key-unavailable' };
        url = b.url;
        net = { ...(b.inDomain === undefined ? {} : { inDomain: b.inDomain }), ...(b.ca === undefined ? {} : { ca: b.ca }) };
      }
      const t0 = now();
      const res = await call(`${url.replace(/\/+$/, '')}/chat/completions`, { method: 'POST', headers: headers(kind, key), body: JSON.stringify({ model: r.backendModel, ...PING }), ...net });
      const ms = Math.max(0, Math.round(now() - t0));
      d.log({ event: 'provider.tested', tenantId, backend: r.backend, model, result: 'error' in res ? res.error : res.status, ms });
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
