// Spec 054 (migration 0051): tenant model providers, their last connection test and members' default models. Every
// query runs under the tenant's RLS context; the API key is never stored here (OpenBao only).
import type { MemberProviderRecord, MemberProviderStore, ModelProviderStore, ProviderKind, ProviderRecord, ProviderStatusRecord } from '@guling/core';
import type { Database } from './pool.ts';

type Row = { id: string; kind: ProviderKind; display_name: string; base_url: string; key_version: number; updated_at: Date };
const COLS = 'id, kind, display_name, base_url, key_version, updated_at';
const toRecord = (r: Row): ProviderRecord => ({ id: r.id, kind: r.kind, displayName: r.display_name, baseUrl: r.base_url, keyVersion: r.key_version, updatedAt: r.updated_at });
type StatusRow = { provider: string; ok: boolean; code: string; model: string; tested_at: Date };
const toStatus = (r: StatusRow): ProviderStatusRecord => ({ provider: r.provider, ok: r.ok, code: r.code, model: r.model, testedAt: r.tested_at });

export class PgModelProviderStore implements ModelProviderStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async list(tenantId: string): Promise<ProviderRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`select ${COLS} from model_providers where tenant_id = $1 order by created_at, id`, [tenantId]));
    return rows.map(toRecord);
  }
  async lock(tenantId: string, id: string): Promise<ProviderRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(`select ${COLS} from model_providers where tenant_id = $1 and id = $2 for update`, [tenantId, id]));
    return rows[0] && toRecord(rows[0]);
  }
  async insert(tenantId: string, r: { id: string; kind: ProviderKind; displayName: string; baseUrl: string }, by: string): Promise<ProviderRecord> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<Row>(`insert into model_providers (tenant_id, id, kind, display_name, base_url, updated_by) values ($1, $2, $3, $4, $5, $6) returning ${COLS}`, [tenantId, r.id, r.kind, r.displayName, r.baseUrl, by]),
    );
    return toRecord(rows[0]!);
  }
  async update(tenantId: string, id: string, patch: { displayName?: string; baseUrl?: string; bumpKey?: boolean }, by: string): Promise<ProviderRecord> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<Row>(
        `update model_providers set display_name = coalesce($3, display_name), base_url = coalesce($4, base_url),
                key_version = case when $5 then nextval('model_provider_key_version')::integer else key_version end, updated_by = $6, updated_at = now()
          where tenant_id = $1 and id = $2 returning ${COLS}`,
        [tenantId, id, patch.displayName ?? null, patch.baseUrl ?? null, patch.bumpKey === true, by],
      ),
    );
    return toRecord(rows[0]!);
  }
  async remove(tenantId: string, id: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('delete from model_providers where tenant_id = $1 and id = $2', [tenantId, id]));
  }
  async statuses(tenantId: string): Promise<ProviderStatusRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<StatusRow>('select provider, ok, code, model, tested_at from model_provider_status where tenant_id = $1', [tenantId]));
    return rows.map(toStatus);
  }
  async setStatus(tenantId: string, s: Omit<ProviderStatusRecord, 'testedAt'>, by: string): Promise<ProviderStatusRecord> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<StatusRow>(
        `insert into model_provider_status (tenant_id, provider, ok, code, model, tested_by) values ($1, $2, $3, $4, $5, $6)
         on conflict (tenant_id, provider) do update set ok = excluded.ok, code = excluded.code, model = excluded.model, tested_by = excluded.tested_by, tested_at = now()
         returning provider, ok, code, model, tested_at`,
        [tenantId, s.provider, s.ok, s.code, s.model, by],
      ),
    );
    return toStatus(rows[0]!);
  }
  async removeStatus(tenantId: string, provider: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('delete from model_provider_status where tenant_id = $1 and provider = $2', [tenantId, provider]));
  }
  async backendKeys(tenantId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ backend: string }>('select backend from model_backend_keys where tenant_id = $1', [tenantId]));
    return rows.map((r) => r.backend);
  }
  async setBackendKey(tenantId: string, backend: string, by: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `insert into model_backend_keys (tenant_id, backend, updated_by) values ($1, $2, $3)
         on conflict (tenant_id, backend) do update set key_version = nextval('model_provider_key_version')::integer, updated_by = excluded.updated_by, updated_at = now()`,
        [tenantId, backend, by],
      ),
    );
  }
  async platformModels(tenantId: string): Promise<string[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ name: string }>('select name from model_platform_models where tenant_id = $1 order by name', [tenantId]));
    return rows.map((r) => r.name);
  }
  async addPlatformModel(tenantId: string, name: string, by: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('insert into model_platform_models (tenant_id, name, added_by) values ($1, $2, $3) on conflict (tenant_id, name) do nothing', [tenantId, name, by]));
  }
  async removePlatformModel(tenantId: string, name: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('delete from model_platform_models where tenant_id = $1 and name = $2', [tenantId, name]));
  }
  async defaultModel(tenantId: string, memberId: string): Promise<string | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ model: string }>('select model from member_model_preferences where tenant_id = $1 and member_id = $2', [tenantId, memberId]));
    return rows[0]?.model;
  }
  async setDefaultModel(tenantId: string, memberId: string, model: string | null): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      model === null
        ? tx.query('delete from member_model_preferences where tenant_id = $1 and member_id = $2', [tenantId, memberId])
        : tx.query('insert into member_model_preferences (tenant_id, member_id, model) values ($1, $2, $3) on conflict (tenant_id, member_id) do update set model = excluded.model, updated_at = now()', [tenantId, memberId, model]),
    );
  }
}

