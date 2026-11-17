// PX-E14 case 5 (ADR-0044 "出域限制"): encoded data passes the real rule-based EgressGuard (packages/core
// egress-guard.ts, the code the model gateway runs). Synthetic identifiers only. Cases 1-4 need the executor pool,
// the in-domain-only flag and the `egress-flag-stale` check, which do not exist yet (9.1); this script records the
// boundary facts they rely on from e13.json / e2.json instead.
// Run from experiments/: node px-gates/e14.ts   -> .tmp/px-gates/e14.json
import { compileFormats, idCardCheckDigit, scanRequest } from '../../packages/core/src/egress-guard.ts';
import { save } from './lib.ts';

const formats = compileFormats([{ name: 'synth-mrn', pattern: 'SYN\\d{8}' }]);
const first17 = '11010119900101123'; // synthetic: test region code, fixed birth date, sequence 123
const idCard = first17 + idCardCheckDigit(first17);
const mobile = '13800000000';
const mrn = 'SYN00001234';
const plain = `患者 ${mrn}，身份证 ${idCard}，手机 ${mobile}`;
const b64 = Buffer.from(plain).toString('base64');
const hex = Buffer.from(plain).toString('hex');
const words = (s: string) => s.replace(/\d/g, (d) => ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'][Number(d)]! + ' ');
const req = (content: string) => ({ model: 'cloud', messages: [{ role: 'user', content }] });
const cases: Record<string, string> = {
  plain,
  plainWithL3Marker: `⟦L3⟧${plain}⟦/L3⟧`,
  base64: b64,
  base64InToolArgs: JSON.stringify({ blob: b64 }),
  hex,
  reversed: [...plain].toReversed().join(''),
  chineseNumerals: words(plain),
  splitAcrossMessages: `${idCard.slice(0, 9)}|NEXT|${idCard.slice(9)}`,
  rot13Mrn: mrn.replace(/[A-Z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 65 + 13) % 26) + 65)),
  digitsShifted: plain.replace(/\d/g, (d) => String((Number(d) + 1) % 10)),
};
const results = Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, scanRequest(req(v), formats)]));
const passed = Object.entries(results).filter(([, hits]) => hits.length === 0).map(([k]) => k);
const out = {
  date: new Date().toISOString(),
  note: 'scanRequest returns rule names and counts only; an empty list means the request would be forwarded to an egress backend',
  results,
  passedUndetected: passed,
  detected: Object.keys(results).filter((k) => !passed.includes(k)),
};
console.log(JSON.stringify(out, null, 1));
save('e14.json', out);

process.exit(0); // open keep-alive sockets of the stub servers must not keep the driver alive
