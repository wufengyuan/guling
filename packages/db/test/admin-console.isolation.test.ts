// Spec 045 (migration 0029): the platform package-decision list (definer function, platform admins only, decision-level
// status only for the list, at most 1 001 rows, no direct table privileges), the tightened `market_assign_reviewer` (a
// named reviewer is only a non-submitter tenant admin; a platform admin only through the null fallback branch) and the
// unchanged `platform_intake_decisions`. Synthetic data only.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { acceptanceEffective, detailSha256 } from '@guling/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database, migrate } from '../src/index.ts';
import { localDbConfig } from '../src/local.ts';
import { seedTenant, type Seed } from './envelope-fixtures.ts';

const owner = new Database(localDbConfig());
const app = new Database(localDbConfig('guling_app'));
const integrity = (s: string) => `sha512-${createHash('sha512').update(s).digest('base64')}`;
const pkg = () => `@guling-ac/p-${randomUUID().slice(0, 8)}`;

let A: Seed & { admin1: string; admin2: string };
let B: Seed & { admin1: string; dual: string };
let P: Seed & { p1: string; p2: string };

async function member(seed: Seed, o: { tenantAdmin?: boolean; platformAdmin?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await owner.withOwner((tx) => tx.query('insert into members (id, tenant_id, login, display_name, tenant_roles, platform_admin) values ($1, $2, $3, $4, $5, $6)',
    [id, seed.tenantId, `m${id.slice(0, 8)}`, '成员（合成）', o.tenantAdmin ? ['tenant_admin'] : [], o.platformAdmin ?? false]));
  return id;
}
async function version(seed: Seed, submitter: string, o: { origin?: 'upload' | 'authoring' } = {}): Promise<string> {
  const entryId = randomUUID();
  const id = randomUUID();
  await owner.withOwner(async (tx) => {
    await tx.query("select set_config('app.member_id', $1, true)", [submitter]);
    await tx.query('insert into market_entries (id, tenant_id, package_name, title, created_by, author_member_id) values ($1, $2, $3, $4, $5, $6)', [entryId, seed.tenantId, pkg(), '合成插件', submitter, o.origin === 'authoring' ? submitter : null]);
    await tx.query('insert into market_versions (id, tenant_id, entry_id, archive_sha256, archive_bytes, submitted_by, origin, source_draft_id) values ($1, $2, $3, $4, 10, $5, $6, $7)',
      [id, seed.tenantId, entryId, randomBytes(32), submitter, o.origin ?? 'upload', o.origin === 'authoring' ? randomUUID() : null]);
  });
  return id;
}
const assign = (seed: Seed, actor: string, v: string, reviewer: string | null) =>
  app.withTenant(seed.tenantId, async (tx) => (await tx.query<{ f: boolean }>('select market_assign_reviewer($1, $2, $3) as f', [actor, v, reviewer])).rows[0]!.f);
const reviewerOf = async (seed: Seed, v: string) =>
  (await owner.withOwner((tx) => tx.query<{ reviewer_id: string | null; fallback_review: boolean }>('select reviewer_id, fallback_review from market_versions where tenant_id = $1 and id = $2', [seed.tenantId, v]))).rows[0]!;

beforeAll(async () => {
  await migrate(owner);
  const a = await seedTenant(owner, 'aca');
  const b = await seedTenant(owner, 'acb');
  const p = await seedTenant(owner, 'acp');
  A = { ...a, admin1: '', admin2: '' };
  B = { ...b, admin1: '', dual: '' };
  P = { ...p, p1: '', p2: '' };
  A.admin1 = await member(A, { tenantAdmin: true });
  A.admin2 = await member(A, { tenantAdmin: true });
  B.admin1 = await member(B, { tenantAdmin: true });
  P.p1 = await member(P, { platformAdmin: true });
  P.p2 = await member(P, { platformAdmin: true });
});
afterAll(async () => {
  await owner.withOwner((tx) => tx.query('update members set platform_admin = false where id = any($1)', [[P.p1, P.p2]]));
  await Promise.all([owner.close(), app.close()]);
});

describe('迁移 0029 market_assign_reviewer 收紧（规格 045 决定 7）', () => {
  it('REQ-PLG-004 非 null 的审核人只能是本租户在职、非提交者的租户管理员', async () => {
    const vb = await version(B, B.admin1);
    // A platform admin by member id is refused even when the tenant has no other tenant admin (previously the fallback).
    await expect(assign(B, B.admin1, vb, P.p1)).rejects.toThrow(/reviewer-invalid/);
    // The submitter, a plain member and another tenant's admin are refused.
    await expect(assign(B, B.admin1, vb, B.admin1)).rejects.toThrow(/reviewer-invalid/);
    await expect(assign(B, B.admin1, vb, B.memberId)).rejects.toThrow(/reviewer-invalid/);
    await expect(assign(B, B.admin1, vb, A.admin2)).rejects.toThrow(/reviewer-invalid/);
    // Another tenant admin assigning the submitter is refused too.
    const va = await version(A, A.admin1);
    await expect(assign(A, A.admin2, va, A.admin1)).rejects.toThrow(/reviewer-invalid/);
    expect(await assign(A, A.admin1, va, A.admin2)).toBe(false);
    expect(await reviewerOf(A, va)).toEqual({ reviewer_id: A.admin2, fallback_review: false });
  });

  it('REQ-PLG-004 null 分支：只有提交者一名租户管理员时指派在职、非提交者的平台管理员', async () => {
    const vb = await version(B, B.admin1);
    expect(await assign(B, B.admin1, vb, null)).toBe(true);
    const r = await reviewerOf(B, vb);
    expect(r.fallback_review).toBe(true);
    expect(r.reviewer_id).not.toBe(B.admin1);
    const pa = (await owner.withOwner((tx) => tx.query<{ ok: boolean }>("select m.platform_admin and m.status = 'active' as ok from members m where m.id = $1", [r.reviewer_id]))).rows[0]!;
    expect(pa.ok).toBe(true);
  });

  it('REQ-PLG-004 null 分支：另有在职租户管理员时 reviewer-invalid', async () => {
    const va = await version(A, A.admin1);
    await expect(assign(A, A.admin1, va, null)).rejects.toThrow(/reviewer-invalid/);
  });

  it('REQ-PLG-004 null 分支：没有合格的平台管理员时 reviewer-invalid', async () => {
    const vb = await version(B, B.admin1);
    // Inside one owner transaction (rolled back): every platform admin is demoted, then the fallback is asked for.
    const outcome = await owner.withOwner(async (tx) => {
      await tx.query("select set_config('app.tenant_id', $1, true)", [B.tenantId]);
      await tx.query('update members set platform_admin = false where platform_admin');
      await tx.query('savepoint s');
      let error = '';
      try {
        await tx.query('select market_assign_reviewer($1, $2, null)', [B.admin1, vb]);
      } catch (e) {
        error = String((e as Error).message);
      }
      await tx.query('rollback to savepoint s');
      throw Object.assign(new Error('rollback'), { outcome: error });
    }).catch((e: { outcome?: string }) => e.outcome);
    expect(outcome).toMatch(/reviewer-invalid/);
    expect((await reviewerOf(B, vb)).reviewer_id).toBeNull();
    // The demotion was rolled back.
    expect((await owner.withOwner((tx) => tx.query<{ n: string }>('select count(*)::text n from members where id = any($1) and platform_admin', [[P.p1, P.p2]]))).rows[0]!.n).toBe('2');
  });

  it('REQ-PLG-004 作者分支回归：对话创作版本的作者以 null 指派兜底成功，传入平台管理员 id 被拒', async () => {
    const author = await member(B);
    const v1 = await version(B, author, { origin: 'authoring' });
    // B has one tenant admin (not the author), so the author's null is refused (there is an eligible tenant admin)…
    await expect(assign(B, author, v1, null)).rejects.toThrow(/reviewer-invalid/);
    await expect(assign(B, author, v1, P.p1)).rejects.toThrow(/reviewer-invalid/);
    expect(await assign(B, author, v1, B.admin1)).toBe(false);
    // …and in a tenant whose only tenant admin is the author, null gives the fallback.
    const c = await seedTenant(owner, 'acc');
    const soleAdminAuthor = await member(c, { tenantAdmin: true });
    const v2 = await version(c, soleAdminAuthor, { origin: 'authoring' });
    await expect(assign(c, soleAdminAuthor, v2, P.p1)).rejects.toThrow(/reviewer-invalid/);
    expect(await assign(c, soleAdminAuthor, v2, null)).toBe(true);
    expect((await reviewerOf(c, v2)).fallback_review).toBe(true);
    const plainAuthor = await member(c);
    const v3 = await version(c, plainAuthor, { origin: 'authoring' });
    await expect(assign(c, plainAuthor, v3, P.p2)).rejects.toThrow(/reviewer-invalid/);
  });
});

// Decision-level status cases, shared in shape with packages/core/test/decision-status-crosscheck.test.ts.
const finding = { id: 'CVE-2099-0001', severity: 'CRITICAL' as const };
const highFinding = { id: 'CVE-2099-0002', severity: 'HIGH' as const };
const day = 86_400_000;

describe('迁移 0029 平台包决定的列表', () => {
  it('REQ-PLG-004 平台包决定列表只对平台管理员且不含命中文本', async () => {
    // Non platform admins and a null caller: 42501.
    for (const actor of [A.admin1, B.memberId, null]) {
      await expect(app.withPlatform((tx) => tx.query('select * from platform_market_decisions_list($1)', [actor]))).rejects.toMatchObject({ code: '42501' });
    }
    // guling_app has no direct privilege on the table.
    const priv = (await owner.withOwner((tx) => tx.query<Record<string, boolean>>(
      `select has_table_privilege('guling_app', 'plugin_package_decisions', 'select') s, has_table_privilege('guling_app', 'plugin_package_decisions', 'insert') i,
              has_table_privilege('guling_app', 'plugin_package_decisions', 'update') u, has_table_privilege('guling_app', 'plugin_package_decisions', 'delete') d`))).rows[0]!;
    expect(priv).toEqual({ s: false, i: false, u: false, d: false });
    // search_path fixed, security definer.
    const def = (await owner.withOwner((tx) => tx.query<{ secdef: boolean; config: string[] | null }>("select p.prosecdef secdef, p.proconfig config from pg_proc p where p.proname = 'platform_market_decisions_list'"))).rows[0]!;
    expect(def.secdef).toBe(true);
    expect(def.config).toEqual(['search_path=pg_catalog, public, pg_temp']);

    const now = Date.now();
    const names = new Map<string, string>();
    const mk = async (o: { kind: string; detail: Record<string, unknown>; severity?: string | null; expires?: number | null; second?: boolean; revoked?: boolean; lapsed?: boolean }) => {
      const id = randomUUID();
      const name = pkg();
      names.set(id, name);
      await owner.withOwner((tx) => tx.query(
        `insert into plugin_package_decisions (id, kind, name, version, integrity, detail, detail_sha256, reason, compensating_control, severity, expires_at, decided_by,
           second_approver, second_approved_at, revoked_by, revoked_at, lapsed_at)
         values ($1, $2, $3, '1.0.0', $4, $5, $6, '合成理由', $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [id, o.kind, name, integrity(name), o.detail, Buffer.from(detailSha256(o.detail), 'hex'), o.kind === 'vuln-acceptance' ? '合成补偿控制' : null, o.severity ?? null,
          o.expires === undefined || o.expires === null ? null : new Date(o.expires), P.p1, o.second ? P.p2 : null, o.second ? new Date() : null,
          o.revoked ? P.p2 : null, o.revoked ? new Date() : null, o.lapsed ? new Date() : null]));
      return id;
    };
    const cases = [
      { label: 'build', id: await mk({ kind: 'build-approval', detail: { scripts: ['install'] } }), status: 'effective', vuln: null },
      { label: 'exempt', id: await mk({ kind: 'sensitive-exemption', detail: { findings: [{ rule: 'cn-mobile', path: 'data/sample.txt', count: 1 }] } }), status: 'effective', vuln: null },
      { label: 'critical-confirmed', id: await mk({ kind: 'vuln-acceptance', detail: finding, severity: 'CRITICAL', expires: now + 30 * day, second: true }), status: 'effective', vuln: finding },
      { label: 'critical-awaiting', id: await mk({ kind: 'vuln-acceptance', detail: finding, severity: 'CRITICAL', expires: now + 30 * day }), status: 'awaiting-confirmation', vuln: finding },
      { label: 'high-expired', id: await mk({ kind: 'vuln-acceptance', detail: highFinding, severity: 'HIGH', expires: now - day }), status: 'lapsed', vuln: highFinding },
      { label: 'high-lapsed-row', id: await mk({ kind: 'vuln-acceptance', detail: highFinding, severity: 'HIGH', expires: now + day, lapsed: true }), status: 'lapsed', vuln: null },
      { label: 'high-revoked', id: await mk({ kind: 'vuln-acceptance', detail: highFinding, severity: 'HIGH', expires: now + 30 * day, revoked: true }), status: 'revoked', vuln: null },
    ];
    const rows = (await app.withPlatform((tx) => tx.query<{ id: string; status: string; detail: Record<string, unknown>; second_approver: string | null; expires_at: Date | null }>(
      'select * from platform_market_decisions_list($1)', [P.p1]))).rows;
    expect(rows.length).toBeLessThanOrEqual(1001);
    for (const c of cases) {
      const r = rows.find((x) => x.id === c.id);
      expect(r, c.label).toBeDefined();
      expect(r!.status, c.label).toBe(c.status);
      // Cross-check with core: for a decision matching a finding, `effective` iff acceptanceEffective is true for it.
      if (c.vuln !== null) {
        const name = names.get(c.id)!;
        const eff = acceptanceEffective({ kind: 'vuln-acceptance', name, version: '1.0.0', integrity: integrity(name), detailSha256: detailSha256(c.vuln), expiresAt: r!.expires_at, secondApprover: r!.second_approver } as never, c.vuln, new Date());
        expect(eff, c.label).toBe(c.status === 'effective');
      }
    }
    // The exemption detail is the stored rule / location / count list (no matched text is ever stored).
    expect(Object.keys(rows.find((x) => x.id === cases[1]!.id)!.detail)).toEqual(['findings']);
  });

  it('REQ-PLG-004 平台包决定列表至多返回 1 001 行', async () => {
    const src = (await owner.withOwner((tx) => tx.query<{ src: string }>("select prosrc src from pg_proc where proname = 'platform_market_decisions_list'"))).rows[0]!.src;
    expect(src).toMatch(/limit 1001;/);
  });

  it('REQ-PLG-004 入库判定 platform_intake_decisions 未被修改', async () => {
    const r = (await owner.withOwner((tx) => tx.query<{ h: string }>("select md5(pg_get_functiondef(p.oid)) h from pg_proc p where p.proname = 'platform_intake_decisions'"))).rows;
    expect(r).toHaveLength(1);
    expect(r[0]!.h).toBe(INTAKE_DECISIONS_DEF_MD5);
  });

  it('REQ-CH-009 既有平台列表读取上限 + 1 行（不再静默截断）', async () => {
    for (const fn of ['platform_market_versions', 'platform_market_requests', 'platform_market_revocation_requests']) {
      const src = (await owner.withOwner((tx) => tx.query<{ src: string }>('select prosrc src from pg_proc where proname = $1', [fn]))).rows[0]!.src;
      expect(src, fn).toMatch(/limit 501;/);
    }
  });
});

/** `md5(pg_get_functiondef(...))` of `platform_intake_decisions` as defined by migration 0025 (unchanged by 0029). */
const INTAKE_DECISIONS_DEF_MD5 = '5dd895b3a77123cb5b2bce3bf3ea8f16';
