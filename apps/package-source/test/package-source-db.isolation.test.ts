// Spec 041 T008 (AC17 / AC18): the package source's database store against the real database as guling_pkgsrc —
// visibility (other tenant, unpublished, revocation list), the view derived from the preparation record (outside the
// view, another host, not preparing), package files sliced from chunks and re-checkable against their integrity.
// Synthetic data only.
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { integrityOf, gzipFixed, tar } from '@guling/core';
import { Database, migrate, PgPkgArchiveSource } from '@guling/db';
import { localDbConfig } from '../../../packages/db/src/local.ts';
import { seedTenant, type Seed } from '../../../packages/db/test/envelope-fixtures.ts';
import { AuthorArchiveStore, PgArchiveStore, type ViewContext } from '../src/store.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const pkgsrc = new Database(localDbConfig('guling_pkgsrc'));
const store = new PgArchiveStore(new PgPkgArchiveSource(pkgsrc), { cacheMiB: 16 });
const tag = randomUUID().slice(0, 6);
const HOST = `ps-${tag}-a`;
const HOST_PN = `ps-${tag}-pn`;
const HOST_PNB = `ps-${tag}-pnb`;
let A: Seed & { admin1: string; admin2: string };
let B: Seed & { admin1: string; admin2: string };

async function member(seed: Seed, admin: boolean): Promise<string> {
  const id = randomUUID();
  await owner.withOwner((tx) => tx.query('insert into members (id, tenant_id, login, display_name, tenant_roles) values ($1, $2, $3, $4, $5)', [id, seed.tenantId, `m${id.slice(0, 8)}`, '成员（合成）', admin ? ['tenant_admin'] : []]));
  return id;
}
/** A synthetic archive: archive.json + one package file; offsets as the intake report gives them. */
function archive(name: string, tamper = false) {
  const pkg = gzipFixed(tar([{ path: 'package/package.json', data: Buffer.from(JSON.stringify({ name, version: '1.0.0' })) }]));
  const doc = Buffer.from(JSON.stringify({ format: 1, root: `${name}@1.0.0` }));
  const bytes = tar([{ path: 'archive.json', data: doc }, { path: `packages/${name}-1.0.0.tgz`, data: tamper ? Buffer.concat([pkg.subarray(0, pkg.length - 1), Buffer.from([pkg.at(-1)! ^ 0xff])]) : pkg }]);
  const offset = bytes.indexOf(pkg.subarray(0, 16));
  return { bytes, sha: createHash('sha256').update(bytes).digest(), packages: [{ name, version: '1.0.0', integrity: integrityOf(pkg), file: `${name}-1.0.0.tgz`, offset: tamper ? bytes.indexOf(pkg.subarray(0, 16)) : offset, length: pkg.length, dependencies: {} }] };
}
async function version(seed: typeof A, state: 'published' | 'pending-review', a: ReturnType<typeof archive>): Promise<string> {
  const entry = randomUUID();
  const id = randomUUID();
  await app.withTenant(seed.tenantId, async (tx) => {
    await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by) values ($1, $2, $3, $4, $5)', [entry, seed.tenantId, `ps-${randomUUID().slice(0, 8)}`, '合成插件', seed.admin1]);
    await tx.query('insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by) values ($1, $2, $3, $4, $5, $6)', [id, seed.tenantId, entry, a.sha, a.bytes.length, seed.admin1]);
    await tx.query('select market_assign_reviewer($1, $2, $3)', [seed.admin1, id, seed.admin2]);
    await tx.query('insert into market_archive_chunks (tenant_id, archive_sha256, seq, data) values ($1, $2, 0, $3)', [seed.tenantId, a.sha, a.bytes]);
    await tx.query("update market_versions set state = 'pending-review', version = '1.0.0', packages = $2, kernel_versions = '{0.2.2-rc.1}' where id = $1", [id, JSON.stringify(a.packages)]);
    if (state === 'published') await tx.query("update market_versions set state = 'published', decided_by = $2, decided_at = now(), published_at = now() where id = $1", [id, seed.admin2]);
  });
  return id;
}
async function preparing(seed: Seed, shas: Buffer[], outcome: 'preparing' | 'ok' = 'preparing'): Promise<ViewContext> {
  const id = `ps-${randomUUID().slice(0, 12)}`;
  await app.withTenant(seed.tenantId, (tx) => tx.query("update kernel_instances set status = 'stopped' where instance_class = 'personal' and member_id = $1 and space_id = $2 and purpose = 'clinical' and status in ('starting', 'ready', 'draining')", [seed.memberId, seed.spaceId]));
  await app.withTenant(seed.tenantId, async (tx) => {
    await tx.query(`insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, status, capability_policy)
      values ($1, $2, 'pk', 'v', 'd', 'http://h', 'personal', $3, $4, $5, 'clinical', $6, 'ready', 'personal')`, [id, seed.tenantId, HOST, seed.memberId, seed.spaceId, createHash('sha256').update(id).digest()]);
    const pid = randomUUID();
    await tx.query(`insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins)
      values ($1, $2, $3, 1, 1, '0.2.2-rc.1', 'personal', $4, $5)`, [pid, seed.tenantId, id, createHash('sha256').update(pid).digest(), JSON.stringify(shas.map((s) => ({ sha256: s.toString('hex'), name: 'n', version: '1.0.0', executable: false })))]);
    if (outcome === 'ok') await tx.query("update profile_preparations set outcome = 'ok', finished_at = now() where id = $1", [pid]);
  });
  return { tenantId: seed.tenantId, instanceId: id, hostId: HOST, generation: 1 };
}

