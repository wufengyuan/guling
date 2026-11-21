// Spec 049 (migration 0030): platform review trials — the per-member consent list (grant / revoke), the platform branch of the
// trial row guard and of `authoring_trial_admissible` (package source and start admissibility), `platform_market_trial_ref`,
// `platform_market_review_mounted`, `market_platform_exemption_shas`, the draft / version taint flags and the role grants.
// Synthetic data only.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate, PgDraftRepository, type Tx } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';
import { effectivePrivileges } from './privileges.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const pkgsrc = new Database(localDbConfig('guling_pkgsrc'));
const tag = randomUUID().slice(0, 6);
const hostA = `prt-${tag}-a`;
const hostB = `prt-${tag}-b`;
const hostP = `prt-${tag}-p`;
const hash32 = (s: string) => createHash('sha256').update(s).digest();
const iid = () => `prt-${randomUUID().slice(0, 12)}`;
const integrity = (s: string) => `sha512-${createHash('sha512').update(s).digest('base64')}`;
const KERNEL = '0.2.2-rc.1';

type S = Seed & { admin: string; plain: string };
let A: S;
let B: S;
/** Reviewer R (platform admin, ordinary member of A's space), second platform admin R2 (A), submitter P (B). */
let R: string;
let R2: string;
let P: string;

