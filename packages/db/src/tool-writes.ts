// Spec 010: tool-bus write records (execution phase only; session fields come from approvals). Parameterised SQL.
import type { Purpose, ToolContext, ToolContextSource, ToolWriteRecord, ToolWriteStatus, ToolWriteStore, ToolWriteSweepSource } from '@guling/core';
import type { Database } from './pool.ts';

interface Row {
  tenant_id: string;
  approval_id: string;
  connector: string;
  tool: string;
  args: Record<string, unknown>;
  status: ToolWriteStatus;
  result: string | null;
  session_id: string;
  member_id: string;
  space_id: string;
}

export class PgToolWriteStore implements ToolWriteStore {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async insert(tenantId: string, approvalId: string, w: { connector: string; tool: string; args: Record<string, unknown> }): Promise<void> {
    await this.db.withTenant(tenantId, (tx) =>
      tx.query('insert into tool_writes (tenant_id, approval_id, connector, tool, args) values ($1, $2, $3, $4, $5::jsonb)', [tenantId, approvalId, w.connector, w.tool, JSON.stringify(w.args)]),
    );
  }
  async get(tenantId: string, approvalId: string): Promise<ToolWriteRecord | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<Row>(
        `select w.tenant_id, w.approval_id, w.connector, w.tool, w.args, w.status, w.result, a.session_id, a.member_id, a.space_id
         from tool_writes w join approvals a on a.tenant_id = w.tenant_id and a.id = w.approval_id
         where w.tenant_id = $2 and w.approval_id = $1`,
        [approvalId, tenantId],
      ),
    );
    const r = rows[0];
    return r && { tenantId: r.tenant_id, approvalId: r.approval_id, connector: r.connector, tool: r.tool, args: r.args, status: r.status, result: r.result, sessionId: r.session_id, memberId: r.member_id, spaceId: r.space_id };
  }
  async transition(tenantId: string, approvalId: string, from: readonly ToolWriteStatus[], to: ToolWriteStatus, result?: string): Promise<boolean> {
    const { rowCount } = await this.db.withTenant(tenantId, (tx) =>
      tx.query('update tool_writes set status = $3, result = coalesce($4, result), updated_at = now() where tenant_id = $5 and approval_id = $1 and status = any($2::text[])', [approvalId, [...from], to, result ?? null, tenantId]),
    );
    return (rowCount ?? 0) > 0;
  }
}

export class PgToolWriteSweepSource implements ToolWriteSweepSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async stale(status: 'approved' | 'executing', olderThanSeconds: number, limit: number): Promise<{ tenantId: string; approvalId: string }[]> {
    const { rows } = await this.db.withPlatform((tx) =>
      tx.query<{ tenant_id: string; approval_id: string }>('select tenant_id, approval_id from ops_stale_tool_writes($1, $2, $3)', [status, olderThanSeconds, limit]),
    );
    return rows.map((r) => ({ tenantId: r.tenant_id, approvalId: r.approval_id }));
  }
}

/** One round trip per tool call (migration 0010): same gates as the credential lookup, plus roles and config. */
export class PgToolContextSource implements ToolContextSource {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }
  async lookup(credentialHash: string): Promise<ToolContext | undefined> {
    const { rows } = await this.db.platformQuery<{
      tenant_id: string;
      member_id: string;
      space_id: string;
      session_id: string;
      instance_id: string;
      parent_session_id: string | null;
      purpose: Purpose;
      space_roles: string[];
      config: Record<string, unknown>;
      regular_member: boolean;
      grant_id: string | null;
      break_glass_id: string | null;
      break_glass_minutes: number | null;
      break_glass_elapsed_s: number | null;
    }>(
      `select tenant_id, member_id, space_id, session_id, instance_id, parent_session_id, purpose, space_roles, config,
              regular_member, grant_id, break_glass_id, break_glass_minutes, break_glass_elapsed_s
         from auth_tool_context($1)`,
      [credentialHash],
    );
    const r = rows[0];
    if (r === undefined) return undefined;
    return {
      ctx: { tenantId: r.tenant_id, memberId: r.member_id, spaceId: r.space_id, sessionId: r.session_id, instanceId: r.instance_id, parentSessionId: r.parent_session_id },
      purpose: r.purpose,
      spaceRoles: r.space_roles,
      config: r.config,
      regularMember: r.regular_member === true,
      grantId: r.grant_id,
      breakGlassId: r.break_glass_id,
      breakGlassMinutes: r.break_glass_minutes,
      breakGlassElapsedSeconds: r.break_glass_elapsed_s === null ? null : Number(r.break_glass_elapsed_s),
    };
  }
}