beforeAll(async () => {
  await migrate(owner);
  const a = await seedTenant(owner, 'psa');
  const b = await seedTenant(owner, 'psb');
  A = { ...a, admin1: await member(a, true), admin2: await member(a, true) };
  B = { ...b, admin1: await member(b, true), admin2: await member(b, true) };
  await app.withTenant(A.tenantId, (tx) => tx.query("select runtime_host_pin($1, $2, 'personal', $3, $4, $5)", [HOST, A.tenantId, '-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----', `kid${tag}`, `sup-${HOST}`]));
  // Spec 049: the nonprod hosts of A and B (authoring instances).
  await app.withTenant(A.tenantId, (tx) => tx.query("select runtime_host_pin($1, $2, 'personal-nonprod', $3, $4, $5)", [HOST_PN, A.tenantId, '-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----', `kidn${tag}`, `sup-${HOST_PN}`]));
  await app.withTenant(B.tenantId, (tx) => tx.query("select runtime_host_pin($1, $2, 'personal-nonprod', $3, $4, $5)", [HOST_PNB, B.tenantId, '-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----', `kidb${tag}`, `sup-${HOST_PNB}`]));
});
afterAll(async () => {
  await owner.withOwner((tx) => tx.query('delete from runtime_host_pins where host_id = any($1)', [[HOST, HOST_PN, HOST_PNB]]));
  await Promise.all([owner.close(), app.close(), pkgsrc.close()]);
});

