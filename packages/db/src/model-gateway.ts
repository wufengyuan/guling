// Model gateway stores (spec 013, migration 0012).
import type { InstanceFacts, ModelInstanceAuth, ModelRoute, ModelRouteSource, UsageRow, UsageSink } from '@guling/core';
import type { Database } from './pool.ts';

export class PgModelInstanceAuth implements ModelInstanceAuth {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async lookup(instanceId: string): Promise<InstanceFacts | undefined> {
    const { rows } = await this.db.platformQuery<{ tenant_id: string; egress_allowed: boolean; instance_class: string; domain_only: boolean; host_id: string | null }>(
      'select tenant_id, egress_allowed, instance_class, domain_only, host_id from auth_model_instance($1)',
      [instanceId],
    );
    const r = rows[0];
    return r && { tenantId: r.tenant_id, egressAllowed: r.egress_allowed, instanceClass: r.instance_class, domainOnly: r.domain_only, hostId: r.host_id };
  }
}

export class PgModelRouteSource implements ModelRouteSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async get(tenantId: string, name: string): Promise<ModelRoute | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ backend: string; backend_model: string; egress: boolean; key_ref: string | null }>('select backend, backend_model, egress, key_ref from model_catalog where tenant_id = $1 and name = $2', [tenantId, name]),
    );
    const r = rows[0];
    return r && { backend: r.backend, backendModel: r.backend_model, egress: r.egress, keyRef: r.key_ref };
  }
  async list(tenantId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ name: string }>('select name from model_catalog where tenant_id = $1 order by name', [tenantId]));
    return rows.map((r) => r.name);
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
