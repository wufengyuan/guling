// Spec 022 AC9: the egress rule worker pool — deadline with terminate-and-replace, bounded queue, and every worker
// failure (error / exit / messageerror) refuses the tasks it held. Synthetic data only.
import { afterEach, describe, expect, it } from 'vitest';
import { ScanPool, ScanRefused } from '../src/scan-pool.ts';

const FAULTY = new URL('./fixtures/faulty-scan-worker.ts', import.meta.url);
const pools: ScanPool[] = [];
const pool = (o: ConstructorParameters<typeof ScanPool>[0]) => {
  const p = new ScanPool(o);
  pools.push(p);
  return p;
};
afterEach(async () => {
  await Promise.all(pools.splice(0).map((p) => p.close()));
});

describe('REQ-EGR-002 出域规则 worker 池（规格 022 AC9）', () => {
  it('REQ-EGR-002 worker 返回每个字符串的命中计数，与主线程一致', async () => {
    const p = pool({ formats: [{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }], workers: 1 });
    expect(await p.scan(['电话 139 1234 5678', '无', 'SYN12345678'])).toEqual([[['cn-mobile', 1]], [], [['synth-mrn', 1]]]);
  });

  it('REQ-EGR-002 worker 截止时间：超时即拒绝、终止并重建 worker，之后照常判定', async () => {
    const logs: Record<string, unknown>[] = [];
    const p = pool({ formats: [], workers: 1, deadlineMs: 300, workerUrl: FAULTY, log: (e) => logs.push(e) });
    await expect(p.scan(['hang'])).rejects.toMatchObject({ reason: 'deadline' });
    expect(logs.some((e) => e.level === 'alert' && e.event === 'egress.scan-timeout')).toBe(true);
    expect(await p.scan(['ok'])).toEqual([[]]);
  });

  it('REQ-EGR-002 worker 等待队列上限：满即拒绝', async () => {
    const p = pool({ formats: [], workers: 1, queueLimit: 2, deadlineMs: 2000, workerUrl: FAULTY });
    const running = p.scan(['slow']);
    const q1 = p.scan(['ok']);
    const q2 = p.scan(['ok']);
    await expect(p.scan(['ok'])).rejects.toBeInstanceOf(ScanRefused);
    await expect(p.scan(['ok'])).rejects.toMatchObject({ reason: 'busy' });
    expect(await running).toEqual([[]]);
    expect(await q1).toEqual([[]]);
    expect(await q2).toEqual([[]]);
  });

  it('REQ-EGR-002 worker 的 error / exit / messageerror 拒绝在途任务并重建', async () => {
    const p = pool({ formats: [], workers: 1, deadlineMs: 2000, workerUrl: FAULTY });
    await expect(p.scan(['throw'])).rejects.toMatchObject({ reason: 'worker' });
    expect(await p.scan(['ok'])).toEqual([[]]);
    await expect(p.scan(['exit'])).rejects.toMatchObject({ reason: 'worker' });
    expect(await p.scan(['ok'])).toEqual([[]]);
    const pending = p.scan(['messageerror']);
    await new Promise((r) => setTimeout(r, 50));
    for (const w of p.workersForTest()) w.emit('messageerror', new Error('cannot deserialize'));
    await expect(pending).rejects.toMatchObject({ reason: 'worker' });
    expect(await p.scan(['ok'])).toEqual([[]]);
  });

  it('REQ-EGR-002 截止时间计入排队时间', async () => {
    const p = pool({ formats: [], workers: 1, deadlineMs: 400, workerUrl: FAULTY });
    const [first, queued] = await Promise.allSettled([p.scan(['hang']), p.scan(['ok'])]);
    expect(queued).toMatchObject({ status: 'rejected', reason: { reason: 'deadline' } });
    expect(first).toMatchObject({ status: 'rejected', reason: { reason: 'deadline' } });
  });
});