describe('REQ-EGR-005 包源的数据库存储（规格 041 AC17）', () => {
  it('REQ-EGR-005 包源只提供本租户可见且已发布或撤回的归档', async () => {
    const mine = archive(`ps-a-${tag}`);
    const pending = archive(`ps-p-${tag}`);
    const theirs = archive(`ps-b-${tag}`);
    await version(A, 'published', mine);
    await version(A, 'pending-review', pending);
    await version(B, 'published', theirs);
    const ctx = await preparing(A, [mine.sha, pending.sha, theirs.sha]);
    const hex = (a: ReturnType<typeof archive>) => a.sha.toString('hex');
    expect(await store.visibleTo(ctx, hex(mine))).toBe(true);
    const bytes = await store.packageFile(ctx, hex(mine), mine.packages[0]!.name, '1.0.0');
    expect(integrityOf(bytes!)).toBe(mine.packages[0]!.integrity);
    expect(await store.visibleTo(ctx, hex(pending))).toBe(false);
    expect(await store.get(ctx, hex(pending))).toBeUndefined();
    // Another tenant's archive in this tenant's view: the database does not serve it.
    expect(await store.visibleTo(ctx, hex(theirs))).toBe(false);
    expect(await store.packageFile(ctx, hex(theirs), theirs.packages[0]!.name, '1.0.0')).toBeUndefined();
  });

  it('REQ-PLG-004 安全撤回后包源不再提供该归档', async () => {
    const a = archive(`ps-r-${tag}`);
    const v = await version(A, 'published', a);
    const ctx = await preparing(A, [a.sha]);
    expect(await store.visibleTo(ctx, a.sha.toString('hex'))).toBe(true);
    await app.withTenant(A.tenantId, (tx) => tx.query('insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by) values ($1, $2, $3, $4)', [A.tenantId, a.sha, v, A.admin1]));
    expect(await store.visibleTo(ctx, a.sha.toString('hex'))).toBe(false);
    expect(await store.packageFile(ctx, a.sha.toString('hex'), a.packages[0]!.name, '1.0.0')).toBeUndefined();
  });

  it('REQ-EGR-005 包源的租户与视图由数据库从准备授权推出', async () => {
    const a = archive(`ps-v-${tag}`);
    const out = archive(`ps-o-${tag}`);
    await version(A, 'published', a);
    await version(A, 'published', out);
    const ctx = await preparing(A, [a.sha]);
    expect(await store.known(ctx, out.sha.toString('hex'))).toBe(false); // outside the view
    expect(await store.known({ ...ctx, hostId: `ps-${tag}-zz` }, a.sha.toString('hex'))).toBe(false); // another host
    expect(await store.known({ ...ctx, generation: 2 }, a.sha.toString('hex'))).toBe(false); // no preparing record
    const done = await preparing(A, [a.sha], 'ok');
    expect(await store.known(done, a.sha.toString('hex'))).toBe(false); // not `preparing`
    // A context claiming another tenant: the database's tenant differs, the store refuses.
    await expect(store.visibleTo({ ...ctx, tenantId: B.tenantId }, a.sha.toString('hex'))).rejects.toThrow(/tenant/);
  });

  it('NFR-SEC-010 包源从分块取出的包文件完整性不符即拒绝提供', async () => {
    // The stored bytes differ from the recorded integrity (a tampered chunk): the store returns them, the handler's
    // integrity re-check (integrity-mismatch-refused, package-source isolation tests) refuses to serve.
    const a = archive(`ps-t-${tag}`, true);
    await version(A, 'published', a);
    const ctx = await preparing(A, [a.sha]);
    const bytes = await store.packageFile(ctx, a.sha.toString('hex'), a.packages[0]!.name, '1.0.0');
    expect(bytes).toBeDefined();
    expect(integrityOf(bytes!)).not.toBe(a.packages[0]!.integrity);
  });
});

// ── Spec 049 AC3: a pending-review platform archive only through the reviewer's own authoring instance's preparation view ──