async function member(seed: Seed, o: { tenantAdmin?: boolean; platformAdmin?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await owner.withOwner(async (tx) => {
    await tx.query('insert into members (id, tenant_id, login, display_name, tenant_roles, platform_admin) values ($1, $2, $3, $4, $5, $6)',
      [id, seed.tenantId, `m${id.slice(0, 8)}`, '成员（合成）', o.tenantAdmin ? ['tenant_admin'] : [], o.platformAdmin ?? false]);
    await tx.query("insert into space_members (tenant_id, space_id, member_id, roles) values ($1, $2, $3, '{member}')", [seed.tenantId, seed.spaceId, id]);
  });
  return id;
}
const pin = (seed: Seed, host: string, cls: 'personal' | 'personal-nonprod') =>
  app.withTenant(seed.tenantId, (tx) => tx.query('select runtime_host_pin($1, $2, $3, $4, $5, $6)', [host, seed.tenantId, cls, '-----BEGIN PUBLIC KEY-----\nsynthetic\n-----END PUBLIC KEY-----', `kid${randomUUID().slice(0, 8)}`, `sup-${host}`]));
const asMember = <T>(seed: Seed, memberId: string | null, fn: (tx: Tx) => Promise<T>) =>
  app.withTenant(seed.tenantId, async (tx) => {
    if (memberId !== null) await tx.query("select set_config('app.member_id', $1, true)", [memberId]);
    return fn(tx);
  });
const grant = (seed: S, memberId: string, actor = seed.admin) => app.withTenant(seed.tenantId, async (tx) => (await tx.query<{ ok: boolean }>('select tenant_platform_review_trial_grant($1, $2) as ok', [memberId, actor])).rows[0]!.ok);
const revoke = (seed: S, memberId: string, actor = seed.admin) => app.withTenant(seed.tenantId, async (tx) => (await tx.query<{ ok: boolean }>('select tenant_platform_review_trial_revoke($1, $2) as ok', [memberId, actor])).rows[0]!.ok);
const consentList = async (seed: Seed) => (await owner.withOwner((tx) => tx.query<{ l: string[] }>('select platform_review_trial_members l from tenants where id = $1', [seed.tenantId]))).rows[0]!.l;

/** A pending-review platform version (submitter P, reviewer `reviewer`), with authoring reference rows for KERNEL. */
async function pver(o: { reviewer?: string; packages?: unknown[]; kind?: 'dsh' } = {}): Promise<{ id: string; sha: Buffer; hex: string; entryId: string; name: string; packages: { name: string; version: string; integrity: string }[] }> {
  const name = `@guling-prt/p-${randomUUID().slice(0, 6)}`;
  const id = randomUUID();
  const sha = randomBytes(32);
  const packages = (o.packages ?? [{ name, version: '1.0.0', integrity: integrity(`${name}@1`), file: 'p-1.0.0.tgz', offset: 0, length: 4, hasInstallScript: false }]) as { name: string; version: string; integrity: string }[];
  const entryId = await app.withTenant(B.tenantId, async (tx) => {
    const e = (await tx.query<{ entry_id: string }>('select entry_id from platform_market_ensure_entry($1, $2)', [P, { packageName: name, title: '平台插件（合成）' }])).rows[0]!.entry_id;
    await tx.query('select platform_market_import_version($1, $2, $3, $4, 10, $5)', [P, e, id, sha, o.reviewer ?? R]);
    await tx.query('select platform_market_put_chunk($1, $2, 0, $3)', [P, sha, Buffer.from('platform-chunk')]);
    await tx.query('select platform_intake_finish($1, $2, null, $3)', [id, 'pending-review', { version: '1.0.0', packages, kernelVersions: [KERNEL], referenceRows: { [KERNEL]: { authoring: [], personal: [] } } }]);
    return e;
  });
  return { id, sha, hex: sha.toString('hex'), entryId, name, packages };
}

async function authoringInstance(seed: Seed, memberId: string, host = hostA): Promise<string> {
  const id = iid();
  await app.withTenant(seed.tenantId, (tx) => tx.query("update kernel_instances set status = 'stopped' where instance_class = 'authoring' and member_id = $1 and space_id = $2 and status in ('starting', 'ready', 'draining')", [memberId, seed.spaceId]));
  await app.withTenant(seed.tenantId, (tx) => tx.query(
    `insert into kernel_instances (id, tenant_id, route_key, kernel_version, dialect, host, instance_class, host_id, member_id, space_id, composition_hash, status, capability_policy)
     values ($1, $2, 'ak', $6, 'd', 'http://h', 'authoring', $3, $4, $5, $7, 'ready', 'authoring')`, [id, seed.tenantId, host, memberId, seed.spaceId, KERNEL, hash32(id)]));
  return id;
}

const addTrial = (seed: Seed, memberId: string, instanceId: string, v: { id: string; sha: Buffer; name: string }, o: { sha?: Buffer; versionId?: string | null } = {}) =>
  asMember(seed, memberId, async (tx) => {
    const id = randomUUID();
    await tx.query("insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, version_id, platform_version_id, root_name, archive_sha256) values ($1, $2, $3, $4, $5, 'review', $6, $7, $8, $9)",
      [id, seed.tenantId, memberId, seed.spaceId, instanceId, o.versionId ?? null, v.id, v.name, o.sha ?? v.sha]);
    return id;
  });

async function prep(seed: Seed, instanceId: string, plugins: unknown[], outcome: 'preparing' | 'ok'): Promise<number> {
  const g = Math.floor(Math.random() * 100000) + 10;
  await app.withTenant(seed.tenantId, async (tx) => {
    const id = randomUUID();
    await tx.query(
      `insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins, review_tainted)
       values ($1, $2, $3, $4, 1, $5, 'authoring', $6, $7, true)`, [id, seed.tenantId, instanceId, g, KERNEL, hash32(id), JSON.stringify(plugins)]);
    if (outcome === 'ok') {
      await tx.query("update profile_preparations set outcome = 'ok', finished_at = now() where id = $1", [id]);
      await tx.query('update kernel_instances set profile_generation = $2 where id = $1', [instanceId, g]);
    }
  });
  return g;
}

/** Every reading path of a platform review item, for the instance's preparing and mounted generations. */
async function paths(seed: Seed, inst: string, hex: string, gPrep: number, gOk: number, host = hostA) {
  const sha = Buffer.from(hex, 'hex');
  const admissible = (await owner.withOwner((tx) => tx.query<{ ok: boolean }>('select authoring_trial_admissible($1, $2, $3) as ok', [seed.tenantId, inst, sha]))).rows[0]!.ok;
  const index = (await pkgsrc.withPlatform((tx) => tx.query<{ visible: boolean }>('select * from pkgsrc_archive_index($1, $2, $3, $4)', [inst, host, gPrep, hex]))).rows[0]?.visible ?? false;
  const chunk = (await pkgsrc.withPlatform((tx) => tx.query('select * from pkgsrc_archive_chunk($1, $2, $3, $4, 0)', [inst, host, gPrep, hex]))).rowCount;
  const start = (await app.withTenant(seed.tenantId, (tx) => tx.query<{ ok: boolean }>('select market_generation_admissible($1, $2) as ok', [inst, gOk]))).rows[0]!.ok;
  return { admissible, index, chunk, start };
}

/** R's authoring instance in A with a trial row for a fresh version and both generations recorded. */
async function scenario(o: { reviewer?: string } = {}) {
  const v = await pver(o);
  const inst = await authoringInstance(A, R);
  const trialId = await addTrial(A, R, inst, v);
  const item = [{ sha256: v.hex, origin: 'review', trialId }];
  const gOk = await prep(A, inst, item, 'ok');
  const gPrep = await prep(A, inst, item, 'preparing');
  return { v, inst, trialId, gOk, gPrep, check: () => paths(A, inst, v.hex, gPrep, gOk) };
}
const ALL_TRUE = { admissible: true, index: true, chunk: 1, start: true };
const ALL_FALSE = { admissible: false, index: false, chunk: 0, start: false };

beforeAll(async () => {
  await migrate(owner);
  const a = await seedTenant(owner, 'prta');
  const b = await seedTenant(owner, 'prtb');
  A = { ...a, admin: '', plain: '' };
  B = { ...b, admin: '', plain: '' };
  for (const s of [A, B]) {
    s.admin = await member(s, { tenantAdmin: true });
    s.plain = await member(s);
  }
  R = await member(A, { platformAdmin: true });
  R2 = await member(A, { platformAdmin: true });
  P = await member(B, { platformAdmin: true });
  await pin(A, hostA, 'personal-nonprod');
  await pin(A, hostP, 'personal');
  await pin(B, hostB, 'personal-nonprod');
});
afterAll(async () => {
  await owner.withOwner((tx) => tx.query("update members set platform_admin = true, status = 'active' where id = any($1)", [[R, R2, P]]));
  await owner.withOwner((tx) => tx.query('delete from runtime_host_pins where host_id = any($1)', [[hostA, hostB, hostP]]));
  await Promise.all([owner.close(), app.close(), pkgsrc.close()]);
});

describe('规格 049 AC1 平台审核试用名单', () => {
  it('REQ-PLG-004 平台审核试用名单缺省为空，只有租户管理员能加入平台管理员且写审计', async () => {
    expect(await consentList(A)).toEqual([]);
    // only the platform flag: refused
    await expect(grant(A, R, R)).rejects.toMatchObject({ code: '42501' });
    // another tenant's admin, or a plain member as actor: refused
    await expect(grant(A, R, B.admin)).rejects.toMatchObject({ code: '42501' });
    await expect(grant(A, R, A.plain)).rejects.toMatchObject({ code: '42501' });
    // the member must be an active platform admin of this tenant
    await expect(grant(A, A.plain, A.admin)).rejects.toMatchObject({ code: '22023' });
    await expect(grant(A, P, A.admin)).rejects.toMatchObject({ code: '22023' });
    const before = await owner.withOwner(async (tx) => Number((await tx.query<{ n: string }>("select count(*) n from audit_events where tenant_id = $1 and type = 'tenant.personal-settings-changed'", [A.tenantId])).rows[0]!.n));
    expect(await grant(A, R)).toBe(true);
    expect(await consentList(A)).toEqual([R]);
    expect(await grant(A, R)).toBe(false);
    const audits = await owner.withOwner((tx) => tx.query<{ actor: string; payload: string }>("select actor, payload from audit_events where tenant_id = $1 and type = 'tenant.personal-settings-changed' order by seq", [A.tenantId]));
    expect(audits.rows.length).toBe(before + 1);
    const last = JSON.parse(audits.rows.at(-1)!.payload) as { before: { platformReviewTrialMembers: string[] }; after: { change: string; op: string; member: string; platformReviewTrialMembers: string[] } };
    expect(audits.rows.at(-1)!.actor).toBe(A.admin);
    expect(last.before.platformReviewTrialMembers).toEqual([]);
    expect(last.after).toMatchObject({ change: 'platform-review-trial-members', op: 'grant', member: R, platformReviewTrialMembers: [R] });
    // the application role cannot write the column directly
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("update tenants set platform_review_trial_members = '{}' where id = $1", [A.tenantId]))).rejects.toThrow(/permission denied/);
    // the audit row fails: the grant does not happen (savepoint inside one owner transaction, everything rolled back)
    await expect(owner.withOwner(async (tx) => {
      await tx.query(`create function prt_fail_${tag}() returns trigger language plpgsql as $$ begin raise exception 'audit down'; end $$`);
      await tx.query(`create trigger prt_fail_${tag} before insert on audit_events for each row when (new.type = 'tenant.personal-settings-changed') execute function prt_fail_${tag}()`);
      await tx.query("select set_config('app.tenant_id', $1, true)", [A.tenantId]);
      await tx.query('savepoint s');
      await expect(tx.query('select tenant_platform_review_trial_grant($1, $2)', [R2, A.admin])).rejects.toThrow(/audit down/);
      await tx.query('rollback to savepoint s');
      const l = (await tx.query<{ l: string[] }>('select platform_review_trial_members l from tenants where id = $1', [A.tenantId])).rows[0]!.l;
      expect(l).toEqual([R]);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
  });

  it('REQ-PLG-004 移出平台审核试用名单立即生效且不写审计（保护性，由 server 在提交后审计）', async () => {
    await grant(A, R2);
    await expect(revoke(A, R2, R2)).rejects.toMatchObject({ code: '42501' });
    const n = async () => owner.withOwner(async (tx) => Number((await tx.query<{ n: string }>('select count(*) n from audit_events where tenant_id = $1', [A.tenantId])).rows[0]!.n));
    const before = await n();
    expect(await revoke(A, R2)).toBe(true);
    expect(await revoke(A, R2)).toBe(false);
    expect(await n()).toBe(before);
    expect(await consentList(A)).not.toContain(R2);
  });
});

describe('规格 049 AC3 包源视图授权与启动前复核', () => {
  it('REQ-PLG-004 待审平台归档只经审核人本人创作实例的准备视图提供', async () => {
    await grant(A, R);
    const s = await scenario();
    expect(await s.check()).toEqual(ALL_TRUE);
    // never in the tenant's market visibility or the author view
    expect((await owner.withOwner((tx) => tx.query<{ v: boolean }>('select market_archive_visible($1, $2) as v', [A.tenantId, s.v.sha]))).rows[0]!.v).toBe(false);
    expect((await owner.withOwner((tx) => tx.query<{ v: boolean }>('select author_archive_visible($1, $2, $3) as v', [A.tenantId, R, s.v.sha]))).rows[0]!.v).toBe(false);
    // another member of A listing the hash in a forged preparation record: nothing
    const other = await authoringInstance(A, A.plain);
    const g = await prep(A, other, [{ sha256: s.v.hex, origin: 'review' }], 'preparing');
    expect((await pkgsrc.withPlatform((tx) => tx.query('select * from pkgsrc_archive_index($1, $2, $3, $4)', [other, hostA, g, s.v.hex]))).rows[0]?.visible ?? false).toBe(false);
    expect((await pkgsrc.withPlatform((tx) => tx.query('select * from pkgsrc_archive_chunk($1, $2, $3, $4, 0)', [other, hostA, g, s.v.hex]))).rowCount).toBe(0);
  });

  const cases: [string, (s: Awaited<ReturnType<typeof scenario>>) => Promise<void>, (() => Promise<void>)?][] = [
    ['批准（所属租户未开放该条目）', async (s) => void (await app.withTenant(B.tenantId, (tx) => tx.query("select * from platform_market_decide($1, $2, 'approve', $3, null)", [R, s.v.id, s.v.sha])))],
    ['退回', async (s) => void (await app.withTenant(B.tenantId, (tx) => tx.query("select * from platform_market_decide($1, $2, 'return', $3, '合成退回意见')", [R, s.v.id, s.v.sha])))],
    ['改派', async (s) => void (await app.withTenant(B.tenantId, (tx) => tx.query('select platform_market_assign_reviewer($1, $2, $3)', [P, s.v.id, R2])))],
    ['全局撤回清单', async (s) => void (await owner.withOwner((tx) => tx.query('insert into revoked_archives (archive_sha256, version_id, revoked_by, reason_sha256) values ($1, $2, $3, $4)', [s.v.sha, s.v.id, P, hash32('r')])))],
    ['所属租户撤回清单', async (s) => {
      const e = randomUUID();
      const tv = randomUUID();
      await app.withTenant(A.tenantId, async (tx) => {
        await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by) values ($1, $2, $3, $4, $5)', [e, A.tenantId, `@guling-prt/t-${e.slice(0, 6)}`, '合成插件', A.admin]);
        await tx.query('insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by) values ($1, $2, $3, $4, 10, $5)', [tv, A.tenantId, e, randomBytes(32), A.admin]);
      });
      await owner.withOwner((tx) => tx.query('insert into tenant_revoked_archives (tenant_id, archive_sha256, version_id, revoked_by) values ($1, $2, $3, $4)', [A.tenantId, s.v.sha, tv, A.admin]));
    }],
    ['平台标志被去掉（直接写库）', async () => void (await owner.withOwner((tx) => tx.query('update members set platform_admin = false where id = $1', [R]))), async () => void (await owner.withOwner((tx) => tx.query('update members set platform_admin = true where id = $1', [R])))],
    ['成员停用', async () => void (await owner.withOwner((tx) => tx.query("update members set status = 'disabled' where id = $1", [R]))), async () => void (await owner.withOwner((tx) => tx.query("update members set status = 'active' where id = $1", [R])))],
    ['移出同意名单', async () => void (await revoke(A, R)), async () => void (await grant(A, R))],
    ['匹配的包决定被撤销', async (s) => void (await owner.withOwner((tx) => tx.query("insert into plugin_package_decisions (id, kind, name, version, integrity, detail, detail_sha256, reason, decided_by, revoked_by, revoked_at) values ($1, 'build-approval', $2, $3, $4, '{}', $5, '合成理由', $6, $6, now())", [randomUUID(), s.v.packages[0]!.name, s.v.packages[0]!.version, s.v.packages[0]!.integrity, hash32(randomUUID()), P])))],
    ['匹配的包决定过期失效', async (s) => void (await owner.withOwner((tx) => tx.query("insert into plugin_package_decisions (id, kind, name, version, integrity, detail, detail_sha256, reason, compensating_control, severity, expires_at, decided_by, decided_at, lapsed_at) values ($1, 'vuln-acceptance', $2, $3, $4, '{}', $5, '合成理由', '合成补偿', 'LOW', now() - interval '1 day', $6, now() - interval '10 days', now())", [randomUUID(), s.v.packages[0]!.name, s.v.packages[0]!.version, s.v.packages[0]!.integrity, hash32(randomUUID()), P])))],
    ['试用行删除', async (s) => void (await asMember(A, R, (tx) => tx.query('delete from authoring_trials where id = $1', [s.trialId])))],
  ];
  it('REQ-PLG-004 审核状态、审核人、平台标志、同意名单、包决定或撤回清单变化后包源与启动前复核立即拒绝', async () => {
    await grant(A, R);
    for (const [label, change, restore] of cases) {
      const s = await scenario();
      expect(await s.check(), label).toEqual(ALL_TRUE);
      await change(s);
      try {
        expect(await s.check(), label).toEqual(ALL_FALSE);
      } finally {
        await restore?.();
      }
    }
  });
});

describe('规格 049 AC2 试用行约束与守卫', () => {
  it('REQ-PLG-004 平台审核行与租户审核行恰有一个引用；守卫拒绝非审核人、非待审、不在名单与杂凑不符', async () => {
    await grant(A, R);
    const v = await pver();
    const inst = await authoringInstance(A, R);
    // neither reference
    await expect(asMember(A, R, (tx) => tx.query("insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, root_name, archive_sha256) values ($1, $2, $3, $4, $5, 'review', 'x', $6)", [randomUUID(), A.tenantId, R, A.spaceId, inst, v.sha]))).rejects.toThrow();
    // a draft row may not carry a platform version
    await expect(asMember(A, R, (tx) => tx.query("insert into authoring_trials (id, tenant_id, member_id, space_id, instance_id, origin, draft_id, platform_version_id, root_name, archive_sha256) values ($1, $2, $3, $4, $5, 'draft', $6, $7, 'x', $8)", [randomUUID(), A.tenantId, R, A.spaceId, inst, randomUUID(), v.id, v.sha]))).rejects.toThrow();
    // hash mismatch
    await expect(addTrial(A, R, inst, v, { sha: randomBytes(32) })).rejects.toThrow(/review-trial-forbidden/);
    // not the reviewer (R2 in the list, but not assigned)
    await grant(A, R2);
    const inst2 = await authoringInstance(A, R2);
    await expect(addTrial(A, R2, inst2, v)).rejects.toThrow(/review-trial-forbidden/);
    // a plain member
    const instPlain = await authoringInstance(A, A.plain);
    await expect(addTrial(A, A.plain, instPlain, v)).rejects.toThrow(/review-trial-forbidden/);
    // not in the list
    await revoke(A, R);
    await expect(addTrial(A, R, inst, v)).rejects.toThrow(/review-trial-forbidden/);
    await grant(A, R);
    // not pending any more
    const returned = await pver();
    await app.withTenant(B.tenantId, (tx) => tx.query("select * from platform_market_decide($1, $2, 'return', $3, '合成退回意见')", [R, returned.id, returned.sha]));
    await expect(addTrial(A, R, inst, returned)).rejects.toThrow(/review-trial-forbidden/);
    // admissible: accepted, and other members cannot see the row
    const trialId = await addTrial(A, R, inst, v);
    expect((await asMember(A, A.plain, (tx) => tx.query('select 1 from authoring_trials where id = $1', [trialId]))).rowCount).toBe(0);
    expect((await asMember(A, R, (tx) => tx.query<{ p: string }>('select platform_version_id p from authoring_trials where id = $1', [trialId]))).rows[0]!.p).toBe(v.id);
    await revoke(A, R2);
  });

  it('REQ-PLG-004 守卫与并发的改派在 for share 下串行', async () => {
    await grant(A, R);
    const v = await pver();
    const inst = await authoringInstance(A, R);
    let insert: Promise<unknown> | undefined;
    await owner.withOwner(async (tx) => {
      await tx.query('select 1 from platform_plugin_versions where id = $1 for update', [v.id]);
      insert = addTrial(A, R, inst, v);
      insert.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
      await tx.query('update platform_plugin_versions set reviewer_id = $2 where id = $1', [v.id, R2]);
    });
    await expect(insert!).rejects.toThrow(/review-trial-forbidden/);
  });
});

describe('规格 049 组合与对账的系统函数', () => {
  it('REQ-PLG-005 platform_market_trial_ref 只对本租户、本实例、完整可试用的平台审核行返回内容', async () => {
    await grant(A, R);
    const s = await scenario();
    const ref = (seed: Seed, inst: string, trial: string) => app.withTenant(seed.tenantId, (tx) => tx.query<{ archive_sha256: Buffer; root_name: string; kind: string }>('select * from platform_market_trial_ref($1, $2)', [inst, trial]));
    const r = await ref(A, s.inst, s.trialId);
    expect(r.rows[0]?.archive_sha256.toString('hex')).toBe(s.v.hex);
    expect(r.rows[0]?.kind).toBe('dsh');
    expect((await ref(B, s.inst, s.trialId)).rowCount).toBe(0);
    expect((await ref(A, A.instanceId, s.trialId)).rowCount).toBe(0);
    await expect(app.withPlatform((tx) => tx.query('select * from platform_market_trial_ref($1, $2)', [s.inst, s.trialId]))).rejects.toMatchObject({ code: '42501' });
    await revoke(A, R);
    expect((await ref(A, s.inst, s.trialId)).rowCount).toBe(0);
    await grant(A, R);
    await owner.withOwner((tx) => tx.query('update members set platform_admin = false where id = $1', [R]));
    try {
      expect((await ref(A, s.inst, s.trialId)).rowCount).toBe(0);
    } finally {
      await owner.withOwner((tx) => tx.query('update members set platform_admin = true where id = $1', [R]));
    }
    expect((await ref(A, s.inst, s.trialId)).rowCount).toBe(1);
  });

  it('REQ-PLG-004 platform_market_review_mounted 从准备记录找出挂载与正在准备的代并按原因分类', async () => {
    await grant(A, R);
    const mounted = async (insts: string[]) => (await app.withPlatform((tx) => tx.query<{ instance_id: string; reason: string }>('select * from platform_market_review_mounted()'))).rows.filter((x) => insts.includes(x.instance_id));
    // mounted generation only
    const v1 = await pver();
    const i1 = await authoringInstance(A, R);
    const t1 = await addTrial(A, R, i1, v1);
    await prep(A, i1, [{ sha256: v1.hex, origin: 'review', trialId: t1 }], 'ok');
    expect(await mounted([i1])).toEqual([]);
    await revoke(A, R);
    expect((await mounted([i1])).map((x) => x.reason)).toEqual(['consent']);
    await grant(A, R);
    // the trial row is gone: still found from the record
    await asMember(A, R, (tx) => tx.query('delete from authoring_trials where id = $1', [t1]));
    await owner.withOwner((tx) => tx.query('update members set platform_admin = false where id = $1', [R]));
    try {
      expect((await mounted([i1])).map((x) => x.reason)).toEqual(['role']);
    } finally {
      await owner.withOwner((tx) => tx.query('update members set platform_admin = true where id = $1', [R]));
    }
    // an ongoing preparation (a new instance of R replaces i1)
    const v2 = await pver();
    const i2 = await authoringInstance(A, R);
    await addTrial(A, R, i2, v2);
    await prep(A, i2, [{ sha256: v2.hex, origin: 'review' }], 'preparing');
    expect(await mounted([i2])).toEqual([]);
    await app.withTenant(B.tenantId, (tx) => tx.query('select platform_market_assign_reviewer($1, $2, $3)', [P, v2.id, R2]));
    expect((await mounted([i2])).map((x) => x.reason)).toEqual(['review']);
    // stopped instances and installed (non-review) items are not listed
    await app.withTenant(A.tenantId, (tx) => tx.query("update kernel_instances set status = 'stopped' where id = $1", [i2]));
    expect(await mounted([i2])).toEqual([]);
    // security review L3: a member who never held a platform trial row and is no platform admin (a forged record listing the
    // platform hash as a review item) is never stopped for "role" or "consent" — only `review` (restart)
    const v3 = await pver();
    const plainInst = await authoringInstance(A, A.plain);
    await prep(A, plainInst, [{ sha256: v3.hex, origin: 'review' }], 'ok');
    expect((await mounted([plainInst])).map((x) => x.reason)).toEqual(['review']);
  });

  it('REQ-PLG-005 重建豁免的市场事实包含任何状态的平台版本与审核试用行的杂凑', async () => {
    await grant(A, R);
    const s = await scenario();
    const returned = await pver();
    await app.withTenant(B.tenantId, (tx) => tx.query("select * from platform_market_decide($1, $2, 'return', $3, '合成退回意见')", [R, returned.id, returned.sha]));
    const unknown = randomBytes(32);
    const facts = async (seed: Seed, shas: Buffer[]) => new Set((await app.withTenant(seed.tenantId, (tx) => tx.query<{ s: Buffer }>('select s from market_platform_exemption_shas($1::bytea[]) s', [shas]))).rows.map((r) => r.s.toString('hex')));
    const a = await facts(A, [s.v.sha, returned.sha, unknown]);
    expect(a).toEqual(new Set([s.v.hex, returned.hex]));
    // another tenant: platform versions are global, A's trial rows are not B's
    const b = await facts(B, [s.v.sha, unknown]);
    expect(b).toEqual(new Set([s.v.hex]));
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('select market_platform_exemption_shas($1::bytea[])', [Array.from({ length: 2001 }, () => unknown)]))).rejects.toMatchObject({ code: '22023' });
    await expect(app.withPlatform((tx) => tx.query('select market_platform_exemption_shas($1::bytea[])', [[unknown]]))).rejects.toMatchObject({ code: '42501' });
  });
});

