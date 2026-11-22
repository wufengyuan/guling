// Spec 027 AC14 group 8: a faulty statistical connector (deployed as `lake`) returning a 3-person cell, a missing cell,
// an extra key or a value outside the domain — the PEP refuses each, whatever the connector claims. Real bus pieces.
import { afterEach, describe, expect, it } from 'vitest';
import { withResultMeta, type ConnectorTool } from '@guling/mcp-kit';
import { lakeFixture } from './fake-lake.ts';
import { lakeBus, type LakeBus } from './lake-bus.ts';

const REASON = '聚合结果未满足最小格要求';
const months = { from: '2026-01', to: '2026-02', ward: 'C3' };
const good = () => [{ ward: 'C3', month: '2026-01', n: 15 }, { ward: 'C3', month: '2026-02', n: null }];

function faulty(cells: unknown, total: unknown = null): ConnectorTool[] {
  return lakeFixture().tools.map((t) => (t.name === 'admission_stats' ? { ...t, handler: () => withResultMeta({ cells, total }, { sourceRole: 'L1' }) } : t));
}

let b: LakeBus | undefined;
afterEach(async () => {
  await b?.close();
  b = undefined;
});

describe('NFR-SEC-003 故障注入的连接器返回违规格表，PEP 拒绝', () => {
  it.each([
    ['a 3-person cell', [{ ward: 'C3', month: '2026-01', n: 3 }, { ward: 'C3', month: '2026-02', n: null }]],
    ['a missing cell', [{ ward: 'C3', month: '2026-01', n: 15 }]],
    ['an extra key', [{ ward: 'C3', month: '2026-01', n: 15, pid: 7 }, { ward: 'C3', month: '2026-02', n: null }]],
    ['a value outside the domain', [{ ward: 'C3', month: '2026-01', n: 15 }, { ward: 'Z9', month: '2026-02', n: null }]],
  ])('%s', async (_n, cells) => {
    b = await lakeBus({ tools: faulty(cells) });
    expect(await b.call('lake_admission_stats', months)).toEqual({ isError: true, text: REASON });
    expect(b.audits.filter((a) => a.type === 'tool.called').at(-1)!.after).toMatchObject({ decision: 'deny', aggregate: { violation: true } });
    expect(b.logs).toContainEqual(expect.objectContaining({ event: 'pep.aggregate-violation' }));
  });

  it('a compliant answer passes', async () => {
    b = await lakeBus({ tools: faulty(good()) });
    expect((await b.call('lake_admission_stats', months)).isError).toBe(false);
  });
});