/** A platform admin member of `seed` (also an ordinary member of its space). */
async function platformAdmin(seed: Seed): Promise<string> {
  const id = randomUUID();
  await owner.withOwner(async (tx) => {
    await tx.query("insert into members (id, tenant_id, login, display_name, tenant_roles, platform_admin) values ($1, $2, $3, '平台管理员（合成）', '{}', true)", [id, seed.tenantId, `p${id.slice(0, 8)}`]);
    await tx.query("insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, '{member}')", [seed.tenantId, seed.spaceId, id]);
  });
  return id;
}
/** A pending-review platform version of `a` submitted by `submitter`, assigned to `reviewer`. */
async function platformVersion(tenantCtx: Seed, submitter: string, reviewer: string, a: ReturnType<typeof archive>): Promise<string> {
  const id = randomUUID();
  await app.withTenant(tenantCtx.tenantId, async (tx) => {
    const e = (await tx.query<{ entry_id: string }>('select entry_id from platform_market_ensure_entry($1, $2)', [submitter, { packageName: a.packages[0]!.name, title: '平台插件（合成）' }])).rows[0]!.entry_id;
    await tx.query('select platform_market_import_version($1, $2, $3, $4, $5, $6)', [submitter, e, id, a.sha, a.bytes.length, reviewer]);
    await tx.query('select platform_market_put_chunk($1, $2, 0, $3)', [submitter, a.sha, a.bytes]);
    await tx.query('select platform_intake_finish($1, $2, null, $3)', [id, 'pending-review', { version: '1.0.0', packages: a.packages, kernelVersions: ['0.2.2-rc.1'], referenceRows: { '0.2.2-rc.1': { authoring: [] } } }]);
  });
  return id;
}
/** An authoring instance of `memberId` on `host` with a preparing record listing `shas` (and optionally a trial row). */
async function authoringPreparing(seed: Seed, memberId: string, host: string, shas: Buffer[], trial?: { platformVersionId: string; sha: Buffer; name: string }): Promise<ViewContext> {
  const id = `ps-${randomUUID().slice(0, 12)}`;
  await app.withTenant(seed.tenantId, (tx) => tx.query("update kernel_instances set status = 'stopped' where instance_class = 'authoring' and member_id = $1 and space_id = $2 and status in ('starting', 'ready', 'draining')", [memberId, seed.spaceId]));
  await app.withTenant(seed.tenantId, (tx) => tx.query(`insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, composition_hash, status, capability_policy)
    values ($1, $2, 'ak', 'v', 'd', 'http://h', 'authoring', $3, $4, $5, $6, 'ready', 'authoring')`, [id, seed.tenantId, host, memberId, seed.spaceId, createHash('sha256').update(id).digest()]));
  if (trial !== undefined) {
    await app.withTenant(seed.tenantId, async (tx) => {
      await tx.query("select set_config('app.member_id', $1, true)", [memberId]);
      await tx.query("insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, platform_version_id, root_name, archive_sha256) values ($1, $2, $3, $4, $5, 'review', $6, $7, $8)",
        [randomUUID(), seed.tenantId, memberId, seed.spaceId, id, trial.platformVersionId, trial.name, trial.sha]);
    });
  }
  await app.withTenant(seed.tenantId, async (tx) => {
    const pid = randomUUID();
    await tx.query(`insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins, review_tainted)
      values ($1, $2, $3, 1, 1, '0.2.2-rc.1', 'authoring', $4, $5, true)`, [pid, seed.tenantId, id, createHash('sha256').update(pid).digest(), JSON.stringify(shas.map((s) => ({ sha256: s.toString('hex'), origin: 'review' })))]);
  });
  return { tenantId: seed.tenantId, instanceId: id, hostId: host, generation: 1 };
}