describe('规格 049 AC4 污染标记', () => {
  it('REQ-PLG-005 草稿的审核污染标记不可修改；上传版本不能带污染标记；创作版本不能去掉草稿的污染标记', async () => {
    const inst = await authoringInstance(A, A.admin);
    const id = randomUUID();
    await asMember(A, A.admin, (tx) => tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path, review_tainted) values ($1, $2, $3, $4, $5, 'submit', 'plugins/x', true)", [id, A.tenantId, A.admin, A.spaceId, inst]));
    await expect(asMember(A, A.admin, (tx) => tx.query('update authoring_drafts set review_tainted = false where id = $1', [id]))).rejects.toThrow(/permission denied/);
    await expect(owner.withOwner((tx) => tx.query('update authoring_drafts set review_tainted = false where id = $1', [id]))).rejects.toThrow(/immutable/);
    const e = randomUUID();
    const name = `@guling-prt/a-${e.slice(0, 6)}`;
    await expect(app.withTenant(A.tenantId, async (tx) => {
      await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by) values ($1, $2, $3, $4, $5)', [e, A.tenantId, name, '合成插件', A.admin]);
      await tx.query('insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, source_review_tainted) values ($1, $2, $3, $4, 10, $5, true)', [randomUUID(), A.tenantId, e, randomBytes(32), A.admin]);
    })).rejects.toThrow(/source_review_tainted/);
    await expect(asMember(A, A.admin, async (tx) => {
      await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, author_member_id) values ($1, $2, $3, $4, $5, $5)', [e, A.tenantId, name, '合成插件', A.admin]);
      await tx.query("insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, origin, source_draft_id) values ($1, $2, $3, $4, 10, $5, 'authoring', $6)", [randomUUID(), A.tenantId, e, randomBytes(32), A.admin, id]);
    })).rejects.toThrow(/version origin invalid/);
    await asMember(A, A.admin, async (tx) => {
      await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, author_member_id) values ($1, $2, $3, $4, $5, $5)', [e, A.tenantId, name, '合成插件', A.admin]);
      await tx.query("insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, origin, source_draft_id, source_review_tainted) values ($1, $2, $3, $4, 10, $5, 'authoring', $6, true)", [randomUUID(), A.tenantId, e, randomBytes(32), A.admin, id]);
    });
  });
});

