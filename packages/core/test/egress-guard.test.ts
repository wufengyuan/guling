// Spec 013 AC4/AC8: rule-based egress check. Synthetic identifiers only (check digits computed here).
import { describe, expect, it } from 'vitest';
import { compileFormats, idCardCheckDigit, scanRequest } from '../src/index.ts';

/** A synthetic 18-digit ID number with a valid check digit (region 110000 is a placeholder, date 1990-01-01). */
const synthId = (seq: string) => {
  const body = `11000019900101${seq}`;
  return body + idCardCheckDigit(body);
};
const ID = synthId('123');
const FORMATS = compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]);

describe('REQ-EGR-002 出域规则（规格 013 AC4）', () => {
  it('finds ID numbers with a valid check digit only, and not inside longer digit runs', () => {
    expect(scanRequest({ messages: [{ role: 'user', content: `证件 ${ID} 复诊` }] }, [])).toEqual([{ rule: 'cn-id', count: 1 }]);
    const wrong = ID.slice(0, 17) + (ID.endsWith('0') ? '1' : '0');
    expect(scanRequest({ text: `证件 ${wrong}` }, [])).toEqual([]);
    expect(scanRequest({ text: `订单 9${ID}1` }, [])).toEqual([]);
    expect(scanRequest({ text: `订单号 ${'1'.repeat(17)}x` }, [])).toEqual([]); // check digit or date wrong
    expect(scanRequest({ text: ID.toLowerCase() }, [])).toEqual([{ rule: 'cn-id', count: 1 }]);
    expect(scanRequest({ text: `ID${ID}` }, [])).toEqual([{ rule: 'cn-id', count: 1 }]); // letters next to it do not hide it
  });

  it('checks the birth date of 18- and 15-digit numbers', () => {
    const badDate = (() => {
      const body = '11000019901301123'; // month 13
      return body + idCardCheckDigit(body);
    })();
    expect(scanRequest({ text: badDate }, [])).toEqual([]);
    expect(scanRequest({ text: '旧证 110000900101123' }, [])).toEqual([{ rule: 'cn-id', count: 1 }]);
    expect(scanRequest({ text: '编号 110000901301123' }, [])).toEqual([]);
  });

  it('normalises full-width characters, separators and country prefixes', () => {
    expect(scanRequest({ text: '联系 １３８００００１１１１' }, [])).toEqual([{ rule: 'cn-mobile', count: 1 }]);
    expect(scanRequest({ text: '联系 138-0000-1111 或 138 0000 2222' }, [])).toEqual([{ rule: 'cn-mobile', count: 2 }]);
    expect(scanRequest({ text: '+8613800001111；008613800002222；8613800003333' }, [])).toEqual([{ rule: 'cn-mobile', count: 3 }]);
    expect(scanRequest({ text: `证件 ${ID.slice(0, 6)} ${ID.slice(6, 14)} ${ID.slice(14)}` }, [])).toEqual([{ rule: 'cn-id', count: 1 }]);
    expect(scanRequest({ text: 'ＳＹＮ１２３４５６７８' }, FORMATS)).toEqual([{ rule: 'synth-mrn', count: 1 }]);
  });

  it('a registered format may ignore case', () => {
    expect(scanRequest({ text: 'syn12345678' }, FORMATS)).toEqual([]);
    expect(scanRequest({ text: 'syn12345678' }, compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}', ignoreCase: true }]))).toEqual([{ rule: 'synth-mrn', count: 1 }]);
  });

  it('finds mainland mobile numbers at digit boundaries', () => {
    expect(scanRequest({ text: '联系 13800001111，备用 15900002222' }, [])).toEqual([{ rule: 'cn-mobile', count: 2 }]);
    expect(scanRequest({ text: '编号 213800001111 与 1380000111' }, [])).toEqual([]);
  });

  it('finds registered identifier formats everywhere: content, tool arguments, tool definitions and keys', () => {
    const body = {
      model: 'cloud',
      messages: [
        { role: 'system', content: '你是助手' },
        { role: 'assistant', tool_calls: [{ function: { name: 'x', arguments: '{"patient":"SYN00000001"}' } }] },
        { role: 'tool', content: [{ type: 'text', text: '结果 SYN00000002' }] },
      ],
      tools: [{ function: { description: '例如 SYN00000003' } }],
      metadata: { SYN00000004: true },
    };
    expect(scanRequest(body, FORMATS)).toEqual([{ rule: 'synth-mrn', count: 4 }]);
  });

  it('handles and ordinary clinical text pass', () => {
    expect(scanRequest({ text: '患者 h_abcdefghijklmnopqrst 血钾 3.2 mmol/L，床位 C3-07', n: 3.2 }, FORMATS)).toEqual([]);
    expect(scanRequest({ phone: 13800001111 }, [])).toEqual([{ rule: 'cn-mobile', count: 1 }]); // numbers are scanned too
  });

  it('several rules in one request are all reported', () => {
    expect(scanRequest({ a: `${ID} 13800001111 SYN12345678` }, FORMATS).map((h) => h.rule).toSorted()).toEqual(['cn-id', 'cn-mobile', 'synth-mrn']);
  });

  it('refuses bad registered formats', () => {
    expect(() => compileFormats([{ name: 'Bad Name', pattern: 'x' }])).toThrow();
    expect(() => compileFormats([{ name: 'empty', pattern: 'a*' }])).toThrow(/empty/);
    expect(() => compileFormats([{ name: 'broken', pattern: '(' }])).toThrow();
    expect(() => compileFormats([{ name: 'long', pattern: 'x'.repeat(201) }])).toThrow();
    expect(() => compileFormats([{ name: 'flag', pattern: 'x', ignoreCase: 'yes' }])).toThrow();
    expect(() => compileFormats(Array.from({ length: 21 }, (_, i) => ({ name: `f${i}`, pattern: 'x' })))).toThrow();
  });
});

describe('NFR-PERF-003 规则判定耗时（规格 013 AC8）', () => {
  it('a ~32k-token request (128 KiB of text) is checked in under 30 ms (median of 20 runs)', () => {
    const chunk = '患者 C3-07 血钾 3.2 mmol/L，复查后调整补钾剂量；h_abcdefghijklmnopqrst 的检验结果见上。';
    const messages = Array.from({ length: 64 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: chunk.repeat(Math.ceil(2048 / chunk.length)) }));
    const body = { model: 'cloud', messages };
    expect(JSON.stringify(body).length).toBeGreaterThan(128 * 1024);
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      expect(scanRequest(body, FORMATS)).toEqual([]);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    // The median, not P95: this runs beside hundreds of other tests (P95 and 20 concurrent sessions: benchmark in 4.4).
    expect(times[10]!).toBeLessThan(30);
  });
});

