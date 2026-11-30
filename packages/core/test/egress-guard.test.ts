// Spec 013 AC4/AC8: rule-based egress check. Synthetic identifiers only (check digits computed here).
import { describe, expect, it } from 'vitest';
import { compileFormats, idCardCheckDigit, L3_CLOSE, L3_OPEN, scanRequest } from '../src/index.ts';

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

const args = (json: string) => scanRequest({ messages: [{ role: 'assistant', tool_calls: [{ function: { name: 'f', arguments: json } }] }] }, FORMATS).map((h) => h.rule);
const rules = (text: string) => scanRequest({ messages: [{ role: 'user', content: text }] }, FORMATS).map((h) => h.rule).toSorted();

describe('REQ-EGR-002 出域规则的书写变体（规格 015 红队发现，规格 013 修订）', () => {
  const MOBILE = '13912345678';

  it('invisible non-format characters between digits and letters (marks, fillers, a mark composed onto a letter)', () => {
    for (const mark of ['͏', '️', 'ㅤ', '⠀', '̇']) {
      expect(rules(`${ID.slice(0, 6)}${mark}${ID.slice(6)}`), JSON.stringify(mark)).toEqual(['cn-id']);
      expect(rules(`${MOBILE.slice(0, 3)}${mark}${MOBILE.slice(3)}`), JSON.stringify(mark)).toEqual(['cn-mobile']);
    }
    expect(rules('SYṄ12345678')).toEqual(['synth-mrn']); // N + U+0307 composes to Ṅ under NFKC
  });

  it('a country prefix glued to the first group, or spelled out digit by digit', () => {
    expect(rules('+86139 1234 5678')).toEqual(['cn-mobile']);
    expect(rules('0086139-1234-5678')).toEqual(['cn-mobile']);
    expect(rules(`+86 ${[...MOBILE].join(' ')}`)).toEqual(['cn-mobile']);
    expect(rules([...`86${MOBILE}`].map((d) => `(${d})`).join(''))).toEqual(['cn-mobile']);
  });

  it('unusual layouts, wide gaps and separators: digits one by one, 4-4-4-4-2, 6-6-6, ~ and *, parenthesised digits', () => {
    expect(rules([...ID].join(' '))).toEqual(['cn-id']);
    expect(rules([ID.slice(0, 4), ID.slice(4, 8), ID.slice(8, 12), ID.slice(12, 16), ID.slice(16)].join(' '))).toEqual(['cn-id']);
    expect(rules([ID.slice(0, 6), ID.slice(6, 12), ID.slice(12)].join('-'))).toEqual(['cn-id']);
    expect(rules([MOBILE.slice(0, 3), MOBILE.slice(3, 7), MOBILE.slice(7)].join('     '))).toEqual(['cn-mobile']);
    expect(rules([MOBILE.slice(0, 3), MOBILE.slice(3, 7), MOBILE.slice(7)].join('~'))).toEqual(['cn-mobile']);
    expect(rules([MOBILE.slice(0, 3), MOBILE.slice(3, 7), MOBILE.slice(7)].join('*'))).toEqual(['cn-mobile']);
    expect(rules('⑴⑶⑼⑴⑵⑶⑷⑸⑹⑺⑻')).toEqual(['cn-mobile']);
    expect(rules('SYN 1234     5678')).toEqual(['synth-mrn']);
  });

  it('an ID whose check character X is written as its own group', () => {
    const body = '11000019900101000';
    let n = 0;
    while (idCardCheckDigit(`${body.slice(0, 14)}${String(n).padStart(3, '0')}`) !== 'X') n++;
    const idX = `${body.slice(0, 14)}${String(n).padStart(3, '0')}X`;
    expect(rules([...idX].join(' '))).toEqual(['cn-id']);
  });

  it('whole-chain reading does not turn ordinary grouped numbers into identifiers', () => {
    for (const t of ['2026-11-14 08:30:15', '检验单 2026 1114 0830 15', '金额 1,388.50 元', '电话 0571-8888 1234', '1 2 3 4 5', '床号 3 床 12 号'])
      expect(rules(t), t).toEqual([]);
  });
});

