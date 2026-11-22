// Spec 022 AC9 (3.6 security re-review C3): the egress rules have a linear worst case — no backtracking chain regex,
// no RangeError, identifiers at the end of megabytes of adversarial chain still found. Synthetic data only.
import { describe, expect, it } from 'vitest';
import { compileFormats, scanRequest, scanRequestCached, scanText } from '../src/index.ts';
import { CONSTRUCTS, nested, plain, requestOf, toolRequestOf } from './fixtures/egress-adversarial.ts';

const FORMATS = compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]);
const KIB = 1024;
/**
 * CPU time of this process in ms (user + system): unlike wall time it does not grow while other processes (parallel test
 * files, other agents) hold the cores, so the bounds measure the scan, not the host. Test files run in their own
 * process (vitest forks pool).
 */
const time = (f: () => void) => {
  const t0 = process.cpuUsage();
  f();
  const d = process.cpuUsage(t0);
  return (d.user + d.system) / 1000;
};
const sorted = (h: { rule: string; count: number }[]) => h.toSorted((a, b) => a.rule.localeCompare(b.rule));
const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)]!;

describe('REQ-EGR-002 对抗语料（规格 022 AC9）', () => {
  it('REQ-EGR-002 对抗语料：无 RangeError、4 MiB 末尾标识检出（B5）', () => {
    for (const c of CONSTRUCTS) {
      const hits = scanRequest(requestOf(plain(c, 4 * KIB * KIB, true)), FORMATS);
      expect(hits.find((h) => h.rule === 'cn-id')?.count ?? 0, c.name).toBeGreaterThanOrEqual(1);
      expect(hits.find((h) => h.rule === 'cn-mobile')?.count ?? 0, c.name).toBeGreaterThanOrEqual(1);
    }
  }, 120_000);

  it('REQ-EGR-002 对抗语料：嵌套 JSON 字符串中的构造同样检出、无 RangeError', () => {
    for (const c of CONSTRUCTS) {
      const hits = scanRequest(toolRequestOf(nested(c, 512 * KIB, true)), FORMATS);
      expect(hits.find((h) => h.rule === 'cn-id')?.count ?? 0, c.name).toBeGreaterThanOrEqual(1);
      expect(hits.find((h) => h.rule === 'cn-mobile')?.count ?? 0, c.name).toBeGreaterThanOrEqual(1);
    }
  }, 120_000);

  it('REQ-EGR-002 对抗语料：128 KiB 在主线程判定中位数 < 30 ms（B2，5 次）', () => {
    for (const c of CONSTRUCTS) {
      const body = requestOf(plain(c, 128 * KIB));
      scanRequest(body, FORMATS);
      // Medians of 5, up to 3 attempts under host load (the bound is on the scan, not on the host).
      let ms = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 3 && ms >= 30; attempt++) ms = Math.min(ms, median(Array.from({ length: 5 }, () => time(() => scanRequest(body, FORMATS)))));
      expect(ms, c.name).toBeLessThan(30);
    }
  }, 120_000);

  it('REQ-EGR-002 对抗语料：线性比 ≤ 48（B1，4 MiB 与 128 KiB）', () => {
    // Measured on the per-string scan (the unit of the main thread and of the worker): a 128 KiB JSON array is parsed and
    // its equal elements scanned once, while 4 MiB exceeds the nested-JSON limit and is read as text — the request-level
    // times of that construct compare two different paths.
    for (const c of CONSTRUCTS) {
      const large = plain(c, 4 * KIB * KIB);
      // The 128 KiB side is 32 different slices of the same text (one 128 KiB string scanned 32 times would stay in the
      // CPU caches and make the comparison about memory, not about the algorithm).
      const smalls = Array.from({ length: 32 }, (_, k) => large.slice(k * 128 * KIB, (k + 1) * 128 * KIB));
      scanText(smalls[0]!, FORMATS);
      // Interleaved rounds — one 4 MiB scan, then 32 scans of 128 KiB — so both sides see the same host load (this file
      // runs beside other test files and agents); the ratio of the least disturbed round counts.
      // Up to 5 rounds, stopping at the first round within the bound: host load only ever lengthens one side of a round,
      // so one undisturbed round is the measurement (a non-linear scan fails every round).
      const ratios: number[] = [];
      for (let round = 0; round < 5 && !ratios.some((r) => r <= 48); round++) {
        const l = time(() => scanText(large, FORMATS));
        let s = 0;
        for (const small of smalls) s += time(() => scanText(small, FORMATS));
        ratios.push(l / Math.max(s / 32, 0.05));
      }
      expect(Math.min(...ratios), c.name).toBeLessThanOrEqual(48);
    }
  }, 600_000);
});

describe('REQ-EGR-003 规则增量（规格 022 AC5）', () => {
  it('REQ-EGR-003 规则增量与全量结果相等', () => {
    // Property test over generated requests: the cached path (every subset of strings already known) equals the full scan.
    let seed = 0x4_4_2026;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    const pieces = ['血压 135/85', '139 1234 5678', 'SYN12345678', '{"a":"1390000","a":"1234"}', '[139,1234,5678]', 'h_abcdefghijklmnopqrst', '普通文本', '110000 19900101 1234'];
    for (let round = 0; round < 200; round++) {
      const body = { model: 'm', messages: Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => ({ role: 'user', content: Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pieces[Math.floor(rnd() * pieces.length)]).join(' ') })) };
      const cache = new Map<string, [string, number][]>();
      // Warm a random subset first.
      if (rnd() < 0.5) scanRequestCached({ model: 'm', messages: body.messages.filter(() => rnd() < 0.5) }, FORMATS, cache);
      expect(sorted(scanRequestCached(body, FORMATS, cache).hits)).toEqual(sorted(scanRequest(body, FORMATS)));
    }
  });

  it('REQ-EGR-003 scanText 是单个字符串的纯函数', () => {
    expect(scanText('电话 139 1234 5678', FORMATS)).toEqual([['cn-mobile', 1]]);
    expect(scanText('无标识', FORMATS)).toEqual([]);
  });
});
