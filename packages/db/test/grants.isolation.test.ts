// Spec 019 AC9 (R18, R19 (e), R10): each service role holds exactly the grants of the design's matrix — tables, columns,
// SECURITY DEFINER functions — and nothing else. data-plane reads no L3 free-text column (tool_writes.args / result are
// the documented exception) and no password hash; the server cannot touch the handle mappings.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, envelopeMode, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { columnsOf, diff, effectivePrivileges, expand, type Matrix } from './privileges.ts';
import { seedTenant } from './envelope-fixtures.ts';

const db = new Database(localDbConfig());
const dataPlane = new Database({ appUrl: localDbConfig('guling_dataplane').appUrl, maxConnections: 2 });
const gateway = new Database({ appUrl: localDbConfig('guling_gateway').appUrl, maxConnections: 2 });
let columns: Map<string, string[]>;
let tenantId = '';

/**
 * The design's matrix ("授权矩阵", as revised by T002; spec 021 (0032): the platform record, guling_sm3, the handle scheme) for the three roles whose grants are fully enumerated, revised by
 * spec 020 (migration 0019): ciphertext columns, the DEK table, the handle backfill functions, the archiver's
 * column-level read. Plaintext columns are matched by name and disappear with migration 0020.
 */
export const MATRIX: Record<'guling_dataplane' | 'guling_gateway' | 'guling_archiver', Matrix> = {
  guling_dataplane: {
    tables: {
      tenants: { select: ['id', 'code', 'status', 'egress_allowed', 'handle_scheme'] },
      platform_crypto_suite: { select: '*' },
      members: { select: ['id', 'tenant_id', 'login', 'display_name', 'tenant_roles', 'platform_admin', 'status', 'sso_enabled'] },
      spaces: { select: ['id', 'tenant_id', 'name', 'status', 'config', 'config_revision'] },
      space_members: { select: '*' },
      space_grants: { select: { except: ['reason', 'reason_enc'] } },
      break_glass: { select: { except: ['reason', 'review_note', 'reason_enc', 'review_note_enc'] } },
      sessions: { select: { except: ['title', 'title_enc'] } },
      approvals: { select: { except: ['title', 'question', 'options', 'answer', 'title_enc', 'question_enc', 'options_enc', 'answer_enc', 'kernel_tool_call_id', 'kernel_input_sha256'] } },
      tool_writes: { select: '*', update: ['status', 'result_enc', 'updated_at'] },
      entity_handles: { select: '*', insert: ['tenant_id', 'handle', 'namespace', 'scheme', 'sealed_enc'] },
      tenant_data_keys: { select: '*' },
      audit_events: { select: '*', insert: '*' },
      // Spec 027 AC9 (migration 0036): daily counts of statistical connectors.
      connector_usage: { select: '*', insert: '*', update: ['calls', 'narrow'], delete: true },
      // Spec 023 (migration 0038): disclosures (no delete: cascade with the session), reveal budget, and the reveal context.
      handle_disclosures: { select: '*', insert: '*', update: ['last_at'] },
      handle_reveal_budget: { select: '*', insert: '*', update: ['counted_at'], delete: true },
      session_events: { select: ['tenant_id', 'session_id', 'seq', 'type', 'created_at'] },
      kernel_instances: { select: ['tenant_id', 'id', 'instance_class', 'trial'] },
      kernel_credentials: { select: ['tenant_id', 'session_id', 'parent_session_id'] },
      // Spec 056 P1 (migration 0065): kb_search reads the space's knowledge base — never kb_versions.content.
      kb_documents: { select: ['tenant_id', 'id', 'space_id', 'title', 'level', 'status', 'current_version', 'updated_at'] },
      kb_versions: { select: ['tenant_id', 'id', 'document_id', 'version'] },
      kb_chunks: { select: ['tenant_id', 'version_id', 'seq', 'text', 'start_offset', 'end_offset', 'heading'] },
    },
    // backfill_entity_handles_sealed / backfill_audit exist from 0019 until 0020 (N4); filtered below once dropped.
    execute: ['auth_kernel_credential', 'auth_tool_context', 'auth_data_mount', 'data_tool_catalog', 'data_report_credential_leak', 'auth_stamp_host', 'plugin_catalog_assignments', 'plugin_runner_mark_anomalous', 'register_handle_key', 'dek_insert', 'dek_reserve', 'dek_mark_verified', 'guling_sm3', 'handle_scheme_pin', 'reveal_data_tool', 'backfill_entity_handles_sealed', 'backfill_audit'],
  },
  guling_gateway: {
    tables: {
      model_catalog: { select: '*' },
      // Spec 054 (migration 0051): tenant model providers, read with the catalog row.
      model_providers: { select: '*' },
      model_backend_keys: { select: '*' },
      // Spec 054 (2026-11-27, migration 0054): members' own providers, read with the owner for the gateway's check.
      member_model_providers: { select: '*' },
      model_usage: { select: '*', insert: '*', update: ['requests', 'prompt_tokens', 'completion_tokens', 'updated_at'] },
      audit_events: { select: '*', insert: '*' },
      platform_crypto_suite: { select: '*' },
    },
    execute: ['auth_model_instance', 'auth_stamp_host', 'guling_sm3'],
  },
  // Spec 018 (0017), unchanged by 0018; spec 020 L6: column-level session_events, the DEK rows without `wrapped`.
  guling_archiver: {
    tables: {
      tenants: { select: ['id', 'code'] },
      sessions: { select: ['id', 'tenant_id', 'created_at', 'closed_at'] },
      audit_events: { select: '*' },
      session_events: { select: ['tenant_id', 'session_id', 'seq', 'type', 'payload', 'payload_enc', 'created_at'] },
      tenant_data_keys: { select: ['tenant_id', 'purpose', 'version', 'alg', 'kcv', 'kek_version', 'created_at'] },
      audit_checkpoints: { select: '*', insert: '*' },
      audit_checkpoint_leaves: { select: '*', insert: '*' },
      audit_break_acks: { select: '*' },
      audit_archive_receipts: { select: '*', insert: '*' },
      platform_crypto_suite: { select: '*' },
    },
    execute: ['purge_session', 'sessions_to_purge', 'guling_sm3'],
  },
};