const reviewTrialCall = (seed: Seed, actor: string, version: string) => app.withTenant(seed.tenantId, (tx) => tx.query<{ admissible: boolean; allowed: boolean; root_name: string | null; archive_sha256: Buffer | null; authoring_kernels: string[] | null; build_required: boolean | null; conflicts: string[] | null }>('select * from platform_market_review_trial($1, $2)', [actor, version]));
describe('规格 049 授权', () => {
  it('NFR-SEC-008 平台表仍无表权限；包源可执行函数不变；新函数固定 search_path 且不对 public 开放', async () => {
    const appPrivs = await effectivePrivileges(owner, 'guling_app');
    expect([...appPrivs].filter((p) => /:(platform_plugin_versions|plugin_package_decisions)\b/.test(p))).toEqual([]);
    expect(appPrivs.has('update:tenants.platform_review_trial_members')).toBe(false);
    expect(appPrivs.has('select:market_versions.source_review_tainted')).toBe(true);
    expect(appPrivs.has('update:authoring_drafts.review_tainted')).toBe(false);
    for (const f of ['tenant_platform_review_trial_grant', 'tenant_platform_review_trial_revoke', 'platform_market_review_trial', 'platform_market_trial_ref', 'platform_market_review_mounted', 'market_platform_exemption_shas']) expect(appPrivs.has(`execute:${f}`), f).toBe(true);
    for (const f of ['platform_review_trial_admissible_internal', 'platform_review_trial_base_internal', 'authoring_trial_admissible']) expect(appPrivs.has(`execute:${f}`), f).toBe(false);
    const privs = [...(await effectivePrivileges(owner, 'guling_pkgsrc'))].toSorted();
    expect(privs).toEqual(['execute:auth_pkg_author', 'execute:auth_pkg_instance', 'execute:auth_stamp_host', 'execute:pkgsrc_archive_chunk', 'execute:pkgsrc_archive_index', 'execute:pkgsrc_author_chunk', 'execute:pkgsrc_author_versions']);
    const fns = ['tenant_platform_review_trial_grant', 'tenant_platform_review_trial_revoke', 'platform_review_trial_base_internal', 'platform_review_trial_admissible_internal', 'authoring_trial_admissible',
      'authoring_trials_guard', 'authoring_drafts_state_guard', 'market_versions_origin_guard', 'platform_market_review_trial', 'platform_market_trial_ref', 'platform_market_review_mounted', 'market_platform_exemption_shas', 'authoring_system_trials'];
    const cfg = await owner.withOwner((tx) => tx.query<{ proname: string; proconfig: string[] | null; pub: boolean }>(
      "select proname, proconfig, has_function_privilege('public', p.oid, 'EXECUTE') as pub from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and proname = any($1)", [fns]));
    expect(new Set(cfg.rows.map((r) => r.proname))).toEqual(new Set(fns));
    for (const r of cfg.rows) {
      expect(r.proconfig, r.proname).toContain('search_path=pg_catalog, public, pg_temp');
      expect(r.pub, r.proname).toBe(false);
    }
  });

  it('REQ-PLG-004 platform_market_review_trial：非本租户平台管理员 42501；不可试用时内容列为空', async () => {
    await grant(A, R);
    const v = await pver();
    await expect(reviewTrialCall(A, A.plain, v.id)).rejects.toMatchObject({ code: '42501' });
    // a platform admin of another tenant, in A's context
    await expect(reviewTrialCall(A, P, v.id)).rejects.toMatchObject({ code: '42501' });
    const ok = (await reviewTrialCall(A, R, v.id)).rows[0]!;
    expect(ok).toMatchObject({ admissible: true, allowed: true, root_name: v.name, authoring_kernels: [KERNEL], build_required: false, conflicts: [] });
    for (const id of [randomUUID(), v.id]) {
      const r = (await reviewTrialCall(A, R2, id)).rows[0]!;
      expect(r).toEqual({ admissible: false, allowed: false, entry_id: null, root_name: null, version: null, archive_sha256: null, kernel_versions: null, authoring_kernels: null, build_required: null, conflicts: null });
    }
    await revoke(A, R);
    expect((await reviewTrialCall(A, R, v.id)).rows[0]).toMatchObject({ admissible: true, allowed: false });
  });
});