describe('REQ-PLG-004 平台待审归档的包源视图（规格 049 AC3）', () => {
  let reviewer: string;
  let submitter: string;
  let a: ReturnType<typeof archive>;
  let versionId: string;
  beforeAll(async () => {
    reviewer = await platformAdmin(A);
    submitter = await platformAdmin(B);
    a = archive(`ps-pr-${tag}`);
    versionId = await platformVersion(B, submitter, reviewer, a);
    await app.withTenant(A.tenantId, (tx) => tx.query('select tenant_platform_review_trial_grant($1, $2)', [reviewer, A.admin1]));
  });

  it('REQ-PLG-004 待审平台归档只经审核人本人创作实例的准备视图提供', async () => {
    const ctx = await authoringPreparing(A, reviewer, HOST_PN, [a.sha], { platformVersionId: versionId, sha: a.sha, name: a.packages[0]!.name });
    const hex = a.sha.toString('hex');
    expect(await store.visibleTo(ctx, hex)).toBe(true);
    const bytes = await store.packageFile(ctx, hex, a.packages[0]!.name, '1.0.0');
    expect(integrityOf(bytes!)).toBe(a.packages[0]!.integrity);
    // consent removed: refused at once
    await app.withTenant(A.tenantId, (tx) => tx.query('select tenant_platform_review_trial_revoke($1, $2)', [reviewer, A.admin1]));
    try {
      expect(await store.visibleTo(ctx, hex)).toBe(false);
      expect(await store.packageFile(ctx, hex, a.packages[0]!.name, '1.0.0')).toBeUndefined();
    } finally {
      await app.withTenant(A.tenantId, (tx) => tx.query('select tenant_platform_review_trial_grant($1, $2)', [reviewer, A.admin1]));
    }
  });

  it('REQ-PLG-004 待审平台归档不在作者视图、个人实例、同租户他人与他租户实例的视图中', async () => {
    const hex = a.sha.toString('hex');
    // the reviewer's own authoring instance, author view (vk: author)
    const own = await authoringPreparing(A, reviewer, HOST_PN, [a.sha], { platformVersionId: versionId, sha: a.sha, name: a.packages[0]!.name });
    const author = new AuthorArchiveStore(new PgPkgArchiveSource(pkgsrc));
    const authz = await author.authorise(own.instanceId, HOST_PN);
    expect(authz?.memberId).toBe(reviewer);
    expect(await author.packages({ tenantId: A.tenantId, instanceId: own.instanceId, hostId: HOST_PN }, a.packages[0]!.name)).toEqual([]);
    expect(await author.packageFile({ tenantId: A.tenantId, instanceId: own.instanceId, hostId: HOST_PN }, hex, { offset: 0, length: 16 })).toBeUndefined();
    // a personal instance listing the hash in its preparation record
    const personal = await preparing(A, [a.sha]);
    expect(await store.visibleTo(personal, hex)).toBe(false);
    expect(await store.packageFile(personal, hex, a.packages[0]!.name, '1.0.0')).toBeUndefined();
    // another member of A with a forged view claim (record lists the hash, no trial row of theirs)
    const other = await authoringPreparing(A, A.memberId, HOST_PN, [a.sha]);
    expect(await store.visibleTo(other, hex)).toBe(false);
    expect(await store.packageFile(other, hex, a.packages[0]!.name, '1.0.0')).toBeUndefined();
    // a member of B (the submitter's tenant), forged claim
    const theirs = await authoringPreparing(B, B.memberId, HOST_PNB, [a.sha]);
    expect(await store.visibleTo(theirs, hex)).toBe(false);
    expect(await store.packageFile(theirs, hex, a.packages[0]!.name, '1.0.0')).toBeUndefined();
  });

  it('REQ-PLG-004 待审平台归档不在审核人本人的个人实例与另一空间中无试用行的创作实例的视图中（安全审查 L6）', async () => {
    const hex = a.sha.toString('hex');
    // the reviewer's own personal instance listing the hash
    const pid = `ps-${randomUUID().slice(0, 12)}`;
    await app.withTenant(A.tenantId, async (tx) => {
      await tx.query("update kernel_instances set status = 'stopped' where instance_class = 'personal' and member_id = $1 and space_id = $2 and purpose = 'clinical' and status in ('starting', 'ready', 'draining')", [reviewer, A.spaceId]);
      await tx.query(`insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, purpose, composition_hash, status, capability_policy)
        values ($1, $2, 'pk', 'v', 'd', 'http://h', 'personal', $3, $4, $5, 'clinical', $6, 'ready', 'personal')`, [pid, A.tenantId, HOST, reviewer, A.spaceId, createHash('sha256').update(pid).digest()]);
      const prep = randomUUID();
      await tx.query(`insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins)
        values ($1, $2, $3, 1, 1, '0.2.2-rc.1', 'personal', $4, $5)`, [prep, A.tenantId, pid, createHash('sha256').update(prep).digest(), JSON.stringify([{ sha256: hex, name: 'n', version: '1.0.0', executable: false }])]);
    });
    const personalCtx = { tenantId: A.tenantId, instanceId: pid, hostId: HOST, generation: 1 };
    expect(await store.visibleTo(personalCtx, hex)).toBe(false);
    expect(await store.packageFile(personalCtx, hex, a.packages[0]!.name, '1.0.0')).toBeUndefined();
    // the reviewer's own authoring instance in a second space, without a trial row there (the row of the first space does not count)
    await authoringPreparing(A, reviewer, HOST_PN, [a.sha], { platformVersionId: versionId, sha: a.sha, name: a.packages[0]!.name });
    const space2 = randomUUID();
    await owner.withOwner(async (tx) => {
      await tx.query("insert into spaces (id, tenant_id, name) values ($1, $2, 'synthetic-2')", [space2, A.tenantId]);
      await tx.query("insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, '{member}')", [A.tenantId, space2, reviewer]);
    });
    const aid = `ps-${randomUUID().slice(0, 12)}`;
    await app.withTenant(A.tenantId, async (tx) => {
      await tx.query(`insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, composition_hash, status, capability_policy)
        values ($1, $2, 'ak', 'v', 'd', 'http://h', 'authoring', $3, $4, $5, $6, 'ready', 'authoring')`, [aid, A.tenantId, HOST_PN, reviewer, space2, createHash('sha256').update(aid).digest()]);
      const prep = randomUUID();
      await tx.query(`insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins, review_tainted)
        values ($1, $2, $3, 1, 1, '0.2.2-rc.1', 'authoring', $4, $5, true)`, [prep, A.tenantId, aid, createHash('sha256').update(prep).digest(), JSON.stringify([{ sha256: hex, origin: 'review' }])]);
    });
    const secondCtx = { tenantId: A.tenantId, instanceId: aid, hostId: HOST_PN, generation: 1 };
    expect(await store.visibleTo(secondCtx, hex)).toBe(false);
    expect(await store.packageFile(secondCtx, hex, a.packages[0]!.name, '1.0.0')).toBeUndefined();
  });

  it('REQ-KER-011 租户版本审核试用与个人实例准备路径不变', async () => {
    const pub = archive(`ps-k-${tag}`);
    await version(A, 'published', pub);
    const ctx = await preparing(A, [pub.sha]);
    expect(await store.visibleTo(ctx, pub.sha.toString('hex'))).toBe(true);
    // a tenant review item of admin2 (assigned reviewer) through their authoring instance
    const pending = archive(`ps-kr-${tag}`);
    const vid = await version(A, 'pending-review', pending);
    const id = `ps-${randomUUID().slice(0, 12)}`;
    await app.withTenant(A.tenantId, (tx) => tx.query(`insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, composition_hash, status, capability_policy)
      values ($1, $2, 'ak', 'v', 'd', 'http://h', 'authoring', $3, $4, $5, $6, 'ready', 'authoring')`, [id, A.tenantId, HOST_PN, A.admin2, A.spaceId, createHash('sha256').update(id).digest()]));
    await app.withTenant(A.tenantId, async (tx) => {
      await tx.query("select set_config('app.member_id', $1, true)", [A.admin2]);
      await tx.query("insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, version_id, root_name, archive_sha256) values ($1, $2, $3, $4, $5, 'review', $6, $7, $8)", [randomUUID(), A.tenantId, A.admin2, A.spaceId, id, vid, pending.packages[0]!.name, pending.sha]);
      const pid = randomUUID();
      await tx.query(`insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins, review_tainted)
        values ($1, $2, $3, 1, 1, '0.2.2-rc.1', 'authoring', $4, $5, true)`, [pid, A.tenantId, id, createHash('sha256').update(pid).digest(), JSON.stringify([{ sha256: pending.sha.toString('hex'), origin: 'review' }])]);
    });
    expect(await store.visibleTo({ tenantId: A.tenantId, instanceId: id, hostId: HOST_PN, generation: 1 }, pending.sha.toString('hex'))).toBe(true);
  });
});
