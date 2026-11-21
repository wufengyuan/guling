// Spec 043 (migration 0027): authoring instance and host classes, the session kind, drafts / chunks / trial rows (tenant RLS
// and member GUC), entry author and version origin, the author view and the authoring preparation view, reviewer assignment
// by the author with the opaque fallback, review-trial admissibility, the system functions and the role grants.
// Synthetic data only.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, type Tx } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';
import { effectivePrivileges } from './privileges.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const pkgsrc = new Database(localDbConfig('guling_pkgsrc'));
const tag = randomUUID().slice(0, 6);
const hostPN = `au-${tag}-pn`;
const hostP = `au-${tag}-p`;
const hostPNB = `au-${tag}-pnb`;
const hash32 = (s: string) => createHash('sha256').update(s).digest();
const iid = () => `au-${randomUUID().slice(0, 12)}`;
const tr = (name: string, ch: string) => ({ name, version: '1.0.0', integrity: `sha512-${ch.repeat(86)}==` });
type S = Seed & { admin1: string; admin2: string; memberB: string; platformAdmin?: string };
let A: S;
let B: S;

async function member(seed: Seed, o: { tenantAdmin?: boolean; platformAdmin?: boolean; space?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await owner.withOwner(async (tx) => {
    await tx.query('insert into members (id, tenant_id, login, display_name, tenant_roles, platform_admin) values ($1, $2, $3, $4, $5, $6)',
      [id, seed.tenantId, `m${id.slice(0, 8)}`, '成员（合成）', o.tenantAdmin ? ['tenant_admin'] : [], o.platformAdmin ?? false]);
    if (o.space !== false) await tx.query("insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, '{member}')", [seed.tenantId, seed.spaceId, id]);
  });
  return id;
}
const pin = (seed: Seed, host: string, cls: 'personal' | 'personal-nonprod') =>
  app.withTenant(seed.tenantId, (tx) => tx.query('select runtime_host_pin($1, $2, $3, $4, $5, $6)', [host, seed.tenantId, cls, '-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----', `kid${randomUUID().slice(0, 8)}`, `sup-${host}`]));

/** Runs `fn` in A's (or B's) tenant transaction with the member GUC set (what PgDraftRepository.inMember does). */
const asMember = <T>(seed: Seed, memberId: string | null, fn: (tx: Tx) => Promise<T>) =>
  app.withTenant(seed.tenantId, async (tx) => {
    if (memberId !== null) await tx.query("select set_config('app.member_id', $1, true)", [memberId]);
    return fn(tx);
  });

async function authoringInstance(seed: Seed, memberId: string, host = hostPN, status = 'ready'): Promise<string> {
  const id = iid();
  await app.withTenant(seed.tenantId, (tx) => tx.query("update kernel_instances set status = 'stopped' where instance_class = 'authoring' and member_id = $1 and space_id = $2 and status in ('starting', 'ready', 'draining')", [memberId, seed.spaceId]));
  await app.withTenant(seed.tenantId, (tx) =>
    tx.query(
      `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, composition_hash, status, capability_policy)
       values ($1, $2, 'ak', 'v', 'd', 'http://h', 'authoring', $3, $4, $5, $6, $7, 'authoring')`,
      [id, seed.tenantId, host, memberId, seed.spaceId, hash32(id), status],
    ),
  );
  return id;
}

/** A ready draft of `memberId` with one chunk; returns the draft id and the archive hash (hex). */
async function readyDraft(seed: Seed, memberId: string, instanceId: string, o: { name?: string; packages?: unknown[] } = {}): Promise<{ id: string; sha: string }> {
  const id = randomUUID();
  const sha = randomBytes(32);
  const name = o.name ?? `@guling-e2e/d-${id.slice(0, 6)}`;
  await asMember(seed, memberId, async (tx) => {
    await tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path) values ($1, $2, $3, $4, $5, 'trial', 'plugins/x')", [id, seed.tenantId, memberId, seed.spaceId, instanceId]);
    await tx.query("update authoring_drafts set state = 'ready', root_name = $2, root_version = '1.0.0', archive_sha256 = $3, archive_bytes = 4, packages = $4, skills = '[]', hints = '[]', observed_rows = '{}' where id = $1",
      [id, name, sha, JSON.stringify(o.packages ?? [{ name, version: '1.0.0', integrity: `sha512-${'A'.repeat(86)}==`, file: `${name.split('/').pop()}-1.0.0.tgz`, offset: 0, length: 4 }])]);
    await tx.query('insert into authoring_draft_chunks (tenant_id, member_id, draft_id, seq, data) values ($1, $2, $3, 0, $4)', [seed.tenantId, memberId, id, Buffer.from('abcd')]);
  });
  return { id, sha: sha.toString('hex') };
}

/** A tenant market version in `state` submitted by `by` (reviewer admin2 unless fallback). */
async function version(seed: S, o: { by?: string; state?: 'pending-review' | 'published' | 'checking' | 'returned'; reviewer?: string | null; packages?: unknown[]; origin?: 'upload' | 'authoring'; name?: string; kind?: 'dsh' | 'data' } = {}): Promise<{ id: string; sha: Buffer; entryId: string }> {
  const entryId = randomUUID();
  const id = randomUUID();
  const sha = randomBytes(32);
  const by = o.by ?? seed.admin1;
  const name = o.name ?? `@guling-au/p-${id.slice(0, 6)}`;
  await app.withTenant(seed.tenantId, async (tx) => {
    await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, kind) values ($1, $2, $3, $4, $5, $6)', [entryId, seed.tenantId, name, '合成插件', by, o.kind ?? 'dsh']);
    await tx.query('insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by) values ($1, $2, $3, $4, 10, $5)', [id, seed.tenantId, entryId, sha, by]);
    if (o.state === undefined || o.state === 'checking') return;
    const reviewer = o.reviewer === undefined ? (by === seed.admin2 ? seed.admin1 : seed.admin2) : o.reviewer;
    await tx.query('select market_assign_reviewer($1, $2, $3)', [seed.admin1 === by ? seed.admin2 : seed.admin1, id, reviewer]);
    if (o.kind === 'data') await tx.query("update market_versions set data_declaration = '{\"format\":1,\"servers\":[]}', data_admitted_kernels = '{0.2.2-rc.1}' where id = $1", [id]);
    await tx.query("update market_versions set state = 'pending-review', version = '1.0.0', packages = $2, kernel_versions = '{0.2.2-rc.1}' where id = $1", [id, JSON.stringify(o.packages ?? [{ name, version: '1.0.0', integrity: `sha512-${'B'.repeat(86)}==`, file: `${name.split('/').pop()}-1.0.0.tgz`, offset: 0, length: 4 }])]);
    if (o.state === 'published' || o.state === 'returned') {
      const decider = (await tx.query<{ reviewer_id: string }>('select reviewer_id from market_versions where id = $1', [id])).rows[0]!.reviewer_id;
      await tx.query(`update market_versions set state = $2, decided_by = $3, decided_at = now()${o.state === 'published' ? ', published_at = now()' : ", decision_comment = '合成退回意见'"} where id = $1`, [id, o.state, decider]);
    }
    await tx.query('insert into market_archive_chunks (tenant_id, archive_sha256, seq, data) values ($1, $2, 0, $3)', [seed.tenantId, sha, Buffer.from('mkt0')]);
  });
  return { id, sha, entryId };
}

