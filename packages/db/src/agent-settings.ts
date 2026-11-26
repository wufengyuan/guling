// Spec 055 (migration 0052): a member's built-in row disables and default preset per space. Every query runs under the
// tenant's RLS context; core validates the values (member-toggleable rows, selectable presets) before they reach here.
import type { AgentSettingsRecord, AgentSettingsStore } from '@guling/core';
import type { Database } from './pool.ts';

export class PgAgentSettingsStore implements AgentSettingsStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async get(tenantId: string, memberId: string, spaceId: string): Promise<AgentSettingsRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<{ default_preset: string | null; disabled_rows: string[] }>('select default_preset, disabled_rows from member_agent_settings where tenant_id = $1 and member_id = $2 and space_id = $3', [tenantId, memberId, spaceId]),
    );
    const r = rows[0];
    return r === undefined ? undefined : { defaultPreset: r.default_preset, disabledRows: [...r.disabled_rows] };
  }
  async setRows(tenantId: string, memberId: string, spaceId: string, disabledRows: readonly string[]): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        'insert into member_agent_settings (tenant_id, member_id, space_id, disabled_rows) values ($1, $2, $3, $4) on conflict (tenant_id, member_id, space_id) do update set disabled_rows = excluded.disabled_rows, updated_at = now()',
        [tenantId, memberId, spaceId, [...disabledRows]],
      ),
    );
  }
  async setDefaultPreset(tenantId: string, memberId: string, spaceId: string, preset: string | null): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        'insert into member_agent_settings (tenant_id, member_id, space_id, default_preset) values ($1, $2, $3, $4) on conflict (tenant_id, member_id, space_id) do update set default_preset = excluded.default_preset, updated_at = now()',
        [tenantId, memberId, spaceId, preset],
      ),
    );
  }
}
