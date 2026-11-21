// Spec 044 AC8 (design 2.6): the credential echo check over raw lines, decoded strings, tool lists and error objects.
// Synthetic sentinel credentials only.
import { describe, expect, it } from 'vitest';
import { credentialEchoes, ECHO_WALK_MAX_NODES, EchoWalkLimitError, stringsOf } from '../src/data-plugins/index.ts';

const SECRET = Buffer.from('synthetic-sentinel-Credential-01');
const secrets = [SECRET, Buffer.from('another-sentinel-pw-99')];
const b64 = (b: Buffer) => b.toString('base64');
const b64url = (b: Buffer) => b.toString('base64url');

describe('AC8 凭据回显', () => {
  it('NFR-SEC-008 结果、工具清单与错误对象中凭据的原文与各种编码形式均被拦截并作废', () => {
    const forms: Record<string, string> = {
      raw: SECRET.toString(),
      hexLower: SECRET.toString('hex'),
      hexUpper: SECRET.toString('hex').toUpperCase(),
      urlComponent: encodeURIComponent(SECRET.toString()),
      urlAll: Array.from(SECRET, (x) => `%${x.toString(16).padStart(2, '0').toUpperCase()}`).join(''),
      jsonEscape: Array.from(SECRET.toString(), (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''),
    };
    // base64 / base64url at three alignments: 0, 1 and 2 bytes of unknown data before the secret.
    for (const pre of ['', 'x', 'xy']) {
      forms[`b64-${pre.length}`] = b64(Buffer.concat([Buffer.from(pre), SECRET, Buffer.from('tail')]));
      forms[`b64url-${pre.length}`] = b64url(Buffer.concat([Buffer.from(`${pre}?>`), SECRET]));
    }
    for (const [name, form] of Object.entries(forms)) {
      // Inside a result text, a structuredContent value, an object key, a resource text and a raw JSON-RPC line.
      expect(credentialEchoes([`prefix ${form} suffix`], secrets), name).toBe(true);
      expect(credentialEchoes(stringsOf({ structuredContent: { rows: [{ [form]: 1 }] } }), secrets), `${name} key`).toBe(true);
      // The raw line as the server wrote it (a JSON escape stays one backslash in the line).
      expect(credentialEchoes([`{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"resource","resource":{"text":"${form.replace(/"/g, '')}"}}]}}`], secrets), `${name} line`).toBe(true);
    }
    // tools/list descriptions and input schemas, and JSON-RPC error objects.
    expect(credentialEchoes(stringsOf([{ name: 't', description: `use ${SECRET}`, inputSchema: {} }]), secrets)).toBe(true);
    expect(credentialEchoes(stringsOf({ error: { code: -32000, message: 'x', data: { hint: b64(SECRET) } } }), secrets)).toBe(true);
  });

  it('NFR-SEC-008 回显检查没有深度上限：深于 64 层的字符串同样被检查，节点数超限即抛出（安全审查 L6）', () => {
    const keys = [Buffer.from(SECRET)];
    let deep: unknown = { leaf: b64(SECRET) };
    for (let i = 0; i < 200; i++) deep = i % 2 === 0 ? [deep] : { n: deep };
    expect(credentialEchoes(stringsOf(deep), keys)).toBe(true);
    let deeper: unknown = 'x';
    for (let i = 0; i < 100_000; i++) deeper = [deeper];
    expect(() => [...stringsOf(deeper)]).not.toThrow();
    const wide = Array.from({ length: ECHO_WALK_MAX_NODES + 1 }, () => 1);
    expect(() => [...stringsOf(wide)]).toThrow(EchoWalkLimitError);
  });

  it('NFR-SEC-008 正常结果与短凭据无误报', () => {
    const benign = [JSON.stringify({ wards: [{ ward: 'W1', count: 7 }] }), '按病区统计合成患者人数。', 'P0001', 'c3ludGhldGlj', 'base64 of nothing'];
    expect(credentialEchoes(benign, secrets)).toBe(false);
    expect(credentialEchoes(['abc'], [Buffer.from('abc')])).toBe(false);
    expect(credentialEchoes(['x'], [])).toBe(false);
  });

  it('NFR-SEC-008 回显检查的开销（1 MiB、8 个凭据）', () => {
    const many = Array.from({ length: 8 }, (_, i) => Buffer.from(`synthetic-sentinel-${i}-0123456789`));
    const big = JSON.stringify({ rows: Array.from({ length: 12000 }, (_, i) => ({ id: `P${String(i).padStart(4, '0')}`, note: 'synthetic note text', v: i / 3 })) });
    expect(big.length).toBeGreaterThan(700_000);
    const t = performance.now();
    expect(credentialEchoes([big, ...stringsOf(JSON.parse(big))], many)).toBe(false);
    expect(performance.now() - t).toBeLessThan(5000);
  });
});