async function prep(seed: Seed, instanceId: string, plugins: unknown[], o: { generation?: number; outcome?: 'preparing' | 'ok' } = {}): Promise<number> {
  const g = o.generation ?? Math.floor(Math.random() * 100000) + 10;
  await app.withTenant(seed.tenantId, async (tx) => {
    const id = randomUUID();
    await tx.query(
      `insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins)
       values ($1, $2, $3, $4, 1, '0.2.2-rc.1', 'authoring', $5, $6)`,
      [id, seed.tenantId, instanceId, g, hash32(id), JSON.stringify(plugins)],
    );
    if (o.outcome === 'ok') await tx.query("update profile_preparations set outcome = 'ok', finished_at = now() where id = $1", [id]);
  });
  return g;
}

beforeAll(async () => {
  await migrate(owner);
  const a = await seedTenant(owner, 'aua');
  const b = await seedTenant(owner, 'aub');
  A = { ...a, admin1: '', admin2: '', memberB: '' };
  B = { ...b, admin1: '', admin2: '', memberB: '' };
  for (const s of [A, B]) {
    s.admin1 = await member(s, { tenantAdmin: true });
    s.admin2 = await member(s, { tenantAdmin: true });
    s.memberB = await member(s);
  }
  await pin(A, hostPN, 'personal-nonprod');
  await pin(A, hostP, 'personal');
  await pin(B, hostPNB, 'personal-nonprod');
});
afterAll(async () => {
  await owner.withOwner((tx) => tx.query("update tenants set status = 'active' where id = any($1)", [[A.tenantId, B.tenantId]]));
  await owner.withOwner((tx) => tx.query('delete from runtime_host_pins where host_id = any($1)', [[hostPN, hostP, hostPNB]]));
  await Promise.all([owner.close(), app.close(), pkgsrc.close()]);
});

describe('规格 043 AC2 实例类别、宿主类别与组合策略', () => {
  it('REQ-SES-010 创作实例只能落在非生产个人宿主上，类别与策略不一致即拒绝', async () => {
    const ok = await authoringInstance(A, A.memberId);
    expect(ok).toMatch(/^au-/);
    // authoring on a personal host
    await expect(authoringInstance(A, A.memberId, hostP)).rejects.toThrow(/instance-host-class/);
    // authoring on an unpinned host
    await expect(authoringInstance(A, A.memberId, `au-${tag}-none`)).rejects.toThrow(/instance-host-class/);
    // personal on a personal-nonprod host
    await expect(app.withTenant(A.tenantId, (tx) => tx.query(
      `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, status, capability_policy)
       values ($1, $2, 'pk', 'v', 'd', 'h', 'personal', $3, $4, $5, 'clinical', $6, 'ready', 'personal')`, [iid(), A.tenantId, hostPN, A.memberId, A.spaceId, hash32('x')]))).rejects.toThrow(/instance-host-class/);
    // policy ↔ class
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update kernel_instances set capability_policy = 'personal' where id = $1", [ok]))).rejects.toThrow(/policy_class/);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update kernel_instances set capability_policy = 'authoring' where id = $1", [A.instanceId]))).rejects.toThrow(/policy_class/);
    // purpose must be null; host is immutable (no migration)
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update kernel_instances set purpose = 'clinical' where id = $1", [ok]))).rejects.toThrow();
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('update kernel_instances set host_id = $2 where id = $1', [ok, hostPNB]))).rejects.toThrow();
    // one live authoring instance per (tenant, member, space)
    await authoringInstance(A, A.memberId);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query(
      `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, composition_hash, status, capability_policy)
       values ($1, $2, 'ak', 'v', 'd', 'h', 'authoring', $3, $4, $5, $6, 'ready', 'authoring')`, [iid(), A.tenantId, hostPN, A.memberId, A.spaceId, hash32('y')]))).rejects.toThrow(/kernel_instances_authoring_key/);
    // a host's class cannot change under instances of the other class
    await expect(pin(A, hostPN, 'personal')).rejects.toThrow(/instance-host-class/);
  });

  it('REQ-SES-010 准备记录的策略与审核污染只属于创作', async () => {
    const inst = await authoringInstance(A, A.memberId);
    await prep(A, inst, []);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query(
      `insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins, review_tainted)
       values ($1, $2, $3, 99001, 1, 'v', 'personal', $4, '[]', true)`, [randomUUID(), A.tenantId, inst, hash32('t')]))).rejects.toThrow(/tainted_authoring/);
    const counts = await app.withTenant(A.tenantId, (tx) => tx.query<{ member_running: number; tenant_running: number }>('select * from authoring_instance_counts($1)', [A.memberId]));
    expect(counts.rows[0]!.member_running).toBe(1);
    await expect(app.withPlatform((tx) => tx.query('select * from authoring_instance_counts($1)', [A.memberId]))).rejects.toThrow(/tenant context/);
  });
});

