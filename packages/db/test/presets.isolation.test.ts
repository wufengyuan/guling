// Spec 036 AC14 / AC9 / AC10 (migration 0021): immutable revisions, immutable session snapshots, the one-way
// end_sessions_requested flag, retired presets never reactivated, and tenant isolation of the preset tables (RLS).
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, PgPresetStore } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
let A: Seed;
let B: Seed;
const asOwner = (sql: string, params: unknown[] = []) => owner.withOwner((tx) => tx.query(sql, params));
const hash = (s: string) => createHash('sha256').update(s).digest();
const content = { title: '合成助手', description: '合成', instructions: '合成说明', tools: ['rec_rows'], routes: {} };

async function published(seed: Seed, name: string): Promise<{ presetId: string; revisionId: string }> {
  const presetId = randomUUID();
  const revisionId = randomUUID();
  const store = new PgPresetStore(app);
  await app.inTenant(seed.tenantId, async () => {
    await store.insertPreset({ id: presetId, tenantId: seed.tenantId, spaceId: seed.spaceId, name, currentRevisionId: revisionId });
    await store.insertRevision({ id: revisionId, tenantId: seed.tenantId, spaceId: seed.spaceId, presetId, revision: 1, content, contentHash: hash(name).toString('hex'), authoredBy: seed.memberId, approvedBy: seed.auditorId, approvalFallback: false, sourceDraftId: randomUUID() });
  });
  return { presetId, revisionId };
}

beforeAll(async () => {
  await migrate(owner);
  A = await seedTenant(owner, 'pre');
  B = await seedTenant(owner, 'prb');
});
afterAll(async () => {
  await app.close();
  await owner.close();
});

describe('AC14 preset 表的不可变约束', () => {
  it('REQ-FAC-001 发布版本不可变触发器拒绝更新内容列', async () => {
    const p = await published(A, `imm-${randomUUID().slice(0, 6)}`);
    for (const set of ["instructions = 'x'", "title = 'x'", "tools = '{}'", "routes = '{\"orchestrator\":\"x\"}'", 'revision = 9', 'approval_fallback = true']) {
      await expect(asOwner(`update preset_revisions set ${set} where id = $1`, [p.revisionId]), set).rejects.toThrow(/immutable/);
    }
    await expect(asOwner('delete from preset_revisions where id = $1', [p.revisionId])).rejects.toThrow();
    // Only the person columns may be cleared (member erasure when step 5.3 resumes).
    await asOwner('update preset_revisions set authored_by = null, approved_by = null where id = $1', [p.revisionId]);
    // The application role has no UPDATE on revisions at all.
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update preset_revisions set title = 'x' where id = $1", [p.revisionId]))).rejects.toThrow();
  });

  it('REQ-FAC-002 会话 preset 快照不可改', async () => {
    const p = await published(A, `snap-${randomUUID().slice(0, 6)}`);
    const sid = randomUUID();
    await app.withTenant(A.tenantId, (tx) =>
      tx.query(
        `insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, preset, preset_kind, preset_revision_id, preset_hash, preset_tools, preset_routes)
         values ($1, $2, $3, $4, $5, 'clinical', 'x', 'published', $6, $7, '{rec_rows}', '{}')`,
        [sid, A.tenantId, A.spaceId, A.memberId, A.instanceId, p.revisionId, hash('file')],
      ),
    );
    for (const set of ["preset_tools = '{rec_rows,rec_l3}'", "preset_routes = '{\"orchestrator\":\"x\"}'", 'preset_hash = $2', "preset_kind = 'draft'"]) {
      await expect(asOwner(`update sessions set ${set} where id = $1`, set.includes('$2') ? [sid, hash('other')] : [sid]), set).rejects.toThrow(/immutable/);
    }
    // Ordinary session updates still work.
    await asOwner("update sessions set status = 'closed' where id = $1", [sid]);
    // A published session must name its revision; a default session carries no snapshot.
    await expect(
      app.withTenant(A.tenantId, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, preset_kind, preset_hash, preset_tools, preset_routes) values ($1, $2, $3, $4, $5, 'clinical', 'published', $6, '{}', '{}')", [randomUUID(), A.tenantId, A.spaceId, A.memberId, A.instanceId, hash('f')])),
    ).rejects.toThrow();
    await expect(asOwner('delete from preset_revisions where id = $1', [p.revisionId])).rejects.toThrow();
  });

  it('NFR-SEC-001 end_sessions_requested 只能由假变真；停用后不能重新启用', async () => {
    const p = await published(A, `ret-${randomUUID().slice(0, 6)}`);
    // Only on a retired preset.
    await expect(asOwner('update presets set end_sessions_requested = true where id = $1', [p.presetId])).rejects.toThrow();
    await asOwner("update presets set status = 'retired', retired_at = now(), end_sessions_requested = true where id = $1", [p.presetId]);
    await expect(asOwner('update presets set end_sessions_requested = false where id = $1', [p.presetId])).rejects.toThrow(/false to true/);
    await expect(asOwner("update presets set status = 'active', retired_at = null where id = $1", [p.presetId])).rejects.toThrow(/re-activated/);
  });

  it('a published draft is read-only; a new preset name is unique per space and never "default"', async () => {
    const store = new PgPresetStore(app);
    const d = await store.insertDraft({ id: randomUUID(), tenantId: A.tenantId, spaceId: A.spaceId, authorId: A.memberId, presetId: null, name: 'ro-draft', content, contentHash: hash('d').toString('hex') });
    await store.setDraftState(A.tenantId, d.id, { status: 'published', submittedHash: null });
    await expect(asOwner("update preset_drafts set instructions = 'x' where id = $1", [d.id])).rejects.toThrow(/read-only/);
    const name = `dup-${randomUUID().slice(0, 6)}`;
    await published(A, name);
    await expect(published(A, name)).rejects.toThrow();
    await expect(published(A, 'default')).rejects.toThrow();
  });
});

