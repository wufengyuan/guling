// Model gateway stores (spec 013, migration 0012).
import { memberBackend, memberKeyRef, memberModelName, memberProviderIdOf, type InstanceFacts, type ModelInstanceAuth, type ModelRoute, type ModelRouteSource, type UsageRow, type UsageSink } from '@guling/core';
import type { Database } from './pool.ts';

export class PgModelInstanceAuth implements ModelInstanceAuth {
  private readonly db: Database;
  private readonly graceSeconds: number;
  constructor(db: Database, graceSeconds = 30) {
    this.db = db;
    this.graceSeconds = graceSeconds;
  }
  /** Spec 021: also the instance's credential algorithm and the database's glm3_ transition verdict (legacy_ok). */
  async lookup(instanceId: string): Promise<InstanceFacts | undefined> {
    const { rows } = await this.db.platformQuery<{ tenant_id: string; egress_allowed: boolean; instance_class: string; domain_only: boolean; host_id: string | null; kernel_version: string; composition_hash: Buffer | null; member_id: string | null; space_id: string | null; model_key_alg: 'ed25519' | 'sm2' | null; legacy_ok: boolean | null; l3_wrapped: boolean | null; executor_l3_served: boolean | null }>(
      'select tenant_id, egress_allowed, instance_class, domain_only, host_id, kernel_version, composition_hash, member_id, space_id, model_key_alg, legacy_ok, l3_wrapped, executor_l3_served from auth_model_instance($1, $2)',
      [instanceId, this.graceSeconds],
    );
    const r = rows[0];
    return r && { tenantId: r.tenant_id, egressAllowed: r.egress_allowed, instanceClass: r.instance_class, domainOnly: r.domain_only, hostId: r.host_id, kernelVersion: r.kernel_version, compositionHash: r.composition_hash?.toString('hex') ?? null, memberId: r.member_id, spaceId: r.space_id, modelKeyAlg: r.model_key_alg, legacyOk: r.legacy_ok === true, ...(r.l3_wrapped === false ? {} : { l3Wrapped: true }), ...(r.executor_l3_served === false ? {} : { executorL3Served: true }) };
  }
}

export class PgModelRouteSource implements ModelRouteSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  /** Spec 054: a `tp-` backend's provider row comes with the catalog row (same query, same tenant, RLS) — never cached. */
  async get(tenantId: string, name: string): Promise<ModelRoute | undefined> {
    // Spec 054 (2026-11-27): `mp-<id>.<model>` is a member's own provider model — only its row, never a catalog row.
    if (name.startsWith('mp-')) {
      const id = memberProviderIdOf(name);
      const p = id === undefined ? undefined : await this.memberProvider(tenantId, id);
      const bm = p?.models.find((m) => memberModelName(id!, m) === name);
      if (p === undefined || bm === undefined) return undefined;
      const cap = Object.hasOwn(p.maxOutputTokens, bm) ? p.maxOutputTokens[bm] : undefined;
      return { backend: memberBackend(id!), backendModel: bm, egress: true, keyRef: memberKeyRef(tenantId, id!), provider: { url: p.url, kind: p.kind, keyVersion: p.keyVersion }, owner: p.memberId, maxOutputTokens: typeof cap === 'number' ? cap : null };
    }
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ backend: string; backend_model: string; egress: boolean; key_ref: string | null; max_output_tokens: number | null; p_url: string | null; p_kind: string | null; p_key_version: number | null; k_version: number | null }>(
        `select c.backend, c.backend_model, c.egress, c.key_ref, c.max_output_tokens, p.base_url as p_url, p.kind as p_kind, p.key_version as p_key_version, k.key_version as k_version
           from model_catalog c left join model_providers p on p.tenant_id = c.tenant_id and c.backend = 'tp-' || p.id
                left join model_backend_keys k on k.tenant_id = c.tenant_id and k.backend = c.backend
          where c.tenant_id = $1 and c.name = $2`,
        [tenantId, name],
      ),
    );
    const r = rows[0];
    if (r === undefined) return undefined;
    // Spec 054: the tenant's own key for a deployment backend replaces the row's key_ref (same tenant path, versioned).
    const keyRef = r.k_version === null ? r.key_ref : `openbao:kv/guling/${tenantId}/models/tp-o-${r.backend}`;
    return { backend: r.backend, backendModel: r.backend_model, egress: r.egress, keyRef, maxOutputTokens: r.max_output_tokens, ...(r.k_version === null ? {} : { keyVersion: r.k_version }), ...(r.p_url === null || r.p_kind === null || r.p_key_version === null ? {} : { provider: { url: r.p_url, kind: r.p_kind, keyVersion: r.p_key_version } }) };
  }

  /** Spec 054 (`/internal/providers` op `models`): one provider of the tenant (RLS), or undefined. */
  async provider(tenantId: string, id: string): Promise<{ url: string; kind: string; keyVersion: number } | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ base_url: string; kind: string; key_version: number }>('select base_url, kind, key_version from model_providers where tenant_id = $1 and id = $2', [tenantId, id]),
    );
    const r = rows[0];
    return r && { url: r.base_url, kind: r.kind, keyVersion: r.key_version };
  }
  async list(tenantId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ name: string }>('select name from model_catalog where tenant_id = $1 order by name', [tenantId]));
    return rows.map((r) => r.name);
  }

  /** Spec 054 (2026-11-27): one member provider of the tenant (RLS) with its owner, or undefined. */
  async memberProvider(tenantId: string, id: string): Promise<{ memberId: string; url: string; kind: string; keyVersion: number; models: string[]; maxOutputTokens: Record<string, unknown> } | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ member_id: string; base_url: string; kind: string; key_version: number; models: string[]; model_max_output_tokens: Record<string, unknown> | null }>('select member_id, base_url, kind, key_version, models, model_max_output_tokens from member_model_providers where tenant_id = $1 and id = $2', [tenantId, id]),
    );
    const r = rows[0];
    return r && { memberId: r.member_id, url: r.base_url, kind: r.kind, keyVersion: r.key_version, models: r.models, maxOutputTokens: r.model_max_output_tokens ?? {} };
  }

  async memberModels(tenantId: string, memberId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ id: string; models: string[] }>('select id, models from member_model_providers where tenant_id = $1 and member_id = $2', [tenantId, memberId]));
    return rows.flatMap((r) => r.models.map((m) => memberModelName(r.id, m)));
  }
}