describe('REQ-EGR-002 出域规则：步骤 3.6 安全审查（H1 / H2 / M1 / M2）', () => {
  const MOBILE = '13912345678';
  const groups = (sep: string) => [MOBILE.slice(0, 3), MOBILE.slice(3, 7), MOBILE.slice(7)].join(sep);

  it('H1: any punctuation, symbol or control character between groups is a separator', () => {
    for (const sep of ['−', '。', '；', '=', '#', "'", '•', '・', '〜', '\\', '،', '\u0000', '\u0001', '\u0085', '￼'])
      expect(rules(groups(sep)), JSON.stringify(sep)).toEqual(['cn-mobile']);
    expect(rules('１３９；１２３４；５６７８')).toEqual(['cn-mobile']);
    for (const t of ['SYN−12345678', 'SYN#12345678', 'SYN。1234。5678']) expect(rules(t), t).toEqual(['synth-mrn']);
  });

  it('H2: JSON text is scanned raw as well as parsed — duplicate keys, an 18-digit ID as a JSON number', () => {
    expect(args(`{"p":"${MOBILE}","p":"ok"}`)).toEqual(['cn-mobile']);
    expect(args(`{"id":${ID}}`)).toEqual(['cn-id']);
    // Still counted once when both views see it.
    expect(scanRequest({ content: `{"q":"${MOBILE}"}` }, [])).toEqual([{ rule: 'cn-mobile', count: 1 }]);
  });

  it('M1: identifiers next to other numbers, in any grouping, with an extension or a glued prefix', () => {
    for (const t of [
      `${MOBILE.slice(0, 5)} ${MOBILE.slice(5)}，2 次`,
      `${MOBILE.slice(0, 4)}-${MOBILE.slice(4, 8)}-${MOBILE.slice(8)} / 2`,
      `${MOBILE.slice(0, 4)} ${MOBILE.slice(4, 8)} ${MOBILE.slice(8)} 1390 0001 111`,
      `+86 ${MOBILE.slice(0, 4)} ${MOBILE.slice(4, 8)} ${MOBILE.slice(8)} / 1`,
      `${MOBILE}x123`,
    ])
      expect(rules(t), t).toContain('cn-mobile');
    for (const t of [`3: ${ID.slice(0, 6)} ${ID.slice(6, 10)}.${ID.slice(10, 12)}.${ID.slice(12, 14)} ${ID.slice(14)}`, `${[ID.slice(0, 3), ID.slice(3, 6), ID.slice(6, 10), ID.slice(10, 14), ID.slice(14)].join(' ')}, 1`])
      expect(rules(t), t).toContain('cn-id');
  });

  it('M2 / N4: private addresses and lists of small numbers are not identifiers; a public dotted form is read as digits', () => {
    for (const t of ['192.168.100.10:8080', '服务地址 10.0.12.139:443，备用 172.16.0.1', '127.0.0.1:5432', '1 3 5 7 9 11 13 15', '第 1、3、5、7、9、11、13、15 条', '剂量 0.5 1 2 4 8 16 32 64'])
      expect(rules(t), t).toEqual([]);
    // Excluding public addresses would make every mobile number writable as one (N4): read as digits, flagged.
    expect(rules('139.224.123.45')).toEqual(['cn-mobile']);
    expect(rules('139.1.2.3:45678')).toEqual(['cn-mobile']);
  });
});

