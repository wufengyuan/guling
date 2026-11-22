// Spec 022 AC8 (R19 (b), REQ-DP-004; security review M8): real entity handles leave the domain only as per-conversation
// aliases; the outbound bytes are re-checked on a decoded view; responses are restored, streamed chunks at every cut.
import { describe, expect, it } from 'vitest';
import { INTL, SM, testSuite } from '@guling/crypto';
import { AliasStreamRestorer, EgressAliases, AliasCheckFailed, restoreAliases } from '../src/index.ts';

const suite = testSuite();
const T = '00000000-0000-4000-8000-000000000001';
const H1 = 'h_abcdefghijklmnopqrst';
const H2 = 'h_234567abcdefghijklmn';
const key = new Uint8Array(32).fill(3);
const aliases = (s = suite, k = key) => new EgressAliases({ suite: s, key: k });
const msgs = (...contents: string[]) => ({ model: 'm', messages: contents.map((content, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content })) });
const json = (v: unknown) => JSON.stringify(v);
const set = (r: { map: Map<string, string> }) => new Set(r.map.keys());

describe('REQ-DP-004 句柄别名（规格 022 AC8）', () => {
  it('REQ-DP-004 句柄别名：改写后不含真实句柄、同形别名、映射可还原', () => {
    const r = aliases().rewrite(T, 'i1', msgs('列出今日患者', `患者 ${H1} 与 ${H2}`));
    const out = json(r.body);
    expect(out).not.toContain(H1);
    expect(out).not.toContain(H2);
    expect(r.map.size).toBe(2);
    for (const [alias, real] of r.map) {
      expect(alias).toMatch(/^h_[a-z2-7]{20}$/);
      expect([H1, H2]).toContain(real);
    }
  });

  it('REQ-DP-004 句柄别名：锚点含实例；同会话稳定（c）', () => {
    const a = aliases();
    const turn1 = a.rewrite(T, 'i1', msgs('开场', `看 ${H1}`));
    const turn2 = a.rewrite(T, 'i1', msgs('开场', `看 ${H1}`, '好的', `再看 ${H1} 和 ${H2}`));
    const alias1 = [...turn1.map].find(([, r]) => r === H1)![0];
    const alias2 = [...turn2.map].find(([, r]) => r === H1)![0];
    expect(alias2).toBe(alias1);
  });

  it('REQ-DP-004 句柄别名：前缀或实例不同则不相交（b）', () => {
    const a = aliases();
    const base = set(a.rewrite(T, 'i1', msgs('开场 A', `看 ${H1} ${H2}`)));
    const otherPrefix = set(a.rewrite(T, 'i1', msgs('开场 B', `看 ${H1} ${H2}`)));
    const otherInstance = set(a.rewrite(T, 'i2', msgs('开场 A', `看 ${H1} ${H2}`)));
    const otherTenant = set(a.rewrite('00000000-0000-4000-8000-000000000002', 'i1', msgs('开场 A', `看 ${H1} ${H2}`)));
    for (const other of [otherPrefix, otherInstance, otherTenant]) for (const x of other) expect(base.has(x)).toBe(false);
    // A process restart (new key) changes every alias.
    const restarted = set(aliases(suite, new Uint8Array(32).fill(4)).rewrite(T, 'i1', msgs('开场 A', `看 ${H1} ${H2}`)));
    for (const x of restarted) expect(base.has(x)).toBe(false);
  });

  it('REQ-DP-004 句柄别名：嵌套 JSON 文本与键中的句柄同样改写', () => {
    const body = { model: 'm', messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: json({ patient: H1, [H2]: 'k' }) } }] }] };
    const r = aliases().rewrite(T, 'i1', body);
    expect(json(r.body)).not.toMatch(/h_abcdefghijklmnopqrst|h_234567abcdefghijklmn/);
    expect(r.map.size).toBe(2);
  });

  it('REQ-DP-004 句柄别名：请求中没有句柄时不改写', () => {
    const body = msgs('普通文本');
    const r = aliases().rewrite(T, 'i1', body);
    expect(r.map.size).toBe(0);
    expect(r.body).toEqual(body);
  });

  it('REQ-DP-004 句柄别名：出站复查（转义、大小写、分隔符、相邻字符、12 位子串）', () => {
    const a = aliases();
    const body = H1.slice(2);
    const variants = [
      `${H1}x`, // adjacent: not rewritten, caught by the re-check
      `_${H1}`,
      H1.toUpperCase(),
      H1.split('').join('-'),
      H1.split('').join('​'),
      `h_${body.slice(0, 12)}`, // 12-character substring of the body
      `编号 ${body.slice(5, 17)} 见上`,
      H1.replace('a', 'ａ'), // full-width a (NFKC)
      `{"x":"${H1.slice(0, 8)}\\u0067${H1.slice(9)}x"}`, // \u escape inside nested JSON text, next to a letter
    ];
    for (const v of variants) expect(() => a.rewrite(T, 'i1', msgs(`句柄 ${H1}`, v)), v).toThrow(AliasCheckFailed);
    // Without the real handle in a rewritable form, a lone 12-char substring is not a known handle: allowed.
    expect(() => a.rewrite(T, 'i1', msgs(`无句柄 ${body.slice(0, 12)}`))).not.toThrow();
  });

  it('REQ-DP-004 句柄别名：碰撞拒绝（别名与请求中的真实句柄相同）', () => {
    const a = aliases();
    const first = a.rewrite(T, 'i1', msgs(`看 ${H1}`));
    const alias = [...first.map.keys()][0]!;
    // A request carrying the real handle and, as another real handle, the alias it would get.
    expect(() => a.rewrite(T, 'i1', msgs(`看 ${H1}`, `又见 ${alias}`))).toThrow(AliasCheckFailed);
  });

  it('REQ-DP-004 句柄别名：一次请求不同真实句柄超过 2000 个即拒绝', () => {
    const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
    const many = Array.from({ length: 2001 }, (_, i) => `h_${[...i.toString(32).padStart(20, '0')].map((d) => B32[Number.parseInt(d, 32)]).join('')}`);
    expect(new Set(many).size).toBe(2001);
    expect(() => aliases().rewrite(T, 'i1', msgs(many.join(' ')))).toThrow(AliasCheckFailed);
  });

  it('REQ-DP-004 句柄别名：非流式还原全部字符串，映射之外的 h_… 原样保留', () => {
    const r = aliases().rewrite(T, 'i1', msgs(`看 ${H1}`));
    const alias = [...r.map.keys()][0]!;
    const other = 'h_zzzzzzzzzzzzzzzzzzzz';
    const resp = { choices: [{ message: { content: `结果 ${alias}；${other}`, tool_calls: [{ function: { name: 'f', arguments: json({ p: alias }) } }] } }] };
    const restored = restoreAliases(resp, r.map) as typeof resp;
    expect(restored.choices[0]!.message.content).toBe(`结果 ${H1}；${other}`);
    expect(JSON.parse(restored.choices[0]!.message.tool_calls[0]!.function.arguments)).toEqual({ p: H1 });
  });

  it('REQ-DP-004 句柄别名：流式逐切点还原（d）', () => {
    const r = aliases().rewrite(T, 'i1', msgs(`看 ${H1} ${H2}`));
    const [a1, a2] = [...r.map.keys()];
    const text = `第一位 ${a1}，第二位 ${a2}。`;
    const args = json({ ids: [a2, a1] });
    const expectText = text.replace(a1!, r.map.get(a1!)!).replace(a2!, r.map.get(a2!)!);
    const expectArgs = args.replace(a1!, r.map.get(a1!)!).replace(a2!, r.map.get(a2!)!);
    for (let cut = 1; cut < text.length; cut++) {
      const s = new AliasStreamRestorer(r.map);
      const chunks = [
        { choices: [{ index: 0, delta: { content: text.slice(0, cut) } }] },
        { choices: [{ index: 0, delta: { content: text.slice(cut), reasoning_content: '' } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, cut % args.length) } }] } }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(cut % args.length) } }] }, finish_reason: 'tool_calls' }] },
      ];
      let content = '';
      let argOut = '';
      const take = (c: unknown) => {
        const ch = (c as { choices?: { delta?: { content?: string; tool_calls?: { function?: { arguments?: string } }[] } }[] }).choices?.[0]?.delta;
        content += ch?.content ?? '';
        argOut += ch?.tool_calls?.map((t) => t.function?.arguments ?? '').join('') ?? '';
        expect(JSON.stringify(c)).not.toMatch(new RegExp(`${a1}|${a2}`));
      };
      for (const c of chunks) take(s.restore(c));
      const tail = s.flush();
      if (tail !== undefined) take(tail);
      expect(content, `cut ${cut}`).toBe(expectText);
      expect(argOut, `cut ${cut}`).toBe(expectArgs);
    }
  });

  it('REQ-DP-004 句柄别名：还原异常中止', () => {
    const s = new AliasStreamRestorer(new Map([['h_aaaaaaaaaaaaaaaaaaaa', H1]]));
    expect(() => s.restore({ choices: [{ index: 'x', delta: { content: 1 } }] })).toThrow();
  });

  it('NFR-CMP-001 原语清单：出域句柄别名', () => {
    // Alias = suite HMAC (intl HMAC-SHA256, sm HMAC-SM3); the anchor = suite hash. Different suites, different aliases.
    const intl = aliases(INTL).rewrite(T, 'i1', msgs(`看 ${H1}`));
    const sm = aliases(SM).rewrite(T, 'i1', msgs(`看 ${H1}`));
    expect([...intl.map.keys()][0]).not.toBe([...sm.map.keys()][0]);
    const calls: string[] = [];
    const spy = { ...INTL, hash: { ...INTL.hash, digest: (d: Parameters<typeof INTL.hash.digest>[0]) => (calls.push('hash'), INTL.hash.digest(d)) }, hmac: (k: Parameters<typeof INTL.hmac>[0], d: Parameters<typeof INTL.hmac>[1]) => (calls.push('hmac'), INTL.hmac(k, d)) };
    aliases(spy).rewrite(T, 'i1', msgs(`看 ${H1}`));
    expect(calls).toContain('hash');
    expect(calls).toContain('hmac');
  });

  it('REQ-DP-004 句柄别名：只有变体（大写、全角、零宽、\\u 字面量）而无规范句柄时同样拒绝', () => {
    const a = aliases();
    const b = H1.slice(2);
    for (const v of [H1.toUpperCase(), `ｈ＿${b}`, `h_${b.slice(0, 6)}\u200b${b.slice(6)}`.replace('\\u200b', '\u200b'), `{"p":"\\u0068_${b}"}`, `h_${b.slice(0, 10)}\u0301${b.slice(10)}`]) {
      expect(() => a.rewrite(T, 'i1', msgs(`变体 ${v}`)), JSON.stringify(v)).toThrow(AliasCheckFailed);
    }
  });

  it('REQ-EGR-002 出站复查耗时随长度线性（2000 句柄 × 4 MiB）', () => {
    const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
    const hs = Array.from({ length: 2000 }, (_, i) => `h_${[...i.toString(32).padStart(20, '0')].map((d) => B32[Number.parseInt(d, 32)]).join('')}`);
    const cpu = (f: () => void) => {
      const t0 = process.cpuUsage();
      f();
      const d = process.cpuUsage(t0);
      return (d.user + d.system) / 1000;
    };
    const run = (mib: number) => {
      const filler = '病程记录：血压平稳，继续观察。'.repeat(Math.ceil((mib * 1024 * 1024) / 16)).slice(0, mib * 1024 * 1024);
      const body = msgs(hs.join(' '), filler);
      return cpu(() => aliases().rewrite(T, 'i1', body));
    };
    run(1);
    const one = Math.min(run(1), run(1));
    const four = Math.min(run(4), run(4));
    // Linear in the bytes (not bytes × handles): 4× the text costs at most about 4× (×1.5 margin, + fixed handle cost).
    expect(four).toBeLessThan(one * 6 + 200);
    expect(four).toBeLessThan(15_000);
  }, 120_000);
});