export class PgUsageSink implements UsageSink {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async add(u: UsageRow): Promise<void> {
    await this.db.withTenant(u.tenantId, (tx) =>
      tx.query(
        `insert into model_usage (tenant_id, day, model, backend, egress, outcome, requests, prompt_tokens, completion_tokens)
         values ($1, (now() at time zone 'utc')::date, $2, $3, $4, $5, 1, $6, $7)
         on conflict (tenant_id, day, model, backend, egress, outcome) do update set
           requests = model_usage.requests + 1,
           prompt_tokens = model_usage.prompt_tokens + excluded.prompt_tokens,
           completion_tokens = model_usage.completion_tokens + excluded.completion_tokens,
           updated_at = now()`,
        [u.tenantId, u.model, u.backend, u.egress, u.outcome, u.promptTokens, u.completionTokens],
      ),
    );
  }
}

/**
 * Spec 040 AC14: the instance's model turn window (`auth_model_instance(…).turn_window_open`), cached ≤ 1 s. Throws when
 * the database is unavailable (the listener answers 503).
 */
export class PgTurnWindow {
  private readonly db: Database;
  private readonly graceSeconds: number;
  private readonly cache = new Map<string, { at: number; open: boolean }>();
  private readonly ttlMs: number;
  constructor(db: Database, graceSeconds: number, ttlMs = 1_000) {
    if (!Number.isInteger(graceSeconds) || graceSeconds < 0 || graceSeconds > 300) throw new Error('MODEL_TURN_GRACE_SECONDS must be 0–300');
    this.db = db;
    this.graceSeconds = graceSeconds;
    this.ttlMs = Math.min(ttlMs, 1_000);
  }
  async open(instanceId: string): Promise<boolean> {
    const hit = this.cache.get(instanceId);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.open;
    const { rows } = await this.db.platformQuery<{ turn_window_open: boolean }>('select turn_window_open from auth_model_instance($1, $2)', [instanceId, this.graceSeconds]);
    const open = rows[0]?.turn_window_open === true;
    this.cache.set(instanceId, { at: Date.now(), open });
    if (this.cache.size > 10_000) this.cache.clear();
    return open;
  }
}