beforeAll(async () => {
  await migrate(db);
  columns = await columnsOf(db);
  tenantId = (await db.withOwner((tx) => tx.query<{ id: string }>('insert into tenants (code, name) values ($1, $1) returning id', [`grants-${randomUUID().slice(0, 8)}`]))).rows[0]!.id;
});
afterAll(async () => {
  await Promise.all([db.close(), dataPlane.close(), gateway.close()]);
});

describe('NFR-SEC-001 授权矩阵（规格 019 AC9）', () => {
  it.each(Object.keys(MATRIX) as (keyof typeof MATRIX)[])('%s holds exactly the matrix: nothing missing, nothing outside it', async (role) => {
    const actual = await effectivePrivileges(db, role);
    const legacy = (await envelopeMode(db)) === 'legacy';
    const m = MATRIX[role];
    const matrix = { ...m, execute: m.execute.filter((f) => legacy || !f.startsWith('backfill_')) };
    expect(diff(actual, expand(matrix, columns))).toEqual({ extra: [], missing: [] });
  });

  it('spec 020 AC6: ciphertext columns per service; no service role writes a non-null plaintext value', async () => {
    const s = await seedTenant(db, 'grant-enc');
    const sid = randomUUID();
    const app = db;
    await app.withTenant(s.tenantId, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose) values ($1, $2, $3, $4, $5, 'clinical')", [sid, s.tenantId, s.spaceId, s.memberId, s.instanceId]));
    if ((await envelopeMode(db)) === 'legacy') {
      const plain: [Database, string][] = [
        [app, "update sessions set title = '合成' where id = $1"],
        [app, "insert into session_events (tenant_id, session_id, seq, type, payload) values (current_setting('app.tenant_id')::uuid, $1, 1, 'x', '{}')"],
        [app, "insert into approvals (id, tenant_id, session_id, space_id, member_id, kind, title, question, options, expires_at) select gen_random_uuid(), tenant_id, id, space_id, member_id, 'question', 't', 'q', '[]', now() from sessions where id = $1"],
        [app, "update approvals set answer = 'x' where session_id = $1"],
        [app, "update tool_writes set result = 'x' where tenant_id = current_setting('app.tenant_id')::uuid and $1::uuid is not null"],
        [app, "update break_glass set review_note = 'x' where session_id = $1"],
        [app, "insert into space_grants (id, tenant_id, space_id, member_id, reason, duration_minutes) select gen_random_uuid(), tenant_id, space_id, member_id, '合成理由，仅供测试', 60 from sessions where id = $1"],
        [dataPlane, "update tool_writes set result = 'x' where tenant_id = current_setting('app.tenant_id')::uuid and $1::uuid is not null"],
        [dataPlane, "insert into entity_handles (tenant_id, handle, namespace, scheme, sealed) values (current_setting('app.tenant_id')::uuid, 'h_' || replace($1::text, '-', ''), 'x', 1, decode(repeat('00', 40), 'hex'))"],
      ];
      for (const [d, sql] of plain) await expect(d.withTenant(s.tenantId, (tx) => tx.query(sql, [sid])), sql).rejects.toThrow(/permission denied/);
    }
    // The server writes ciphertext columns only; the gateway and the archiver none.
    const app020 = await effectivePrivileges(db, 'guling_app');
    for (const c of ['sessions.title_enc', 'approvals.answer_enc', 'tool_writes.result_enc', 'break_glass.review_note_enc']) expect(app020.has(`update:${c}`), c).toBe(true);
    for (const c of ['session_events.payload_enc', 'approvals.title_enc', 'tool_writes.args_enc', 'space_grants.reason_enc', 'break_glass.reason_enc']) expect(app020.has(`insert:${c}`), c).toBe(true);
    expect([...app020].filter((p) => p.includes('entity_handles') || p.includes('tenant_data_key_wraps'))).toEqual([]);
    expect([...app020].filter((p) => /^(insert|update):tenant_data_keys/.test(p))).toEqual([]);
    for (const role of ['guling_gateway', 'guling_archiver'] as const) expect([...(await effectivePrivileges(db, role))].filter((p) => p.endsWith('_enc') && !p.startsWith('select:session_events'))).toEqual([]);
  });

  it('data-plane reads none of the L3 free-text columns (except tool_writes.args / result) and no password hash', async () => {
    // Spec 020: the ciphertext columns too; plaintext names only while they exist (until 0020).
    const denied = ['kb_versions.content', 'kb_documents.created_by', 'sessions.title', 'approvals.title', 'approvals.question', 'approvals.options', 'approvals.answer', 'space_grants.reason', 'break_glass.reason', 'break_glass.review_note', 'members.password_hash', 'members.idp_subject_hmac', 'session_events.payload',
      'sessions.title_enc', 'approvals.title_enc', 'approvals.question_enc', 'approvals.answer_enc', 'space_grants.reason_enc', 'break_glass.reason_enc', 'session_events.payload_enc'].filter((tc) => columns.get(tc.split('.')[0]!)?.includes(tc.split('.')[1]!));
    for (const tc of denied) {
      const [t, c] = tc.split('.') as [string, string];
      await expect(dataPlane.withTenant(tenantId, (tx) => tx.query(`select ${c} from ${t} limit 1`)), tc).rejects.toThrow(/permission denied/);
    }
    for (const tc of ['tool_writes.args_enc', 'tool_writes.result_enc', 'sessions.status', 'break_glass.expires_at', 'space_grants.expires_at']) {
      const [t, c] = tc.split('.') as [string, string];
      await expect(dataPlane.withTenant(tenantId, (tx) => tx.query(`select ${c} from ${t} limit 1`)), tc).resolves.toBeDefined();
    }
  });

  it('data-plane only reads space_grants and break_glass, and cannot change members, sessions or the model catalog', async () => {
    const writes = [
      "update space_grants set status = 'ended'",
      "update break_glass set review_status = 'reviewed'",
      "update members set status = 'disabled'",
      "update sessions set status = 'closed'",
      "insert into model_catalog (tenant_id, name, backend, backend_model) values (current_setting('app.tenant_id')::uuid, 'x', 'sim', 'x')",
      'delete from audit_events',
    ];
    for (const sql of writes) await expect(dataPlane.withTenant(tenantId, (tx) => tx.query(sql)), sql).rejects.toThrow(/permission denied|append-only/);
  });

  it('neither data-plane nor the gateway can run auth_login_lookup or auth_web_session', async () => {
    for (const d of [dataPlane, gateway]) {
      await expect(d.withPlatform((tx) => tx.query("select * from auth_login_lookup('x', 'y')"))).rejects.toThrow(/permission denied/);
      await expect(d.withPlatform((tx) => tx.query("select * from auth_web_session('x')"))).rejects.toThrow(/permission denied/);
    }
  });

  it('the server (guling_app) cannot read or write entity_handles nor register the handle key; model_usage is read-only for it', async () => {
    const app = await effectivePrivileges(db, 'guling_app');
    expect([...app].filter((p) => p.includes('entity_handles') || p === 'execute:register_handle_key' || p === 'execute:auth_tool_context' || p === 'execute:auth_model_instance' || p === 'execute:ops_model_key_versions')).toEqual([]);
    expect([...app].filter((p) => /^(insert|update):model_usage\./.test(p))).toEqual([]);
    expect(app.has('select:model_usage.requests')).toBe(true);
    expect(app.has('update:kernel_instances.model_key_version')).toBe(true);
    await expect(db.withTenant(tenantId, (tx) => tx.query('select handle from entity_handles limit 1'))).rejects.toThrow(/permission denied/);
    await expect(db.platformQuery("select register_handle_key(1::smallint, 'x')", [])).rejects.toThrow(/permission denied/);
  });

  it('no service role can run ops_model_key_versions (owner only)', async () => {
    for (const role of ['guling_app', 'guling_dataplane', 'guling_gateway', 'guling_archiver', 'guling_bao']) {
      expect((await effectivePrivileges(db, role)).has('execute:ops_model_key_versions'), role).toBe(false);
    }
  });

  it('REQ-EGR-003 ops_bench_host_pin 只有运维角色可执行（规格 022 AC15）', async () => {
    for (const role of ['guling_app', 'guling_dataplane', 'guling_gateway', 'guling_archiver', 'guling_bao', 'guling_pkgsrc']) {
      expect((await effectivePrivileges(db, role)).has('execute:ops_bench_host_pin'), role).toBe(false);
    }
  });

  it('REQ-KER-003 server (guling_app) may insert sessions.parent_session_id (spec 024 executor children, migration 0042)', async () => {
    const ok = (await db.withOwner((tx) => tx.query<{ ok: boolean }>("select has_column_privilege('guling_app', 'sessions', 'parent_session_id', 'INSERT') as ok"))).rows[0]!.ok;
    expect(ok).toBe(true);
  });

  it('server (guling_app) may insert every column of the session-creation insert (spec 054 sessions.model, migration 0053)', async () => {
    // Keep in step with SessionStore.insert (repos-sessions.ts): one missing column grant fails every session creation.
    const cols = ['id', 'tenant_id', 'space_id', 'member_id', 'instance_id', 'purpose', 'preset', 'preset_kind', 'preset_revision_id', 'preset_draft_id', 'preset_hash', 'preset_tools', 'preset_routes', 'expires_at', 'plugin_drafts', 'session_kind', 'parent_session_id', 'model'];
    const rows = (await db.withOwner((tx) => tx.query<{ col: string; ok: boolean }>("select c as col, has_column_privilege('guling_app', 'sessions', c, 'INSERT') as ok from unnest($1::text[]) c", [cols]))).rows;
    expect(rows.filter((r) => !r.ok).map((r) => r.col)).toEqual([]);
  });

  it('RLS applies to the new roles: without a tenant context they read no tenant rows', async () => {
    expect((await dataPlane.withPlatform((tx) => tx.query('select id from members'))).rows).toEqual([]);
    expect((await gateway.withPlatform((tx) => tx.query('select name from model_catalog'))).rows).toEqual([]);
  });

  it('guling_bao has no table or function privilege at all', async () => {
    expect([...(await effectivePrivileges(db, 'guling_bao'))]).toEqual([]);
  });
});
