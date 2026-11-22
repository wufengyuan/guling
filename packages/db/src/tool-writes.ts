// Spec 010: tool-bus write records (execution phase only; session fields come from approvals). Parameterised SQL.
import type { PluginDraftBinding, Purpose, ToolContext, ToolContextSource, ToolWriteRecord, ToolWriteStatus, ToolWriteStore, ToolWriteSweepSource } from '@guling/core';
import { COLUMNS, cryptoIntegrity, rowKeys } from '@guling/core';
import type { ColumnCrypto } from './envelope.ts';
import type { Database } from './pool.ts';

interface Row {
  tenant_id: string;
  approval_id: string;
  connector: string;
  tool: string;
  args: Record<string, unknown> | null;
  status: ToolWriteStatus;
  result: string | null;
  args_enc: Buffer | null;
  result_enc: Buffer | null;
  session_id: string;
  member_id: string;
  space_id: string;
}

export class PgToolWriteStore implements ToolWriteStore {
  private readonly db: Database;
  private readonly crypto: ColumnCrypto;
  constructor(db: Database, crypto: ColumnCrypto) {
    this.db = db;
    this.crypto = crypto;
  }
  /** The stored to-do's session (L5): the sub-key comes from approvals.session_id, never from the caller. */
  private async storedSession(tenantId: string, approvalId: string): Promise<string | undefined> {
    const { rows } = await this.db.withTenant(tenantId, (tx) => tx.query<{ session_id: string }>('select session_id from approvals where tenant_id = $1 and id = $2', [tenantId, approvalId]));
    return rows[0]?.session_id;
  }
  /** Inserted by the server together with the to-do (same transaction): the approval row is already there. */
  async insert(tenantId: string, approvalId: string, w: { connector: string; tool: string; args: Record<string, unknown> }): Promise<void> {
    const session = await this.storedSession(tenantId, approvalId);
    if (session === undefined) throw cryptoIntegrity(new Error('tool_writes: no stored to-do'));
    const enc = await this.crypto.seal1(tenantId, COLUMNS.writeArgs, rowKeys.approval(approvalId), session, w.args);
    await this.db.withTenant(tenantId, (tx) =>
      tx.query('insert into tool_writes (tenant_id, approval_id, connector, tool, args_enc) values ($1, $2, $3, $4, $5)', [tenantId, approvalId, w.connector, w.tool, enc]),
    );
  }
  async get(tenantId: string, approvalId: string): Promise<ToolWriteRecord | undefined> {
    await this.crypto.ready();
    const { rows } = await this.db.withTenant(tenantId, (tx) =>
      tx.query<Row>(
        `select w.tenant_id, w.approval_id, w.connector, w.tool, ${this.crypto.plain('args', 'jsonb', 'w')}, w.status, ${this.crypto.plain('result', 'text', 'w')}, w.args_enc, w.result_enc,
                a.session_id, a.member_id, a.space_id
         from tool_writes w join approvals a on a.tenant_id = w.tenant_id and a.id = w.approval_id
         where w.tenant_id = $2 and w.approval_id = $1`,
        [approvalId, tenantId],
      ),
    );
    const r = rows[0];
    if (!r) return undefined;
    const k = rowKeys.approval(r.approval_id);
    const args = await this.crypto.open<Record<string, unknown>>(tenantId, COLUMNS.writeArgs, k, r.session_id, r.args_enc, r.args);
    const result = await this.crypto.open<string>(tenantId, COLUMNS.writeResult, k, r.session_id, r.result_enc, r.result);
    return { tenantId: r.tenant_id, approvalId: r.approval_id, connector: r.connector, tool: r.tool, args: args ?? {}, status: r.status, result, sessionId: r.session_id, memberId: r.member_id, spaceId: r.space_id };
  }
  /**
   * The result is written once (M7): `result_enc` only when both result columns are still empty and a result is given
   * (replaces `coalesce($4, result)`). `expectedSession`, when given (data plane), must equal the stored to-do's session.
   */
  async transition(tenantId: string, approvalId: string, from: readonly ToolWriteStatus[], to: ToolWriteStatus, result?: string, expectedSession?: string): Promise<boolean> {
    await this.crypto.ready();
    let enc: Buffer | null = null;
    if (result !== undefined || expectedSession !== undefined) {
      const session = await this.storedSession(tenantId, approvalId);
      if (session === undefined) return false;
      if (expectedSession !== undefined && expectedSession !== session) throw cryptoIntegrity(new Error('tool_writes: session mismatch'));
      if (result !== undefined) enc = await this.crypto.seal1(tenantId, COLUMNS.writeResult, rowKeys.approval(approvalId), session, result);
    }
    const plainEmpty = this.crypto.legacy ? 'result is null and ' : '';
    const { rowCount } = await this.db.withTenant(tenantId, (tx) =>
      tx.query(
        `update tool_writes set status = $3, result_enc = case when ${plainEmpty}result_enc is null and $4::bytea is not null then $4::bytea else result_enc end, updated_at = now()
          where tenant_id = $5 and approval_id = $1 and status = any($2::text[])`,
        [approvalId, [...from], to, enc, tenantId],
      ),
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
      preset_kind: 'published' | 'draft' | null;
      preset_tools: string[] | null;
      instance_trial: boolean;
      preset_author: boolean;
      plugin_drafts: PluginDraftBinding[] | null;
      instance_class: string;
      host_id: string | null;
      domain_only: boolean;
      turn_active: boolean;
      executable_since_rebuild: boolean | null;
      session_kind: string | null;
      kernel_version: string | null;
      composition_hash: Buffer | null;
      turn_started_at: Date | null;
      instance_evaluation?: boolean | null;
      executor_id: string | null;
      executor_tools: string[] | null;
      executor_model: string | null;
      executor_model_egress: boolean | null;
      executor_model_backend: string | null;
      executor_l3_served: boolean | null;
      executor_ledger_epoch: string | null;
      executor_routing: string | null;
      turn_origin: 'human' | 'executor' | null;
      preset_routes: { orchestrator?: string; executor?: string } | null;
    }>(
      `select tenant_id, member_id, space_id, session_id, instance_id, parent_session_id, purpose, space_roles, config,
              regular_member, grant_id, break_glass_id, break_glass_minutes, break_glass_elapsed_s,
              preset_kind, preset_tools, instance_trial, preset_author, plugin_drafts, instance_class, host_id, domain_only, turn_active, executable_since_rebuild, session_kind,
              kernel_version, composition_hash, turn_started_at, instance_evaluation,
              executor_id, executor_tools, executor_model, executor_model_egress, executor_model_backend, executor_l3_served, executor_ledger_epoch,
              executor_routing, turn_origin, preset_routes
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
      presetKind: r.preset_kind,
      presetTools: r.preset_tools,
      instanceTrial: r.instance_trial === true,
      presetAuthor: r.preset_author === true,
      pluginDrafts: r.plugin_drafts,
      instanceClass: r.instance_class,
      // Spec 027 AC17 / security M2: the evaluation flag from auth_tool_context (migration 0037; false until spec 035). NULL or
      // absent stays undefined, which the tool bus treats as an evaluation instance for statistical connectors.
      ...(typeof r.instance_evaluation === 'boolean' ? { evaluation: r.instance_evaluation } : {}),
      hostId: r.host_id,
      domainOnly: r.domain_only === true,
      turnActive: r.turn_active === true,
      executableSinceRebuild: r.executable_since_rebuild === true,
      sessionKind: r.session_kind ?? 'standard',
      // Spec 044 (NFR-SEC-009): audit fields of personal / authoring calls and the per-turn rate limit key.
      ...(r.kernel_version === null ? {} : { kernelVersion: r.kernel_version }),
      ...(r.composition_hash === null ? {} : { compositionHash: r.composition_hash.toString('hex') }),
      ...(r.turn_started_at === null ? {} : { turnStartedAt: r.turn_started_at.getTime() }),
      // Spec 024 AC4: the running executor of an executor credential (the database gate already held).
      executor:
        r.parent_session_id === null || r.executor_id === null || r.executor_model === null
          ? null
          : { id: r.executor_id, tools: r.executor_tools, model: r.executor_model, modelEgress: r.executor_model_egress, modelBackend: r.executor_model_backend, l3Served: r.executor_l3_served === true, ledgerEpoch: r.executor_ledger_epoch },
      ...(r.executor_routing === null ? {} : { executorRouting: r.executor_routing }),
      turnOrigin: r.turn_origin === 'executor' || r.turn_origin === 'human' ? r.turn_origin : null,
      presetRoutes: r.preset_routes,
    };
  }
}