describe('规格 043 AC1 会话类别', () => {
  it('REQ-PLG-005 会话类别与实例类别双向一致且不可修改', async () => {
    const inst = await authoringInstance(A, A.memberId);
    const insert = (kind: string, instanceId: string) => app.withTenant(A.tenantId, (tx) => tx.query("insert into sessions (id, tenant_id, space_id, member_id, instance_id, purpose, status, session_kind) values ($1, $2, $3, $4, $5, 'clinical', 'active', $6) returning id", [randomUUID(), A.tenantId, A.spaceId, A.memberId, instanceId, kind]));
    const s = (await insert('authoring', inst)).rows[0]!.id as string;
    await expect(insert('standard', inst)).rejects.toThrow(/session-kind-mismatch/);
    await expect(insert('authoring', A.instanceId)).rejects.toThrow(/session-kind-mismatch/);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update sessions set session_kind = 'standard' where id = $1", [s]))).rejects.toThrow();
    await expect(owner.withOwner((tx) => tx.query("update sessions set session_kind = 'standard' where id = $1", [s]))).rejects.toThrow(/immutable/);
  });
});

describe('规格 043 AC8 草稿、分块与试用集的隔离', () => {
  it('REQ-PLG-005 草稿表跨租户不可见', async () => {
    const inst = await authoringInstance(A, A.memberId);
    const d = await readyDraft(A, A.memberId, inst);
    expect((await asMember(B, A.memberId, (tx) => tx.query('select 1 from authoring_drafts where id = $1', [d.id]))).rowCount).toBe(0);
    expect((await asMember(B, A.memberId, (tx) => tx.query('select 1 from authoring_draft_chunks where draft_id = $1', [d.id]))).rowCount).toBe(0);
    await expect(asMember(B, A.memberId, (tx) => tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path) values ($1, $2, $3, $4, $5, 'trial', 'x')", [randomUUID(), A.tenantId, A.memberId, A.spaceId, inst]))).rejects.toMatchObject({ code: '42501' });
  });

  it('REQ-PLG-005 草稿表与试用表跨成员不可见（成员 GUC，using 与 with check）', async () => {
    const inst = await authoringInstance(A, A.memberId);
    const d = await readyDraft(A, A.memberId, inst);
    await asMember(A, A.memberId, (tx) => tx.query("insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, draft_id, root_name, archive_sha256) values ($1, $2, $3, $4, $5, 'draft', $6, 'r', $7)", [randomUUID(), A.tenantId, A.memberId, A.spaceId, inst, d.id, Buffer.from(d.sha, 'hex')]));
    for (const table of ['authoring_drafts', 'authoring_draft_chunks', 'authoring_trials']) {
      const col = table === 'authoring_drafts' ? 'id' : 'draft_id';
      expect((await asMember(A, A.memberId, (tx) => tx.query(`select 1 from ${table} where ${col} = $1`, [d.id]))).rowCount, table).toBeGreaterThan(0);
      expect((await asMember(A, A.memberB, (tx) => tx.query(`select 1 from ${table} where ${col} = $1`, [d.id]))).rowCount, table).toBe(0);
      // tenant set, member not set: nothing visible
      expect((await asMember(A, null, (tx) => tx.query(`select 1 from ${table} where ${col} = $1`, [d.id]))).rowCount, table).toBe(0);
    }
    // with check: another member's row cannot be written
    await expect(asMember(A, A.memberB, (tx) => tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path) values ($1, $2, $3, $4, $5, 'trial', 'x')", [randomUUID(), A.tenantId, A.memberId, A.spaceId, inst]))).rejects.toMatchObject({ code: '42501' });
    // instance deletion cascades trial rows
    await owner.withOwner((tx) => tx.query('delete from sessions where instance_id = $1', [inst]));
    await owner.withOwner((tx) => tx.query('delete from kernel_instances where id = $1', [inst]));
    expect((await owner.withOwner((tx) => tx.query('select 1 from authoring_trials where instance_id = $1', [inst]))).rowCount).toBe(0);
  });

  it('NFR-SEC-010 未就绪的草稿不能有分块，被拒草稿的内容列为空，离开就绪即删除分块', async () => {
    const inst = await authoringInstance(A, A.memberId);
    const id = randomUUID();
    await asMember(A, A.memberId, (tx) => tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path) values ($1, $2, $3, $4, $5, 'trial', 'x')", [id, A.tenantId, A.memberId, A.spaceId, inst]));
    await expect(asMember(A, A.memberId, (tx) => tx.query('insert into authoring_draft_chunks (tenant_id, member_id, draft_id, seq, data) values ($1, $2, $3, 0, $4)', [A.tenantId, A.memberId, id, Buffer.from('x')]))).rejects.toThrow(/draft-not-ready/);
    await asMember(A, A.memberId, (tx) => tx.query("update authoring_drafts set state = 'scanning', archive_sha256 = $2, archive_bytes = 1 where id = $1", [id, randomBytes(32)]));
    await expect(asMember(A, A.memberId, (tx) => tx.query('insert into authoring_draft_chunks (tenant_id, member_id, draft_id, seq, data) values ($1, $2, $3, 0, $4)', [A.tenantId, A.memberId, id, Buffer.from('x')]))).rejects.toThrow(/draft-not-ready/);
    // rejected: codes required, content columns must stay empty
    await expect(asMember(A, A.memberId, (tx) => tx.query("update authoring_drafts set state = 'rejected', codes = '{sensitive-root}', packages = '[]' where id = $1", [id]))).rejects.toThrow(/check/);
    await asMember(A, A.memberId, (tx) => tx.query("update authoring_drafts set state = 'rejected', codes = '{sensitive-root}' where id = $1", [id]));
    await expect(asMember(A, A.memberId, (tx) => tx.query("update authoring_drafts set state = 'ready' where id = $1", [id]))).rejects.toThrow();
    // ready → discarded deletes its chunks
    const d = await readyDraft(A, A.memberId, inst);
    await asMember(A, A.memberId, (tx) => tx.query("update authoring_drafts set state = 'discarded', packages = null, skills = null, hints = null, observed_rows = null where id = $1", [d.id]));
    expect((await owner.withOwner((tx) => tx.query('select 1 from authoring_draft_chunks where draft_id = $1', [d.id]))).rowCount).toBe(0);
  });

  it('REQ-PLG-005 试用行守卫：他人草稿、未就绪草稿、非审核人与兜底的审核项均失败', async () => {
    const inst = await authoringInstance(A, A.memberId);
    const other = await authoringInstance(A, A.memberB);
    const foreign = await readyDraft(A, A.memberB, other);
    const trial = (memberId: string, instanceId: string, o: { origin: 'draft' | 'review'; draftId?: string; versionId?: string; sha: Buffer; root?: string }) =>
      asMember(A, memberId, (tx) => tx.query('insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, draft_id, version_id, root_name, archive_sha256) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [randomUUID(), A.tenantId, memberId, A.spaceId, instanceId, o.origin, o.draftId ?? null, o.versionId ?? null, o.root ?? `r-${randomUUID().slice(0, 6)}`, o.sha]));
    // another member's draft into my instance (composite FK through my member id refuses)
    await expect(trial(A.memberId, inst, { origin: 'draft', draftId: foreign.id, sha: Buffer.from(foreign.sha, 'hex') })).rejects.toThrow();
    // my row on another member's instance
    const mine = await readyDraft(A, A.memberId, inst);
    await expect(trial(A.memberId, other, { origin: 'draft', draftId: mine.id, sha: Buffer.from(mine.sha, 'hex') })).rejects.toThrow(/trial-instance-invalid/);
    // a draft not ready
    const pending = randomUUID();
    await asMember(A, A.memberId, (tx) => tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path) values ($1, $2, $3, $4, $5, 'trial', 'x')", [pending, A.tenantId, A.memberId, A.spaceId, inst]));
    await expect(trial(A.memberId, inst, { origin: 'draft', draftId: pending, sha: randomBytes(32) })).rejects.toThrow(/trial-draft-invalid/);
    // review rows: only the assigned, non-fallback reviewer of a pending-review version (admin2 reviews admin1's)
    const v = await version(A, { state: 'pending-review' });
    const reviewerInst = await authoringInstance(A, A.admin2);
    const notReviewerInst = await authoringInstance(A, A.admin1);
    await expect(trial(A.admin1, notReviewerInst, { origin: 'review', versionId: v.id, sha: v.sha })).rejects.toThrow(/review-trial-forbidden/);
    await trial(A.admin2, reviewerInst, { origin: 'review', versionId: v.id, sha: v.sha });
    // a published version is no longer a review item
    const pub = await version(A, { state: 'published' });
    await expect(trial(A.admin2, reviewerInst, { origin: 'review', versionId: pub.id, sha: pub.sha })).rejects.toThrow(/review-trial-forbidden/);
    // Spec 044 (security review L1): a data plugin's pending-review version is never a review trial item.
    const data = await version(A, { state: 'pending-review', kind: 'data' });
    await expect(trial(A.admin2, reviewerInst, { origin: 'review', versionId: data.id, sha: data.sha })).rejects.toThrow(/review-trial-forbidden/);
    expect((await app.withTenant(A.tenantId, (tx) => tx.query('select market_review_trial_admissible($1, $2) as ok', [A.admin2, data.id]))).rows[0]!.ok).toBe(false);
  });
});

describe('规格 043 AC10 条目作者、版本来源与审核人', () => {
  it('REQ-PLG-005 条目作者只在本成员事务中写入且不可修改；创作版本的提交者须是条目作者', async () => {
    const entry = randomUUID();
    const name = `@guling-au/a-${entry.slice(0, 6)}`;
    // not the transaction's member
    await expect(asMember(A, A.memberB, (tx) => tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, author_member_id) values ($1, $2, $3, $4, $5, $6)', [entry, A.tenantId, name, '合成', A.memberId, A.memberId]))).rejects.toThrow(/entry-author-invalid/);
    await expect(asMember(A, null, (tx) => tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, author_member_id) values ($1, $2, $3, $4, $5, $6)', [entry, A.tenantId, name, '合成', A.memberId, A.memberId]))).rejects.toThrow(/entry-author-invalid/);
    await asMember(A, A.memberId, (tx) => tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, author_member_id) values ($1, $2, $3, $4, $5, $6)', [entry, A.tenantId, name, '合成', A.memberId, A.memberId]));
    await expect(owner.withOwner((tx) => tx.query('update market_entries set author_member_id = $2 where id = $1', [entry, A.memberB]))).rejects.toThrow(/immutable/);
    const ins = (by: string, origin: string, draft: string | null) => app.withTenant(A.tenantId, (tx) => tx.query('insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, origin, source_draft_id) values ($1, $2, $3, $4, 10, $5, $6, $7)', [randomUUID(), A.tenantId, entry, randomBytes(32), by, origin, draft]));
    await expect(ins(A.memberB, 'authoring', randomUUID())).rejects.toThrow(/entry-owned-by-other/);
    await expect(ins(A.memberId, 'authoring', null)).rejects.toThrow(/entry-owned-by-other/);
    await expect(ins(A.memberId, 'upload', randomUUID())).rejects.toThrow(/origin invalid/);
    await ins(A.memberId, 'authoring', randomUUID());
    // an upload entry (no author) cannot take an authored version
    const up = await version(A, {});
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, origin, source_draft_id) values ($1, $2, $3, $4, 10, $5, 'authoring', $6)", [randomUUID(), A.tenantId, up.entryId, randomBytes(32), A.memberId, randomUUID()]))).rejects.toThrow(/entry-owned-by-other/);
  });

  it('REQ-PLG-004 创作提交的审核人不得是作者；作者只能为本人尚无审核人的创作版本指派；有合格租户管理员时兜底被拒', async () => {
    const entry = randomUUID();
    const vid = randomUUID();
    await asMember(A, A.admin1, async (tx) => {
      await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, author_member_id) values ($1, $2, $3, $4, $5, $5)', [entry, A.tenantId, `@guling-au/r-${entry.slice(0, 6)}`, '合成', A.admin1]);
      await tx.query("insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, origin, source_draft_id) values ($1, $2, $3, $4, 10, $5, 'authoring', $6)", [vid, A.tenantId, entry, randomBytes(32), A.admin1, randomUUID()]);
    });
    const assign = (actor: string, reviewer: string | null) => app.withTenant(A.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, $3) as f', [actor, vid, reviewer]));
    await expect(assign(A.admin1, A.admin1)).rejects.toThrow(/reviewer-invalid/);
    // fallback refused: admin2 is a qualifying non-author tenant admin
    await expect(assign(A.admin1, null)).rejects.toThrow(/reviewer-invalid/);
    expect((await assign(A.admin1, A.admin2)).rows[0]!.f).toBe(false);

    // A member (not admin) author: may assign once; not on someone else's version
    const e2 = randomUUID();
    const v2 = randomUUID();
    await asMember(A, A.memberId, async (tx) => {
      await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, author_member_id) values ($1, $2, $3, $4, $5, $5)', [e2, A.tenantId, `@guling-au/m-${e2.slice(0, 6)}`, '合成', A.memberId]);
      await tx.query("insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, origin, source_draft_id) values ($1, $2, $3, $4, 10, $5, 'authoring', $6)", [v2, A.tenantId, e2, randomBytes(32), A.memberId, randomUUID()]);
    });
    const assign2 = (actor: string, reviewer: string | null) => app.withTenant(A.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, $3) as f', [actor, v2, reviewer]));
    await expect(assign2(A.memberB, A.admin1)).rejects.toThrow(/market-forbidden/);
    // security review M1: the author cannot name a raw platform admin (only a non-author tenant admin or the opaque null)
    const rawPlatformAdmin = await member(B, { platformAdmin: true, space: false });
    await expect(assign2(A.memberId, rawPlatformAdmin)).rejects.toThrow(/reviewer-invalid/);
    await expect(assign2(A.memberId, A.memberId)).rejects.toThrow(/reviewer-invalid/);
    await expect(assign2(A.memberId, A.memberB)).rejects.toThrow(/reviewer-invalid/);
    expect((await assign2(A.memberId, A.admin1)).rows[0]!.f).toBe(false);
    await expect(assign2(A.memberId, A.admin2)).rejects.toThrow(/market-forbidden/); // already has a reviewer
    // an upload version: the author branch does not apply
    const up = await version(A, { by: A.memberId });
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, $3)', [A.memberId, up.id, A.admin1]))).rejects.toThrow(/market-forbidden/);
  });

  it('REQ-PLG-004 只有在没有其他租户管理员时以平台管理员兜底，兜底审核人不能试用', async () => {
    // Tenant C: one tenant admin (the author) and a platform admin in another tenant.
    const c = await seedTenant(owner, 'auc');
    const author = await member(c, { tenantAdmin: true });
    const pa = await member(B, { platformAdmin: true, space: false });
    const entry = randomUUID();
    const vid = randomUUID();
    await asMember(c, author, async (tx) => {
      await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, author_member_id) values ($1, $2, $3, $4, $5, $5)', [entry, c.tenantId, `@guling-au/f-${entry.slice(0, 6)}`, '合成', author]);
      await tx.query("insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, origin, source_draft_id) values ($1, $2, $3, $4, 10, $5, 'authoring', $6)", [vid, c.tenantId, entry, randomBytes(32), author, randomUUID()]);
    });
    expect((await app.withTenant(c.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, null) as f', [author, vid]))).rows[0]!.f).toBe(true);
    const row = (await owner.withOwner((tx) => tx.query<{ reviewer_id: string; fallback_review: boolean }>('select reviewer_id, fallback_review from market_versions where id = $1', [vid]))).rows[0]!;
    expect(row.fallback_review).toBe(true);
    expect(row.reviewer_id).not.toBe(author);
    await owner.withOwner((tx) => tx.query("update market_versions set state = 'pending-review', version = '1.0.0', packages = '[]' where id = $1", [vid]));
    expect((await app.withTenant(c.tenantId, (tx) => tx.query('select market_review_trial_admissible($1, $2) as ok', [row.reviewer_id, vid]))).rows[0]!.ok).toBe(false);
    void pa;
  });
});

describe('规格 043 AC5、AC11 作者视图与创作实例的准备视图', () => {
  it('REQ-PLG-005 作者视图只含已发布可见归档与本人 pending-review 归档', async () => {
    const inst = await authoringInstance(A, A.memberId);
    const pub = await version(A, { state: 'published' });
    const mine = await version(A, { by: A.memberId, state: 'pending-review', reviewer: A.admin1 });
    const others = await version(A, { by: A.memberB, state: 'pending-review', reviewer: A.admin1 });
    const assignedToMe = await version(A, { by: A.admin1, state: 'pending-review', reviewer: A.admin2 });
    const returned = await version(A, { by: A.memberId, state: 'returned', reviewer: A.admin1 });
    const checking = await version(A, { by: A.memberId, state: 'checking' });
    const draft = await readyDraft(A, A.memberId, inst);
    const revoked = await version(A, { state: 'published' });
    await owner.withOwner((tx) => tx.query('insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by) values ($1, $2, $3, $4)', [A.tenantId, revoked.sha, revoked.id, A.admin1]));
    const bOnly = await version(B, { state: 'published' });
    const visible = async (sha: Buffer | string) => (await pkgsrc.withPlatform((tx) => tx.query('select * from pkgsrc_author_chunk($1, $2, $3, 0)', [inst, hostPN, typeof sha === 'string' ? sha : sha.toString('hex')]))).rowCount === 1;
    expect(await visible(pub.sha)).toBe(true);
    expect(await visible(mine.sha)).toBe(true);
    for (const [label, v] of [['others', others.sha], ['assigned', assignedToMe.sha], ['returned', returned.sha], ['checking', checking.sha], ['revoked', revoked.sha], ['tenant B', bOnly.sha]] as const) expect(await visible(v), label).toBe(false);
    expect(await visible(draft.sha)).toBe(false);
    // the reviewer (admin2) does not see the assigned archive in their author view either
    const reviewerInst = await authoringInstance(A, A.admin2);
    expect((await pkgsrc.withPlatform((tx) => tx.query('select * from pkgsrc_author_chunk($1, $2, $3, 0)', [reviewerInst, hostPN, assignedToMe.sha.toString('hex')]))).rowCount).toBe(0);
    // versions by name
    const name = (await owner.withOwner((tx) => tx.query<{ package_name: string }>('select package_name from market_entries where id = $1', [pub.entryId]))).rows[0]!.package_name;
    const rows = (await pkgsrc.withPlatform((tx) => tx.query<{ tenant_id: string; sha256: string; package: { name: string } }>('select * from pkgsrc_author_versions($1, $2, $3)', [inst, hostPN, name]))).rows;
    expect(rows.map((r) => r.sha256)).toEqual([pub.sha.toString('hex')]);
    expect(rows[0]!.tenant_id).toBe(A.tenantId);
  });

  it('REQ-PLG-005 作者视图不含被分配审核的待审归档、他人待审归档、草稿、被拒与退回版本、撤回清单中的归档与他租户归档', async () => {
    const inst = await authoringInstance(A, A.memberId);
    const assigned = await version(A, { by: A.admin1, state: 'pending-review', reviewer: A.memberId === A.admin2 ? A.admin1 : A.admin2 });
    const others = await version(A, { by: A.memberB, state: 'pending-review', reviewer: A.admin1 });
    const draft = await readyDraft(A, A.memberId, inst);
    const rejected = await version(A, { by: A.memberId, state: 'checking' });
    await owner.withOwner((tx) => tx.query("update market_versions set state = 'rejected', reject_code = 'sensitive-root' where id = $1", [rejected.id]));
    const returned = await version(A, { by: A.memberId, state: 'returned', reviewer: A.admin1 });
    const revoked = await version(A, { by: A.memberId, state: 'pending-review', reviewer: A.admin1 });
    await owner.withOwner((tx) => tx.query('insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by) values ($1, $2, $3, $4)', [A.tenantId, revoked.sha, revoked.id, A.admin1]));
    const foreign = await version(B, { state: 'published' });
    const visible = async (sha: Buffer | string) => (await pkgsrc.withPlatform((tx) => tx.query('select * from pkgsrc_author_chunk($1, $2, $3, 0)', [inst, hostPN, typeof sha === 'string' ? sha : sha.toString('hex')]))).rowCount === 1;
    for (const [label, v] of [['assigned to another reviewer', assigned.sha], ['others pending', others.sha], ['draft', draft.sha], ['rejected', rejected.sha], ['returned', returned.sha], ['revoked list', revoked.sha], ['other tenant', foreign.sha]] as const) expect(await visible(v), label).toBe(false);
    // the reviewer's own author view does not hold the archive assigned to them either (review items only via prep views)
    const rv = await version(A, { by: A.memberB, state: 'pending-review', reviewer: A.admin1 });
    const reviewerInst = await authoringInstance(A, A.admin1);
    expect((await pkgsrc.withPlatform((tx) => tx.query('select * from pkgsrc_author_chunk($1, $2, $3, 0)', [reviewerInst, hostPN, rv.sha.toString('hex')]))).rowCount).toBe(0);
  });

  it('REQ-PLG-005 作者视图由数据库推出：他宿主、个人实例、成员离开空间、租户下线一律无结果', async () => {
    const inst = await authoringInstance(A, A.memberB);
    const pub = await version(A, { state: 'published' });
    const chunk = (instanceId: string, host: string) => pkgsrc.withPlatform((tx) => tx.query('select * from pkgsrc_author_chunk($1, $2, $3, 0)', [instanceId, host, pub.sha.toString('hex')]));
    expect((await chunk(inst, hostPN)).rowCount).toBe(1);
    expect((await chunk(inst, hostPNB)).rowCount).toBe(0); // another host (pinned to B)
    expect((await chunk(inst, hostP)).rowCount).toBe(0);
    expect((await pkgsrc.withPlatform((tx) => tx.query('select * from auth_pkg_author($1, $2)', [A.instanceId, 'h']))).rowCount).toBe(0); // a space instance
    await owner.withOwner((tx) => tx.query('delete from space_members where tenant_id = $1 and space_id = $2 and member_id = $3', [A.tenantId, A.spaceId, A.memberB]));
    expect((await chunk(inst, hostPN)).rowCount).toBe(0);
    await owner.withOwner((tx) => tx.query("insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, '{member}')", [A.tenantId, A.spaceId, A.memberB]));
    await owner.withOwner((tx) => tx.query("update tenants set status = 'disabled' where id = $1", [A.tenantId]));
    expect((await chunk(inst, hostPN)).rowCount).toBe(0);
    await owner.withOwner((tx) => tx.query("update tenants set status = 'active' where id = $1", [A.tenantId]));
    expect((await chunk(inst, hostPN)).rowCount).toBe(1);
    await expect(pkgsrc.withPlatform((tx) => tx.query('select * from pkgsrc_author_chunk($1, $2, $3, 0)', [inst, hostPN, 'ABC']))).rejects.toThrow(/64 lowercase hex/);
  });

  it('REQ-PLG-005 创作实例的准备视图只接受当前试用行的草稿与仍可试用的审核项', async () => {
    const inst = await authoringInstance(A, A.memberId);
    const d = await readyDraft(A, A.memberId, inst);
    const other = await authoringInstance(A, A.memberB);
    const foreign = await readyDraft(A, A.memberB, other);
    const g = await prep(A, inst, [{ sha256: d.sha }, { sha256: foreign.sha }]);
    const index = (sha: string, instanceId = inst, gen = g) => pkgsrc.withPlatform((tx) => tx.query<{ visible: boolean }>('select * from pkgsrc_archive_index($1, $2, $3, $4)', [instanceId, hostPN, gen, sha]));
    // no trial row yet: not provided
    expect((await index(d.sha)).rowCount).toBe(0);
    const trialId = randomUUID();
    await asMember(A, A.memberId, (tx) => tx.query("insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, draft_id, root_name, archive_sha256) values ($1, $2, $3, $4, $5, 'draft', $6, 'dr', $7)", [trialId, A.tenantId, A.memberId, A.spaceId, inst, d.id, Buffer.from(d.sha, 'hex')]));
    expect((await index(d.sha)).rows[0]?.visible).toBe(true);
    expect((await pkgsrc.withPlatform((tx) => tx.query('select * from pkgsrc_archive_chunk($1, $2, $3, $4, 0)', [inst, hostPN, g, d.sha]))).rowCount).toBe(1);
    // another member's draft, even when listed in the record: never
    expect((await index(foreign.sha)).rowCount).toBe(0);
    // trial row removed: no longer provided
    await asMember(A, A.memberId, (tx) => tx.query('delete from authoring_trials where id = $1', [trialId]));
    expect((await index(d.sha)).rowCount).toBe(0);
    // review item: admissible while assigned and pending; after reassignment no longer
    const v = await version(A, { by: A.admin1, state: 'pending-review', reviewer: A.admin2 });
    const rInst = await authoringInstance(A, A.admin2);
    await asMember(A, A.admin2, (tx) => tx.query("insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, version_id, root_name, archive_sha256) values ($1, $2, $3, $4, $5, 'review', $6, 'rv', $7)", [randomUUID(), A.tenantId, A.admin2, A.spaceId, rInst, v.id, v.sha]));
    const gr = await prep(A, rInst, [{ sha256: v.sha.toString('hex'), origin: 'review' }]);
    expect((await index(v.sha.toString('hex'), rInst, gr)).rows[0]?.visible).toBe(true);
    await owner.withOwner((tx) => tx.query("update members set tenant_roles = '{tenant_admin}' where id = $1", [A.memberB]));
    await app.withTenant(A.tenantId, (tx) => tx.query('select market_assign_reviewer($1, $2, $3)', [A.admin1, v.id, A.memberB]));
    expect((await index(v.sha.toString('hex'), rInst, gr)).rows[0]?.visible ?? false).toBe(false);
    await owner.withOwner((tx) => tx.query("update members set tenant_roles = '{}' where id = $1", [A.memberB]));
  });

  it('REQ-KER-011 视图种类上线后个人实例的准备路径不变；启动前复核与撤回定位包含创作实例', async () => {
    const inst = await authoringInstance(A, A.memberId);
    const d = await readyDraft(A, A.memberId, inst);
    const pub = await version(A, { state: 'published' });
    await asMember(A, A.memberId, (tx) => tx.query("insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, draft_id, root_name, archive_sha256) values ($1, $2, $3, $4, $5, 'draft', $6, 'adm', $7)", [randomUUID(), A.tenantId, A.memberId, A.spaceId, inst, d.id, Buffer.from(d.sha, 'hex')]));
    const g = await prep(A, inst, [{ sha256: d.sha, origin: 'draft' }, { sha256: pub.sha.toString('hex') }], { outcome: 'ok' });
    const admissible = () => app.withTenant(A.tenantId, async (tx) => (await tx.query<{ ok: boolean }>('select market_generation_admissible($1, $2) as ok', [inst, g])).rows[0]!.ok);
    expect(await admissible()).toBe(true);
    await app.withTenant(A.tenantId, (tx) => tx.query('update kernel_instances set profile_generation = $2 where id = $1', [inst, g]));
    const hit = (await app.withTenant(A.tenantId, (tx) => tx.query<{ instance_id: string }>('select * from instances_with_archive($1, $2)', [pub.sha, A.tenantId]))).rows.map((r) => r.instance_id);
    expect(hit).toContain(inst);
    // the draft leaves the trial set: the generation is no longer admissible
    await asMember(A, A.memberId, (tx) => tx.query('delete from authoring_trials where draft_id = $1', [d.id]));
    expect(await admissible()).toBe(false);
  });

  it('NFR-SEC-010 依赖三元组只来自已发布或本人无未决决定的待审归档；保留名只返回平台条目名', async () => {
    await version(A, { state: 'published', packages: [{ name: '@guling-au/dep', version: '1.0.0', integrity: `sha512-${'C'.repeat(86)}==` }] });
    await version(A, { by: A.memberId, state: 'pending-review', reviewer: A.admin1, packages: [{ name: '@guling-au/mine', version: '1.0.0', integrity: `sha512-${'D'.repeat(86)}==` }] });
    await version(A, { by: A.memberId, state: 'pending-review', reviewer: A.admin1, packages: [{ name: '@guling-au/req', version: '1.0.0', integrity: `sha512-${'E'.repeat(86)}==` }] });
    await owner.withOwner((tx) => tx.query("insert into plugin_package_requests (kind, name, version, integrity, detail, detail_sha256) values ('sensitive-exemption', '@guling-au/req', '1.0.0', $1, '{}', $2) on conflict do nothing", [`sha512-${'E'.repeat(86)}==`, hash32('d')]));
    const others = await version(A, { by: A.memberB, state: 'pending-review', reviewer: A.admin1, packages: [{ name: '@guling-au/oth', version: '1.0.0', integrity: `sha512-${'F'.repeat(86)}==` }] });
    const asked = [tr('@guling-au/dep', 'C'), tr('@guling-au/mine', 'D'), tr('@guling-au/req', 'E'), tr('@guling-au/oth', 'F'), tr('@guling-au/dep', 'G')];
    const rows = (await app.withTenant(A.tenantId, (tx) => tx.query<{ name: string; integrity: string; in_view: boolean; accepted: boolean }>('select * from authoring_dependency_triples($1, $2)', [A.memberId, JSON.stringify(asked)]))).rows;
    const flags = Object.fromEntries(rows.map((r) => [`${r.name}#${r.integrity.slice(7, 8)}`, [r.in_view, r.accepted]]));
    expect(flags).toEqual({ '@guling-au/dep#C': [true, true], '@guling-au/mine#D': [true, true], '@guling-au/req#E': [true, false], '@guling-au/oth#F': [false, false], '@guling-au/dep#G': [false, false] });
    void others;
    await expect(app.withPlatform((tx) => tx.query('select * from authoring_dependency_triples($1, $2)', [A.memberId, '[]']))).rejects.toThrow(/tenant context/);
    const pname = `@guling-au/plat-${tag}`;
    await owner.withOwner((tx) => tx.query("insert into platform_plugin_entries (id, package_name, title, author_label, source, created_by) values ($1, $2, '合成平台条目', '古灵', 'guling', $3)", [randomUUID(), pname, A.admin1]));
    const reserved = (await app.withTenant(A.tenantId, (tx) => tx.query<{ n: string }>('select authoring_reserved_names($1) as n', [[pname.toUpperCase(), '@guling-au/free']]))).rows.map((r) => r.n);
    expect(reserved).toEqual([pname.toUpperCase()]);
  });
});

const chunks = async (id: string) => Number((await owner.withOwner((tx) => tx.query<{ n: string }>('select count(*)::text n from authoring_draft_chunks where draft_id = $1', [id]))).rows[0]!.n);

describe('规格 043 系统函数与授权', () => {
  it('REQ-PLG-005 系统函数不返回分块内容、只能删除与修正状态', async () => {
    const inst = await authoringInstance(A, A.memberId);
    const id = randomUUID();
    await asMember(A, A.memberId, (tx) => tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path) values ($1, $2, $3, $4, $5, 'trial', 'x')", [id, A.tenantId, A.memberId, A.spaceId, inst]));
    const rows = (await app.withPlatform((tx) => tx.query('select * from authoring_system_drafts(null)'))).rows as Record<string, unknown>[];
    const mine = rows.find((r) => r.draft_id === id)!;
    expect(Object.keys(mine).toSorted()).toEqual(['archive_sha256', 'created_at', 'decided_at', 'draft_id', 'in_trial', 'instance_id', 'last_used_at', 'member_id', 'member_in_space', 'space_id', 'state', 'tenant_id']);
    expect((await app.withPlatform((tx) => tx.query("select authoring_system_cleanup('reject-draft', $1, $2, 'pack-interrupted') as ok", [A.tenantId, id]))).rows[0]!.ok).toBe(true);
    await expect(app.withPlatform((tx) => tx.query("select authoring_system_cleanup('reject-draft', $1, $2, 'sensitive-root')", [A.tenantId, id]))).rejects.toThrow(/code invalid/);
    await expect(app.withPlatform((tx) => tx.query("select authoring_system_cleanup('read', $1, $2, null)", [A.tenantId, id]))).rejects.toThrow(/action invalid/);
    expect((await app.withPlatform((tx) => tx.query("select authoring_system_cleanup('delete-draft', $1, $2, null) as ok", [A.tenantId, id]))).rows[0]!.ok).toBe(true);
  });

  it('REQ-PLG-005 对账删除无人可读的分块：已完成提交的提交草稿与非 ready / submitted 草稿（安全审查 L3）', async () => {
    const inst = await authoringInstance(A, A.memberId);
    const kept = await readyDraft(A, A.memberId, inst);
    const done = { id: randomUUID() };
    await asMember(A, A.memberId, async (tx) => {
      await tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path) values ($1, $2, $3, $4, $5, 'submit', 'plugins/s')", [done.id, A.tenantId, A.memberId, A.spaceId, inst]);
      await tx.query("update authoring_drafts set state = 'ready', root_name = '@guling-e2e/sub', root_version = '1.0.0', archive_sha256 = $2, archive_bytes = 4, packages = '[]', skills = '[]', hints = '[]' where id = $1", [done.id, randomBytes(32)]);
      await tx.query('insert into authoring_draft_chunks (tenant_id, member_id, draft_id, seq, data) values ($1, $2, $3, 0, $4)', [A.tenantId, A.memberId, done.id, Buffer.from('abcd')]);
      await tx.query("update authoring_drafts set state = 'submitted' where id = $1", [done.id]);
    });
    expect(await chunks(done.id)).toBe(1);
    const zero = '00000000-0000-0000-0000-000000000000';
    expect((await app.withPlatform((tx) => tx.query("select authoring_system_cleanup('orphan-chunks', $1, $1, null) as ok", [zero]))).rows[0]!.ok).toBe(true);
    expect(await chunks(done.id)).toBe(0);
    expect(await chunks(kept.id)).toBe(1);
    // nothing left: false
    expect((await app.withPlatform((tx) => tx.query("select authoring_system_cleanup('orphan-chunks', $1, $1, null) as ok", [zero]))).rows[0]!.ok).toBe(false);
  });

  it('NFR-SEC-001 guling_pkgsrc 只能执行所列函数；新函数固定 search_path 且不对 public 开放', async () => {
    const privs = [...(await effectivePrivileges(owner, 'guling_pkgsrc'))].toSorted();
    expect(privs).toEqual(['execute:auth_pkg_author', 'execute:auth_pkg_instance', 'execute:auth_stamp_host', 'execute:pkgsrc_archive_chunk', 'execute:pkgsrc_archive_index', 'execute:pkgsrc_author_chunk', 'execute:pkgsrc_author_versions']);
    await expect(pkgsrc.withPlatform((tx) => tx.query('select 1 from authoring_drafts'))).rejects.toThrow(/permission denied/);
    await expect(app.withPlatform((tx) => tx.query('select * from auth_pkg_author($1, $2)', ['x', 'y']))).rejects.toThrow(/permission denied/);
    const appPrivs = await effectivePrivileges(owner, 'guling_app');
    for (const p of ['execute:market_review_trial_admissible', 'execute:authoring_dependency_triples', 'execute:authoring_reserved_names', 'insert:market_versions.origin', 'insert:market_versions.source_draft_id', 'insert:market_entries.author_member_id', 'insert:sessions.session_kind']) expect(appPrivs.has(p), p).toBe(true);
    for (const p of ['execute:review_trial_admissible_internal', 'execute:author_archive_visible', 'execute:authoring_trial_admissible', 'execute:auth_pkg_author', 'update:market_versions.origin', 'update:sessions.session_kind', 'update:authoring_trials.archive_sha256', 'update:authoring_drafts.member_id']) expect(appPrivs.has(p), p).toBe(false);
    // guling_app keeps no privilege on platform tables
    expect([...appPrivs].filter((p) => /:(platform_plugin_entries|platform_plugin_versions|platform_archive_chunks)\b/.test(p) && !p.startsWith('select:'))).toEqual([]);
    const fns = ['kernel_instances_host_class_guard', 'runtime_host_pins_class_guard', 'authoring_instance_counts', 'sessions_kind_guard', 'authoring_draft_chunks_guard', 'authoring_drafts_state_guard',
      'market_entries_author_guard', 'market_versions_origin_guard', 'review_trial_admissible_internal', 'market_review_trial_admissible', 'author_archive_visible', 'authoring_trial_admissible',
      'authoring_trials_guard', 'pkgsrc_instance_archive_visible', 'auth_pkg_author', 'pkgsrc_author_versions', 'pkgsrc_author_chunk', 'authoring_dependency_triples', 'authoring_reserved_names',
      'authoring_system_drafts', 'authoring_system_cleanup', 'authoring_system_trials', 'market_assign_reviewer', 'auth_pkg_instance', 'pkgsrc_archive_index', 'pkgsrc_archive_chunk', 'market_generation_admissible', 'instances_with_archive'];
    const cfg = await owner.withOwner((tx) => tx.query<{ proname: string; proconfig: string[] | null; pub: boolean }>(
      "select proname, proconfig, has_function_privilege('public', p.oid, 'EXECUTE') as pub from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and proname = any($1)", [fns]));
    expect(new Set(cfg.rows.map((r) => r.proname))).toEqual(new Set(fns));
    for (const r of cfg.rows) {
      expect(r.proconfig, r.proname).toContain('search_path=pg_catalog, public, pg_temp');
      expect(r.pub, r.proname).toBe(false);
    }
  });
});