const hits = (text: string, formats = FORMATS) => scanRequest({ text }, formats);

describe('REQ-EGR-002 出域规则的书写变体（规格 013 安全审查 H1 / M4 / L3）', () => {
  it('grouped numbers followed by another number group are still found', () => {
    expect(hits('电话 138 1234 5678 35 岁')).toEqual([{ rule: 'cn-mobile', count: 1 }]);
    expect(hits('138-1234-5678-0')).toEqual([{ rule: 'cn-mobile', count: 1 }]);
    expect(hits(`${ID.slice(0, 6)} ${ID.slice(6, 14)} ${ID.slice(14)} 35`)).toEqual([{ rule: 'cn-id', count: 1 }]);
    expect(hits(`${ID.slice(0, 6)}-${ID.slice(6, 10)}-${ID.slice(10, 14)}-${ID.slice(14)}`)).toEqual([{ rule: 'cn-id', count: 1 }]);
  });

  it('other separators, format characters and digits of other scripts are normalised', () => {
    for (const t of ['138/1234/5678', '138_1234_5678', '138–1234–5678', '138，1234，5678', '138​1234​5678', '1381234­5678', '𝟏𝟑𝟖𝟎𝟎𝟎𝟎𝟏𝟏𝟏𝟏', '١٣٨٠٠٠٠١١١١', '①③⑧⓪⓪⓪⓪①①①①']) {
      expect(hits(t), t).toEqual([{ rule: 'cn-mobile', count: 1 }]);
    }
  });

  it('registered formats are found across separators and format characters, and inside fake handles', () => {
    for (const t of ['SYN 12345678', 'SYN-12345678', 'S​YN12345678', 'SYN 1234 5678']) expect(hits(t), t).toEqual([{ rule: 'synth-mrn', count: 1 }]);
    const ci = compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}', ignoreCase: true }]);
    expect(hits('h_syn23456723aaaaaaaaa', ci)).toEqual([{ rule: 'synth-mrn', count: 1 }]);
  });

  it('JSON text inside strings (tool call arguments) is decoded, \\u escapes included, without double counting', () => {
    const args = JSON.stringify({ patient: 'ＳＹＮ１２３４５６７８' }); // contains raw characters
    const escaped = '{"phone":"\\u0031\\u0033\\u0038\\u0030\\u0030\\u0030\\u0030\\u0031\\u0031\\u0031\\u0031"}';
    expect(scanRequest({ tool_calls: [{ function: { arguments: args } }] }, FORMATS)).toEqual([{ rule: 'synth-mrn', count: 1 }]);
    expect(scanRequest({ tool_calls: [{ function: { arguments: escaped } }] }, [])).toEqual([{ rule: 'cn-mobile', count: 1 }]);
    expect(scanRequest({ text: 'raw \\u0031\\u0033\\u0038\\u0030\\u0030\\u0030\\u0030\\u0031\\u0031\\u0031\\u0031' }, [])).toEqual([{ rule: 'cn-mobile', count: 1 }]);
  });

  it('long digit runs, dates, ids and lab series are not split into windows', () => {
    for (const t of ['订单号 1381234567890123', '2026-01-03 06:05:00', 'Na 137 139 141 143 K 3.2 3.5', '3fa85f64-5717-4562-b3fc-2c963f66afa6', '金额 1,381,234,567 元', '体重 138 1234']) expect(hits(t, []), t).toEqual([]);
  });
});
