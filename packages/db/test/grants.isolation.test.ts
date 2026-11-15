// Spec 019 AC9 (R18, R19 (e), R10): each service role holds exactly the grants of the design's matrix — tables, columns,
// SECURITY DEFINER functions — and nothing else. data-plane reads no L3 free-text column (tool_writes.args / result are
// the documented exception) and no password hash; the server cannot touch the handle mappings.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { columnsOf, diff, effectivePrivileges, expand, type Matrix } from './privileges.ts';

const db = new Database(localDbConfig());
const dataPlane = new Database({ appUrl: localDbConfig('guling_dataplane').appUrl, maxConnections: 2 });
const gateway = new Database({ appUrl: localDbConfig('guling_gateway').appUrl, maxConnections: 2 });
let columns: Map<string, string[]>;
let tenantId = '';

/** The design's matrix ("授权矩阵", as revised by T002) for the three roles whose grants are fully enumerated. */
export const MATRIX: Record<'guling_dataplane' | 'guling_gateway' | 'guling_archiver', Matrix> = {
  guling_dataplane: {
    tables: {
      tenants: { select: ['id', 'code', 'status', 'egress_allowed'] },
      members: { select: ['id', 'tenant_id', 'login', 'display_name', 'tenant_roles', 'platform_admin', 'status', 'sso_enabled'] },
      spaces: { select: ['id', 'tenant_id', 'name', 'status', 'config', 'config_revision'] },
      space_members: { select: '*' },
      space_grants: { select: { except: ['reason'] } },
      break_glass: { select: { except: ['reason', 'review_note'] } },
      sessions: { select: { except: ['title'] } },
      approvals: { select: { except: ['title', 'question', 'options', 'answer'] } },
      tool_writes: { select: '*', update: ['status', 'result', 'updated_at'] },
      entity_handles: { select: '*', insert: '*' },
      audit_events: { select: '*', insert: '*' },
    },
    execute: ['auth_kernel_credential', 'auth_tool_context', 'register_handle_key'],
  },
  guling_gateway: {
    tables: {
      model_catalog: { select: '*' },
      model_usage: { select: '*', insert: '*', update: ['requests', 'prompt_tokens', 'completion_tokens', 'updated_at'] },
      audit_events: { select: '*', insert: '*' },
    },
    execute: ['auth_model_instance'],
  },
  // Spec 018 (0017), unchanged by 0018.
  guling_archiver: {
    tables: {
      tenants: { select: ['id', 'code'] },
      sessions: { select: ['id', 'tenant_id', 'created_at', 'closed_at'] },
      audit_events: { select: '*' },
      session_events: { select: '*' },
      audit_checkpoints: { select: '*', insert: '*' },
      audit_checkpoint_leaves: { select: '*', insert: '*' },
      audit_break_acks: { select: '*' },
      audit_archive_receipts: { select: '*', insert: '*' },
    },
    execute: ['purge_session', 'sessions_to_purge'],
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
    expect(diff(actual, expand(MATRIX[role], columns))).toEqual({ extra: [], missing: [] });
  });

  it('data-plane reads none of the L3 free-text columns (except tool_writes.args / result) and no password hash', async () => {
    const denied = ['sessions.title', 'approvals.title', 'approvals.question', 'approvals.options', 'approvals.answer', 'space_grants.reason', 'break_glass.reason', 'break_glass.review_note', 'members.password_hash', 'members.idp_subject_hmac', 'session_events.payload'];
    for (const tc of denied) {
      const [t, c] = tc.split('.') as [string, string];
      await expect(dataPlane.withTenant(tenantId, (tx) => tx.query(`select ${c} from ${t} limit 1`)), tc).rejects.toThrow(/permission denied/);
    }
    for (const tc of ['tool_writes.args', 'tool_writes.result', 'sessions.status', 'break_glass.expires_at', 'space_grants.expires_at']) {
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

  it('RLS applies to the new roles: without a tenant context they read no tenant rows', async () => {
    expect((await dataPlane.withPlatform((tx) => tx.query('select id from members'))).rows).toEqual([]);
    expect((await gateway.withPlatform((tx) => tx.query('select name from model_catalog'))).rows).toEqual([]);
  });

  it('guling_bao has no table or function privilege at all', async () => {
    expect([...(await effectivePrivileges(db, 'guling_bao'))]).toEqual([]);
  });
});
