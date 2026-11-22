// Spec 024 AC6 (ADR-0029): whether a model is in the domain. Shared by the server (executor status, routing) and the
// data plane (executor PEP); anything missing or doubtful counts as "maybe egress" (constitution 4).

export type ModelDomain = 'in-domain' | 'maybe-egress';

/** The catalog columns the judgement uses (`model_catalog.egress`, `model_catalog.backend`). */
export interface CatalogDomainRow {
  egress: boolean;
  backend: string;
}

/** The deployment's backends by name (MODEL_BACKENDS_FILE): only `egress === false` is in the domain. */
export type BackendDomains = ReadonlyMap<string, { egress: boolean }>;

/** `guling-default` is in the domain by the gateway's guarantee (ADR-0027); a catalog model only when both layers say so. */
export function classifyModelDomain(model: string, row: CatalogDomainRow | undefined, backends: BackendDomains): ModelDomain {
  if (model === 'guling-default') return 'in-domain';
  if (row === undefined || row.egress !== false || typeof row.backend !== 'string') return 'maybe-egress';
  return backends.get(row.backend)?.egress === false ? 'in-domain' : 'maybe-egress';
}

/** "父会话路由全部在域内": `[orchestrator ?? 'guling-default', executor]` are all in the domain (an absent executor is not). */
export function routeInDomain(route: { orchestrator?: string | undefined; executor?: string | undefined }, rows: ReadonlyMap<string, CatalogDomainRow>, backends: BackendDomains): boolean {
  if (route.executor === undefined) return false;
  return [route.orchestrator ?? 'guling-default', route.executor].every((m) => classifyModelDomain(m, rows.get(m), backends) === 'in-domain');
}