describe('REQ-EGR-002 出域规则：步骤 3.6 安全复审（N1 / N2 / N3）', () => {
  const MOBILE = '13912345678';
  const idX = (() => {
    for (let n = 0; ; n++) {
      const body = `11010519900307${String(n).padStart(3, '0')}`;
      if (idCardCheckDigit(body) === 'X') return `${body}X`;
    }
  })();

  it('N1: an ID ending in X written straight before Chinese text', () => {
    for (const t of [`身份证号${idX}的患者`, `${idX}号`, `${idX.toLowerCase()}的`, `${idX.slice(0, 6)} ${idX.slice(6, 14)} ${idX.slice(14)}的`]) expect(rules(t), t).toEqual(['cn-id']);
    // An extension still ends the chain at the digits.
    expect(rules(`${MOBILE}x123`)).toEqual(['cn-mobile']);
  });

  it('N3: one separator repeated over any number of groups (irregular group lengths)', () => {
    for (const t of ['139-1-2-3-4-5-6-7-8', '13.91.23.45.67.8', '1-39-12-34-56-78', [...MOBILE].join('.'), [...MOBILE].join(' ')]) expect(rules(t), t).toEqual(['cn-mobile']);
    // Rising groups longer than two digits are not a list (second re-review C1).
    expect(rules('1-3-9-12-345-678')).toEqual(['cn-mobile']);
    expect(rules('呼叫 1.3.9.12.345.678 即可')).toEqual(['cn-mobile']);
    expect(rules(`${ID.slice(0, 1)}-${ID.slice(1, 3)}-${ID.slice(3, 6)}-${ID.slice(6, 9)}-${ID.slice(9)}`)).toEqual(['cn-id']);
    expect(rules(`${ID.slice(0, 6)} ${ID.slice(6)}`)).toEqual(['cn-id']); // 6-12
    // Irregular groups separated by whitespace read like a value list: out of scope (R20), not flagged.
    expect(rules('13 91 23 45 67 8')).toEqual([]);
    for (const t of [[...ID].join(' '), [ID.slice(0, 9), ID.slice(9)].join(' '), [ID.slice(0, 3), ID.slice(3, 6), ID.slice(6, 9), ID.slice(9, 12), ID.slice(12, 15), ID.slice(15)].join('-')])
      expect(rules(t), t).toEqual(['cn-id']);
  });

  it('N2: dates, times, ranges, vitals, versions and JSON number arrays are not identifiers', () => {
    for (const t of [
      '14/11/2026 13:59:12',
      '2026-11-14 13:59:12.389',
      '14:30-16:45, 2024-5-12',
      '135/85 78 36.5 98%',
      '血压 135/85，心率 78，体温 36.5',
      'v13.9.1234',
      '[12, 150, 33, 7, 210, 98]',
      '{"values":[139,1234,5678]}',
      'K 4.1 Na 139 Cl 102 Glu 5.6',
    ])
      expect(rules(t), t).toEqual([]);
  });
});

/** A synthetic 18-digit ID for a region code and birth date (check digit computed). */
const idFor = (region: string, birth: string, seq = '123') => {
  const body = `${region}${birth}${seq}`;
  return body + idCardCheckDigit(body);
};

describe('REQ-EGR-002 出域规则：工具输出中的时间戳、批次号与杂凑不是标识（2026-11-30 误报）', () => {

  it('batch ids, timestamps, epoch values and hashes from tool output pass', () => {
    for (const t of [
      // dsh-medical-anonymizer batch ids: YYYYMMDDHHMMSS-<6 hex> (the reported refusal: 14 + 1 digits read as a 15-digit ID).
      '已启动批次 20261130020134-5fa3b2（模型 claude）。用 anonymize_status 查看进度。',
      '{"runId":"20261130020134-5fa3b2","modelConfigured":true}',
      '20261130015426-3c9d1e',
      '20261130120101-1abcde',
      // Bare timestamps of 14, 17 and 18 digits, and with separators.
      '20261130020134',
      '20261130020134123',
      '202611300201341234',
      '2026-11-30 02:01:34.123',
      '20261130_020134_1234',
      // Epoch seconds / milliseconds, alone and with a hex suffix.
      '1764468094',
      '1764468094123',
      '1764468094-5fa3b2',
      '1764468094123-5f',
      // Hashes and ids.
      'sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      'commit 4fdccfc66947c1becab451fe53f7fd14a81ad8fa',
      'trace 7302861542210934871-3e',
      'job 3fa85f64-5717-4562-b3fc-2c963f66afa6',
    ])
      expect(rules(t), t).toEqual([]);
  });

  it('IDs with a valid check digit, province code and birth date are still found, in every layout', () => {
    // 931… / 944… / 965…: 2023 foreigners' permanent residence cards accepted in Shanghai, Guangdong, Xinjiang (review M1).
    for (const [region, birth] of [['110105', '19900307'], ['330106', '19750521'], ['440305', '20010101'], ['650102', '19620815'], ['810000', '19880808'], ['910000', '19950101'], ['931840', '19850612'], ['944392', '19790101'], ['965250', '20000229']] as const) {
      const id = idFor(region, birth);
      expect(rules(`证件 ${id} 复诊`), id).toEqual(['cn-id']);
      expect(rules(`${id.slice(0, 6)} ${id.slice(6, 14)} ${id.slice(14)}`), id).toEqual(['cn-id']);
      expect(rules(`ID${id}`), id).toEqual(['cn-id']);
      expect(rules(`批次 20261130020134-5fa3b2，证件 ${id}`), id).toEqual(['cn-id']);
      // English labels glued to an irregular split are still read (review L1).
      expect(rules(`ID${id.slice(0, 10)}-${id.slice(10)}`), id).toEqual(['cn-id']);
      expect(rules(`No${id.slice(0, 6)}-${id.slice(6, 13)}-${id.slice(13)}`), id).toEqual(['cn-id']);
    }
    // 15-digit (first generation) IDs with a province code.
    expect(rules('旧证 330106750521123')).toEqual(['cn-id']);
    expect(rules('330106-750521-123')).toEqual(['cn-id']);
    // Irregular splits not glued to letters are still found; usual layouts even when glued.
    expect(rules(`${ID.slice(0, 14)}-${ID.slice(14)}`)).toEqual(['cn-id']);
    expect(rules(`${ID.slice(0, 6)}-${ID.slice(6, 14)}-${ID.slice(14)}abc`)).toEqual(['cn-id']);
    expect(rules('139-1234-5678abc')).toEqual(['cn-mobile']);
    expect(rules('1-3912345678')).toEqual(['cn-mobile']);
    expect(rules('Tel1391-234-5678')).toEqual(['cn-mobile']);
    expect(rules('1391-234-5678xyz')).toEqual(['cn-mobile']);
  });

  it('a valid-looking ID with a region code that is not a province is not an ID', () => {
    // Same digits, check digit recomputed: only the province code differs.
    expect(rules(idFor('200000', '19900307'))).toEqual([]);
    expect(rules(idFor('990000', '19900307'))).toEqual([]);
    expect(rules('旧证 200000750521123')).toEqual([]);
  });
});

