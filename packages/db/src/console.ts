// Spec 007 repositories: space configuration (versioned), model catalogue, audit query. Parameterised SQL only.
import type { AuditEntryDto, AuditFilter, AuditQueryStore, AuditRow, ModelCatalogStore, ModelEntry, SpaceConfig, SpaceConfigStore } from '@guling/core';
import { PgAuditReader } from './audit.ts';
import type { Database } from './pool.ts';

export class PgSpaceConfigStore implements SpaceConfigStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  private async select(tenantId: string, spaceId: string, lock: boolean) {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ config: Record<string, unknown>; config_revision: number; kind: string }>(`select config, config_revision, kind from spaces where id = $1${lock ? ' for update' : ''}`, [spaceId]),
    );
    return rows[0] && { raw: rows[0].config, revision: rows[0].config_revision, kind: rows[0].kind };
  }
  lockForUpdate(tenantId: string, spaceId: string) {
    return this.select(tenantId, spaceId, true);
  }
  read(tenantId: string, spaceId: string) {
    return this.select(tenantId, spaceId, false);
  }
  async write(tenantId: string, spaceId: string, config: SpaceConfig, newRevision: number): Promise<void> {
    // The reserved kernelVersion key survives every save (only setSpaceKernel writes it).
    await this.db.withTenant(tenantId, (tx) =>
      tx.query("update spaces set config = ($2::jsonb - 'kernelVersion') || jsonb_strip_nulls(jsonb_build_object('kernelVersion', config->'kernelVersion')), config_revision = $3 where id = $1", [
        spaceId,
        JSON.stringify(config),
        newRevision,
      ]),
    );
  }
}

interface ModelRow {
  name: string;
  backend: ModelEntry['backend'];
  backend_model: string;
  egress: boolean;
  key_ref: string | null;
  max_output_tokens: number | null;
  updated_at: Date;
}
const toModel = (r: ModelRow): ModelEntry => ({ name: r.name, backend: r.backend, backendModel: r.backend_model, egress: r.egress, keyRef: r.key_ref, maxOutputTokens: r.max_output_tokens, updatedAt: r.updated_at });
const MODEL_COLS = 'name, backend, backend_model, egress, key_ref, max_output_tokens, updated_at';

export class PgModelCatalogStore implements ModelCatalogStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async list(tenantId: string): Promise<ModelEntry[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<ModelRow>(`select ${MODEL_COLS} from model_catalog order by name`));
    return rows.map(toModel);
  }
  async upsert(tenantId: string, e: Omit<ModelEntry, 'updatedAt'>, by: string): Promise<ModelEntry> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<ModelRow>(
        // 2026-11-29: an absent reply cap ($9 false) keeps the stored one (the console form does not carry it).
        `insert into model_catalog (tenant_id, name, backend, backend_model, egress, key_ref, updated_by, max_output_tokens) values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (tenant_id, name) do update set backend = excluded.backend, backend_model = excluded.backend_model, egress = excluded.egress, key_ref = excluded.key_ref, updated_by = excluded.updated_by, updated_at = now(),
           max_output_tokens = case when $9 then excluded.max_output_tokens else model_catalog.max_output_tokens end
         returning ${MODEL_COLS}`,
        [tenantId, e.name, e.backend, e.backendModel, e.egress, e.keyRef, by, e.maxOutputTokens ?? null, e.maxOutputTokens !== undefined],
      ),
    );
    return toModel(rows[0]!);
  }
  async lockShared(tenantId: string, names: string[]): Promise<{ name: string; egress: boolean; backend: ModelEntry['backend'] }[]> {
    if (names.length === 0) return [];
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ name: string; egress: boolean; backend: ModelEntry['backend'] }>('select name, egress, backend from model_catalog where name = any($1::text[]) for share', [names]),
    );
    return rows;
  }
  async lockForDelete(tenantId: string, name: string): Promise<ModelEntry | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<ModelRow>(`select ${MODEL_COLS} from model_catalog where name = $1 for update`, [name]));
    return rows[0] && toModel(rows[0]);
  }
  async referencedBy(tenantId: string, name: string): Promise<{ id: string; name: string }[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ id: string; name: string }>("select id, name from spaces where config->'modelRoute'->>'orchestrator' = $1 or config->'modelRoute'->>'executor' = $1 order by name", [name]),
    );
    return rows;
  }
  async remove(tenantId: string, name: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('delete from model_catalog where name = $1', [name]));
  }
  async getEgress(tenantId: string): Promise<boolean> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ egress_allowed: boolean }>('select egress_allowed from tenants where id = $1', [tenantId]));
    return rows[0]?.egress_allowed === true;
  }
  async setEgress(tenantId: string, allowed: boolean): Promise<boolean> {
    // Only through the function: it changes the tenant of the current context (no column grant on tenants).
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ before: boolean }>('select set_tenant_egress($1) as before', [allowed]));
    return rows[0]!.before;
  }
}

export class PgAuditQueryStore implements AuditQueryStore {
  private readonly db: Database;
  private readonly reader: PgAuditReader;
  constructor(db: Database) {
    this.db = db;
    this.reader = new PgAuditReader(db);
  }
  async search(tenantId: string, f: AuditFilter & { limit: number }): Promise<AuditEntryDto[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (template: (n: string) => string, value: unknown) => {
      params.push(value);
      where.push(template(`$${params.length}`));
    };
    // starts_with, not LIKE: type names contain '_' which LIKE treats as a wildcard.
    if (f.type !== undefined) add((n) => `starts_with(type, ${n})`, f.type);
    // Spec 045 design 2.6: (any prefix or an exact type) and no excluded prefix; all parameters, never LIKE.
    if (f.category !== undefined) {
      params.push(f.category.prefixes, f.category.exact);
      where.push(`(exists (select 1 from unnest($${params.length - 1}::text[]) p where starts_with(type, p)) or type = any($${params.length}::text[]))`);
      add((n) => `not exists (select 1 from unnest(${n}::text[]) x where starts_with(type, x))`, f.category.exclude);
    }
    if (f.actor !== undefined) add((n) => `actor = ${n}`, f.actor);
    // Spec 018 (2.10 deferral): both arms match an index (audit_events_target / audit_events_session) → BitmapOr.
    if (f.sessionId !== undefined) add((n) => `(target = ${n} or audit_payload_session(payload) = ${n})`, f.sessionId);
    if (f.from !== undefined) add((n) => `created_at >= ${n}`, f.from);
    if (f.to !== undefined) add((n) => `created_at < ${n}`, f.to);
    if (f.before !== undefined) add((n) => `seq < ${n}`, f.before);
    params.push(f.limit);
    const filter = where.length > 0 ? `where ${where.join(' and ')}` : '';
    const sql = `select seq::text, created_at, type, actor, target, payload from audit_events ${filter} order by audit_events.seq desc limit $${params.length}`;
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ seq: string; created_at: Date; type: string; actor: string; target: string; payload: string }>(sql, params));
    return rows.map((r) => ({ seq: Number(r.seq), at: r.created_at.toISOString(), type: r.type, actor: r.actor, target: r.target, payload: r.payload }));
  }
  rows(tenantId: string): Promise<AuditRow[]> {
    return this.reader.rows(tenantId);
  }
}
