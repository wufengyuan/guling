// Spec 045 T005 (AC9): the platform package-decision list — platform admins only, rule / location / count details only,
// decision-level status, and 503 (never truncation) beyond 1 000 rows. Synthetic data only; the rows this suite inserts
// through the owner connection are deleted again.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { marketStack, type MarketStack } from './market-stack.ts';

let s: MarketStack;
beforeAll(async () => {
  s = await marketStack('pdl');
}, 180_000);
afterAll(async () => s?.close());

const integrity = (x: string) => `sha512-${createHash('sha512').update(x).digest('base64')}`;
const detailSha = (d: unknown) => createHash('sha256').update(JSON.stringify(d)).digest();
const name = () => `@pdl/p-${randomBytes(5).toString('hex')}`;

async function insertDecisions(n: number, o: { kind?: string; detail?: Record<string, unknown> } = {}): Promise<string[]> {
  const ids: string[] = [];
  await s.owner.withOwner(async (tx) => {
    for (let i = 0; i < n; i++) {
      const id = randomUUID();
      const nm = name();
      const detail = o.detail ?? { scripts: ['install'] };
      await tx.query(`insert into plugin_package_decisions (id, kind, name, version, integrity, detail, detail_sha256, reason, decided_by) values ($1, $2, $3, '1.0.0', $4, $5, $6, '合成理由', $7)`,
        [id, o.kind ?? 'build-approval', nm, integrity(nm), detail, detailSha(detail), s.members.p1]);
      ids.push(id);
    }
  });
  return ids;
}
const remove = (ids: string[]) => s.owner.withOwner((tx) => tx.query('delete from plugin_package_decisions where id = any($1)', [ids]));

describe('AC9 平台包决定列表', () => {
  it('REQ-PLG-004 平台包决定列表只对平台管理员且不含命中文本', async () => {
    const ids = [
      ...(await insertDecisions(1, { kind: 'sensitive-exemption', detail: { findings: [{ rule: 'cn-mobile', path: 'data/sample.txt', location: 'file', count: 2 }] } })),
      ...(await insertDecisions(1)),
    ];
    try {
      const r = await s.req('GET', '/api/platform/market/package-decisions', s.cookies.p1!);
      expect(r.statusCode, r.body).toBe(200);
      const rows = r.json() as Record<string, unknown>[];
      const exempt = rows.find((x) => x.id === ids[0])!;
      expect(Object.keys(exempt).toSorted()).toEqual(['compensatingControl', 'decidedAt', 'decidedBy', 'detail', 'expiresAt', 'id', 'integrity', 'kind', 'name', 'reason', 'revokedAt', 'secondApprovedAt', 'secondApprover', 'severity', 'status', 'version'].toSorted());
      expect(exempt.detail).toEqual({ findings: [{ rule: 'cn-mobile', path: 'data/sample.txt', location: 'file', count: 2 }] });
      expect(exempt.status).toBe('effective');
      expect(rows.find((x) => x.id === ids[1])!.detail).toEqual({ scripts: ['install'] });
      // Tenant admins (not platform admins), members and auditors: 403.
      for (const who of ['ta1', 'a', 'ua1']) expect((await s.req('GET', '/api/platform/market/package-decisions', s.cookies[who]!)).statusCode, who).toBe(403);
    } finally {
      await remove(ids);
    }
  });

  it('REQ-PLG-004 平台包决定列表超过上限即 503 不截断', async () => {
    const existing = (await s.owner.withOwner((tx) => tx.query<{ n: number }>('select count(*)::int as n from plugin_package_decisions'))).rows[0]!.n;
    const ids = await insertDecisions(Math.max(0, 1001 - existing));
    try {
      const r = await s.req('GET', '/api/platform/market/package-decisions', s.cookies.p1!);
      expect(r.statusCode).toBe(503);
      expect(r.json().code).toBe('result-too-large');
    } finally {
      await remove(ids);
    }
    expect((await s.req('GET', '/api/platform/market/package-decisions', s.cookies.p1!)).statusCode).toBe(200);
  });
});
