// Spec 045 T004 (AC9, design 2.4): the list's decision-level status (computed by the database, `market_decision_effective`)
// agrees with core `acceptanceEffective` for a decision that matches a finding. The same cases run against the database in
// packages/db/test/admin-console.isolation.test.ts; here the status table is checked against core.
import { describe, expect, it } from 'vitest';
import { acceptanceEffective, decisionDetailView, detailSha256, type PackageDecision } from '../src/index.ts';

const now = new Date('2099-01-01T00:00:00Z');
const day = 86_400_000;
const critical = { id: 'CVE-2099-0001', severity: 'CRITICAL' as const };
const high = { id: 'CVE-2099-0002', severity: 'HIGH' as const };
const decision = (v: { id: string; severity: string }, o: { expires: number; second: boolean }): PackageDecision => ({
  id: 'd', kind: 'vuln-acceptance', name: 'p', version: '1.0.0', integrity: 'sha512-x', detail: v, detailSha256: detailSha256(v), severity: v.severity, expiresAt: new Date(now.getTime() + o.expires), secondApprover: o.second ? 'm2' : null,
} as unknown as PackageDecision);

// Same order and rule as market_decision_effective (migration 0029), for unrevoked, unlapsed rows.
const listStatus = (d: PackageDecision, severity: string) => (d.expiresAt === null || d.expiresAt.getTime() <= now.getTime() ? 'lapsed' : severity === 'CRITICAL' && d.secondApprover === null ? 'awaiting-confirmation' : 'effective');

describe('AC9 决定级状态与 acceptanceEffective 交叉核对', () => {
  it('REQ-PLG-004 对匹配某条命中的决定，列表 effective 当且仅当 acceptanceEffective 为真', () => {
    const cases = [
      { v: critical, d: decision(critical, { expires: 30 * day, second: true }), status: 'effective' },
      { v: critical, d: decision(critical, { expires: 30 * day, second: false }), status: 'awaiting-confirmation' },
      { v: high, d: decision(high, { expires: -day, second: false }), status: 'lapsed' },
      { v: high, d: decision(high, { expires: 30 * day, second: false }), status: 'effective' },
    ];
    for (const c of cases) {
      expect(listStatus(c.d, c.v.severity)).toBe(c.status);
      expect(acceptanceEffective(c.d, c.v, now), c.status).toBe(c.status === 'effective');
    }
  });

  it('NFR-SEC-010 列表的 detail 只投影规则、位置、次数、漏洞编号与级别、脚本键', () => {
    expect(decisionDetailView('sensitive-exemption', { findings: [{ rule: 'cn-mobile', path: 'data/x.txt', location: 'file', count: 1, text: 'SHOULD-NOT-LEAVE' }], extra: 1 })).toEqual({ findings: [{ rule: 'cn-mobile', path: 'data/x.txt', location: 'file', count: 1 }] });
    expect(decisionDetailView('vuln-acceptance', { id: 'CVE-1', severity: 'HIGH', note: 'x' })).toEqual({ id: 'CVE-1', severity: 'HIGH' });
    expect(decisionDetailView('build-approval', { scripts: ['install', 3], other: true })).toEqual({ scripts: ['install'] });
    expect(decisionDetailView('unknown', { a: 1 })).toEqual({});
  });
});
