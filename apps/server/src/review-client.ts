// Server-side client of the model gateway's review endpoint (spec 022 AC13): observed data plugin tool metadata goes to
// POST /internal/review (`purpose: metadata`) with a short-lived server token (`typ: doc-review`, `aud: model-gateway`).
// Any non-200 or malformed answer rejects (the caller keeps the previous observation). No text is logged.
import type { ProviderProbe, ProviderProbeResult } from '@guling/core';
import type { ServiceTokenSigner } from '@guling/crypto';

export function metadataReviewer(o: { url: string; signer: ServiceTokenSigner; deadlineMs?: number }): (units: string[]) => Promise<boolean[]> {
  const target = new URL('/internal/review', o.url);
  return async (units) => {
    const res = await fetch(target, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${o.signer.sign({ sub: 'server', aud: 'model-gateway', typ: 'doc-review' }, 60)}` },
      body: JSON.stringify({ purpose: 'metadata', units }),
      signal: AbortSignal.timeout((o.deadlineMs ?? 15_000) + 1000),
    });
    if (res.status !== 200) throw new Error(`review status ${res.status}`);
    const j = (await res.json()) as { results?: { injection?: unknown }[] };
    if (!Array.isArray(j.results) || j.results.length !== units.length || !j.results.every((r) => typeof r?.injection === 'boolean')) throw new Error('malformed review answer');
    return j.results.map((r) => r.injection as boolean);
  };
}

/** Spec 022 AC14: the `pr1` preset review (`purpose: preset`); 30-second deadline on the gateway side. */
export function presetReviewer(o: { url: string; signer: ServiceTokenSigner }): (tenantId: string, text: string) => Promise<{ verdict: 'ok' | 'flagged'; categories: string[] }> {
  const target = new URL('/internal/review', o.url);
  return async (tenantId, text) => {
    const res = await fetch(target, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${o.signer.sign({ sub: 'server', aud: 'model-gateway', typ: 'doc-review' }, 60)}` },
      body: JSON.stringify({ tenantId, purpose: 'preset', text }),
      signal: AbortSignal.timeout(32_000),
    });
    if (res.status !== 200) throw new Error(`review status ${res.status}`);
    const j = (await res.json()) as { verdict?: unknown; categories?: unknown };
    if ((j.verdict !== 'ok' && j.verdict !== 'flagged') || !Array.isArray(j.categories) || !j.categories.every((c) => typeof c === 'string')) throw new Error('malformed review answer');
    return { verdict: j.verdict, categories: j.categories as string[] };
  };
}

/**
 * Spec 054: model discovery and connection tests through the gateway's internal listener (`POST /internal/providers`,
 * `typ: model-provider`). Only result codes and model ids come back (never a provider's body or the key).
 */
export function providerProbeClient(o: { url: string; signer: ServiceTokenSigner }): ProviderProbe {
  const target = new URL('/internal/providers', o.url);
  const post = async (body: Record<string, unknown>): Promise<ProviderProbeResult> => {
    const res = await fetch(target, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${o.signer.sign({ sub: 'server', aud: 'model-gateway', typ: 'model-provider' }, 60)}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status !== 200) throw new Error(`provider probe status ${res.status}`);
    const j = (await res.json()) as { ok?: unknown; code?: unknown; models?: unknown; ms?: unknown };
    if (typeof j.ok !== 'boolean' || typeof j.code !== 'string') throw new Error('malformed provider probe answer');
    return { ok: j.ok, code: j.code, ...(Array.isArray(j.models) ? { models: j.models.filter((m): m is string => typeof m === 'string') } : {}), ...(typeof j.ms === 'number' ? { ms: j.ms } : {}) };
  };
  return {
    models: (tenantId, providerId) => post({ tenantId, op: 'models', providerId }),
    test: (tenantId, model, memberId) => post({ tenantId, op: 'test', model, ...(memberId === undefined ? {} : { memberId }) }),
    backendModels: (tenantId, model) => post({ tenantId, op: 'backend-models', model }),
    memberModels: (tenantId, providerId, memberId) => post({ tenantId, op: 'member-models', providerId, memberId }),
  };
}

/**
 * MODEL_GATEWAY_REVIEW_URL (spec 022 security review M2): required under NODE_ENV=production unless
 * GULING_DEPLOYMENT=compose-dev — without it preset submissions and data-plugin metadata would skip the supervisor.
 */
export function reviewUrlOf(env: Record<string, string | undefined>): string | undefined {
  const url = env.MODEL_GATEWAY_REVIEW_URL;
  if (url === undefined || url === '') {
    if (env.NODE_ENV === 'production' && env.GULING_DEPLOYMENT !== 'compose-dev') throw new Error('MODEL_GATEWAY_REVIEW_URL is required (spec 022: the local supervisor reviews presets and data tool metadata)');
    return undefined;
  }
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('MODEL_GATEWAY_REVIEW_URL must be http(s)');
  return url;
}