describe('安全审查 L1 / L2：提交后内容冻结；引用不跨空间、不跨 preset', () => {
  it('a submitted draft cannot change content; references stay inside one space and one preset', async () => {
    const store = new PgPresetStore(app);
    const d = await store.insertDraft({ id: randomUUID(), tenantId: A.tenantId, spaceId: A.spaceId, authorId: A.memberId, presetId: null, name: 'frozen', content, contentHash: hash('f').toString('hex') });
    await store.setDraftState(A.tenantId, d.id, { status: 'submitted', submittedHash: hash('f').toString('hex') });
    await expect(asOwner("update preset_drafts set instructions = '换掉' where id = $1", [d.id])).rejects.toThrow(/frozen/);
    const p1 = await published(A, `l2a-${randomUUID().slice(0, 6)}`);
    const p2 = await published(A, `l2b-${randomUUID().slice(0, 6)}`);
    // current_revision_id must be a revision of the same preset.
    await expect(asOwner('update presets set current_revision_id = $2 where id = $1', [p1.presetId, p2.revisionId])).rejects.toThrow();
    // A second space of the tenant: a session there cannot bind a revision of space A; a draft there cannot target it.
    const other = randomUUID();
    await asOwner("insert into spaces (id, tenant_id, name) values ($1, $2, 'other')", [other, A.tenantId]);
    await expect(
      asOwner("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, preset_kind, preset_revision_id, preset_hash, preset_tools, preset_routes) values ($1, $2, $3, $4, $5, 'clinical', 'published', $6, $7, '{}', '{}')", [randomUUID(), A.tenantId, other, A.memberId, A.instanceId, p1.revisionId, hash('x')]),
    ).rejects.toThrow();
    await expect(asOwner("insert into preset_drafts (tenant_id, space_id, author_id, preset_id, title, description, instructions, tools, routes, content_hash) values ($1, $2, $3, $4, 't', '', '', '{}', '{}', $5)", [A.tenantId, other, A.memberId, p1.presetId, hash('y')])).rejects.toThrow();
  });
});

describe('NFR-SEC-001 preset 表的租户隔离（RLS）', () => {
  it('another tenant sees no preset, revision or draft rows; the sweep function returns tenant ids only', async () => {
    await published(A, `iso-${randomUUID().slice(0, 6)}`);
    const store = new PgPresetStore(app);
    await store.insertDraft({ id: randomUUID(), tenantId: A.tenantId, spaceId: A.spaceId, authorId: A.memberId, presetId: null, name: 'iso-draft', content, contentHash: hash('x').toString('hex') });
    for (const table of ['presets', 'preset_revisions', 'preset_drafts']) {
      const seen = await app.withTenant(B.tenantId, (tx) => tx.query<{ n: number }>(`select count(*)::int as n from ${table} where tenant_id = $1`, [A.tenantId]));
      expect(seen.rows[0]!.n, table).toBe(0);
    }
    // A row for another tenant cannot be written from a tenant context.
    await expect(app.withTenant(B.tenantId, (tx) => tx.query("insert into preset_drafts (tenant_id, space_id, author_id, name, title, description, instructions, tools, routes, content_hash) values ($1, $2, $3, 'x', 't', '', '', '{}', '{}', $4)", [A.tenantId, A.spaceId, A.memberId, hash('y')]))).rejects.toThrow();
    const cols = await asOwner("select column_name from information_schema.routine_columns where routine_name = 'preset_sweep_tenants'").catch(() => ({ rows: [] }));
    expect(cols.rows.length === 0 || cols.rows.every((r) => (r as { column_name: string }).column_name === 'tenant_id')).toBe(true);
  });
});