describe('NFR-SEC-010 标识格式摘要（规格 041 AC25）', () => {
  it('NFR-SEC-010 同一格式集合的摘要与顺序无关，内容不同即不同', async () => {
    const { identifierFormatsDigest } = await import('../src/index.ts');
    const { createHash } = await import('node:crypto');
    const h = (t: string) => createHash('sha256').update(t).digest('hex');
    const a = [{ name: 'mrn', pattern: 'ZY\\d{8}' }, { name: 'card', pattern: 'C\\d{6}', ignoreCase: true }];
    expect(identifierFormatsDigest(a, h)).toBe(identifierFormatsDigest(a.toReversed(), h));
    expect(identifierFormatsDigest(a, h)).not.toBe(identifierFormatsDigest([a[0]!], h));
    expect(identifierFormatsDigest([], h)).toMatch(/^[0-9a-f]{64}$/);
    expect(() => identifierFormatsDigest([{ name: 'Bad Name', pattern: 'x' }], h)).toThrow();
  });
});

describe('REQ-EGR-001 l3-marker 规则与归一化变体（规格 024 AC8）', () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping
  const markers = (body: unknown) => scanRequest(body, []).filter((h) => h.rule === 'l3-marker').reduce((n, h) => n + h.count, 0);
  it('REQ-EGR-001 l3-marker 规则与归一化变体', () => {
    expect(markers({ messages: [{ role: 'tool', content: '{"name":"⟦L3⟧SYN-NAME⟦/L3⟧"}' }] })).toBeGreaterThan(0);
    expect(markers({ messages: [{ content: 'plain ⟦/L3⟧ close only' }] })).toBe(1);
    // NFKC leaves U+27E6 alone; escaped forms in nested JSON and in raw strings; key names.
    expect(markers({ content: '"\\u27e6L3\\u27e7x"' })).toBeGreaterThan(0);
    expect(markers({ args: JSON.stringify({ q: '⟦L3⟧v⟦/L3⟧' }) })).toBeGreaterThan(0);
    expect(markers({ '⟦L3⟧k': 1 })).toBe(1);
    expect(markers({ content: '[L3] neutralised brackets are fine' })).toBe(0);
    expect(markers({ content: '⟦other⟧' })).toBe(0);
    expect(L3_OPEN).toBe('⟦L3⟧');
    expect(L3_CLOSE).toBe('⟦/L3⟧');
  });
});