const taintOf = async (id: string) => (await owner.withOwner((tx) => tx.query<{ t: boolean }>('select review_tainted t from authoring_drafts where id = $1', [id]))).rows[0]!.t;
describe('规格 049 安全审查 M1、L2 污染的持久化与晋升', () => {
  it('REQ-PLG-005 平台审核项离开并重建后打包的草稿仍带污染标记，直到重置工作区', async () => {
    const drafts = new PgDraftRepository(app);
    const inst = await authoringInstance(A, A.admin);
    const tainted = async () => (await owner.withOwner((tx) => tx.query<{ t: boolean }>('select workspace_review_tainted t from kernel_instances where id = $1', [inst]))).rows[0]!.t;
    const draft = async () => {
      const id = randomUUID();
      await drafts.insert({ id, tenantId: A.tenantId, memberId: A.admin, spaceId: A.spaceId, instanceId: inst, purpose: 'trial', sourcePath: 'plugins/x' });
      return (await drafts.get(A.tenantId, A.admin, id)) as unknown as { id: string } & Record<string, unknown>;
    };
    expect(await tainted()).toBe(false);
    expect(await taintOf((await draft()).id)).toBe(false);
    // a tainted generation is recorded: the instance's flag is set in the same transaction
    const v = await pver();
    await prep(A, inst, [{ sha256: v.hex, origin: 'review' }], 'ok');
    expect(await tainted()).toBe(true);
    // the item left and the instance was rebuilt: the mounted generation is clean, the workspace is not
    const clean = randomUUID();
    const g = Math.floor(Math.random() * 100000) + 200000;
    await app.withTenant(A.tenantId, async (tx) => {
      await tx.query(`insert into profile_preparations (id, tenant_id, instance_id, generation, attempt, kernel_version, capability_policy, composition_hash, plugins, review_tainted, rebuilt, rebuild_reason)
        values ($1, $2, $3, $4, 1, $5, 'authoring', $6, '[]', false, true, 'executable-left')`, [clean, A.tenantId, inst, g, KERNEL, hash32(clean)]);
      await tx.query("update profile_preparations set outcome = 'ok', finished_at = now() where id = $1", [clean]);
      await tx.query('update kernel_instances set profile_generation = $2 where id = $1', [inst, g]);
    });
    expect(await taintOf((await draft()).id)).toBe(true);
    // the application role cannot clear the flag directly
    await expect(app.withTenant(A.tenantId, (tx) => tx.query('update kernel_instances set workspace_review_tainted = false where id = $1', [inst]))).rejects.toThrow(/workspace-review-taint-sticky/);
    await expect(app.withTenant(A.tenantId, (tx) => tx.query("select workspace_review_taint_clear($1, 'because')", [inst]))).rejects.toMatchObject({ code: '22023' });
    // another tenant's context cannot clear it
    expect((await app.withTenant(B.tenantId, (tx) => tx.query<{ ok: boolean }>("select workspace_review_taint_clear($1, 'workspace-reset') ok", [inst]))).rows[0]!.ok).toBe(false);
    expect(await tainted()).toBe(true);
    // the workspace reset clears it: later drafts are clean
    expect((await app.withTenant(A.tenantId, (tx) => tx.query<{ ok: boolean }>("select workspace_review_taint_clear($1, 'workspace-reset') ok", [inst]))).rows[0]!.ok).toBe(true);
    expect(await taintOf((await draft()).id)).toBe(false);
  });

  it('REQ-PLG-005 晋升审核污染的创作版本时平台审核页显示污染标记', async () => {
    const inst = await authoringInstance(A, A.admin);
    const draftId = randomUUID();
    await asMember(A, A.admin, (tx) => tx.query("insert into authoring_drafts (id, tenant_id, member_id, space_id, instance_id, purpose, source_path, review_tainted) values ($1, $2, $3, $4, $5, 'submit', 'plugins/p', true)", [draftId, A.tenantId, A.admin, A.spaceId, inst]));
    const e = randomUUID();
    const tv = randomUUID();
    const sha = randomBytes(32);
    const name = `@guling-prt/promo-${e.slice(0, 6)}`;
    await asMember(A, A.admin, async (tx) => {
      await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, author_member_id) values ($1, $2, $3, $4, $5, $5)', [e, A.tenantId, name, '合成插件', A.admin]);
      await tx.query("insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, origin, source_draft_id, source_review_tainted) values ($1, $2, $3, $4, 10, $5, 'authoring', $6, true)", [tv, A.tenantId, e, sha, A.admin, draftId]);
      await tx.query('insert into market_archive_chunks (tenant_id, archive_sha256, seq, data) values ($1, $2, 0, $3)', [A.tenantId, sha, Buffer.from('promo')]);
    });
    const reviewer = await member(A, { tenantAdmin: true });
    await owner.withOwner(async (tx) => {
      await tx.query("update market_versions set reviewer_id = $2, state = 'pending-review', version = '1.0.0', packages = '[]' where id = $1", [tv, reviewer]);
      await tx.query("update market_versions set state = 'published', decided_by = $2, decided_at = now(), published_at = now() where id = $1", [tv, reviewer]);
    });
    const pv = randomUUID();
    await app.withTenant(A.tenantId, (tx) => tx.query('select * from market_platform_promote($1, $2, $3, $4)', [reviewer, tv, 'neutral', pv]));
    expect((await owner.withOwner((tx) => tx.query<{ t: boolean }>('select source_review_tainted t from platform_plugin_versions where id = $1', [pv]))).rows[0]!.t).toBe(true);
    expect((await app.withTenant(B.tenantId, (tx) => tx.query<{ source_review_tainted: boolean }>('select source_review_tainted from platform_market_version($1, $2)', [P, pv]))).rows[0]!.source_review_tainted).toBe(true);
    await expect(owner.withOwner((tx) => tx.query('update platform_plugin_versions set source_review_tainted = false where id = $1', [pv]))).rejects.toThrow(/immutable/);
  });
});