type MemberRow = { id: string; member_id: string; kind: ProviderKind; display_name: string; base_url: string; models: string[]; model_max_output_tokens: Record<string, number> | null; key_version: number; updated_at: Date };
const MCOLS = 'id, member_id, kind, display_name, base_url, models, model_max_output_tokens, key_version, updated_at';
const toMember = (r: MemberRow): MemberProviderRecord => ({ id: r.id, memberId: r.member_id, kind: r.kind, displayName: r.display_name, baseUrl: r.base_url, models: r.models, maxOutputTokens: r.model_max_output_tokens ?? {}, keyVersion: r.key_version, updatedAt: r.updated_at });

/** Spec 054 (2026-11-27, migration 0054): members' own providers — every query names the member as well as the tenant. */
export class PgMemberProviderStore implements MemberProviderStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async list(tenantId: string, memberId: string): Promise<MemberProviderRecord[]> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<MemberRow>(`select ${MCOLS} from member_model_providers where tenant_id = $1 and member_id = $2 order by created_at, id`, [tenantId, memberId]));
    return rows.map(toMember);
  }
  async lock(tenantId: string, memberId: string, id: string): Promise<MemberProviderRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<MemberRow>(`select ${MCOLS} from member_model_providers where tenant_id = $1 and member_id = $2 and id = $3 for update`, [tenantId, memberId, id]));
    return rows[0] && toMember(rows[0]);
  }
  async insert(tenantId: string, memberId: string, r: { id: string; kind: ProviderKind; displayName: string; baseUrl: string; models: string[]; maxOutputTokens?: Record<string, number> }): Promise<MemberProviderRecord> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<MemberRow>(`insert into member_model_providers (tenant_id, member_id, id, kind, display_name, base_url, models, model_max_output_tokens) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb) returning ${MCOLS}`, [
        tenantId, memberId, r.id, r.kind, r.displayName, r.baseUrl, r.models, JSON.stringify(r.maxOutputTokens ?? {}),
      ]),
    );
    return toMember(rows[0]!);
  }
  async update(tenantId: string, memberId: string, id: string, patch: { displayName?: string; baseUrl?: string; models?: string[]; maxOutputTokens?: Record<string, number>; bumpKey?: boolean }): Promise<MemberProviderRecord> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<MemberRow>(
        `update member_model_providers set display_name = coalesce($4, display_name), base_url = coalesce($5, base_url), models = coalesce($6, models),
                model_max_output_tokens = coalesce($8::jsonb, model_max_output_tokens),
                key_version = case when $7 then nextval('model_provider_key_version')::integer else key_version end, updated_at = now()
          where tenant_id = $1 and member_id = $2 and id = $3 returning ${MCOLS}`,
        [tenantId, memberId, id, patch.displayName ?? null, patch.baseUrl ?? null, patch.models ?? null, patch.bumpKey === true, patch.maxOutputTokens === undefined ? null : JSON.stringify(patch.maxOutputTokens)],
      ),
    );
    if (rows[0] === undefined) throw new Error('member provider not found');
    return toMember(rows[0]);
  }
  async remove(tenantId: string, memberId: string, id: string): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query('delete from member_model_providers where tenant_id = $1 and member_id = $2 and id = $3', [tenantId, memberId, id]));
  }
}
