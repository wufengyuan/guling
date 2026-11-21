// A throwaway X.509 PKI for tests, generated in memory at test time (no key material in the repository, no openssl, no
// dependency): a minimal DER encoder for an ECDSA P-256 root and leaf certificates with IP / DNS subjectAltNames.
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

const len = (n: number): Buffer => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
const tlv = (tag: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
/** DER INTEGER, minimal (a random serial starting 0x00 0x0X would be non-minimal: OpenSSL's "illegal padding"). */
const int = (raw: Buffer) => {
  let b = raw;
  while (b.length > 1 && b[0] === 0 && (b[1]! & 0x80) === 0) b = b.subarray(1);
  return tlv(0x02, b[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
};
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const octets = (b: Buffer) => tlv(0x04, b);
const bits = (b: Buffer) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, 'utf8'));
function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split('.').map(Number) as [number, number, ...number[]];
  const out = [40 * a + b];
  for (const n of rest) {
    const chunk: number[] = [];
    let v = n;
    do {
      chunk.unshift(v & 0x7f);
      v >>= 7;
    } while (v > 0);
    for (let i = 0; i < chunk.length - 1; i++) chunk[i]! |= 0x80;
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}
function time(d: Date): Buffer {
  const s = d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';
  return tlv(0x17, Buffer.from(s));
}
const name = (cn: string) => seq(set(seq(oid('2.5.4.3'), utf8(cn))));
const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));

export interface Issued {
  certPem: string;
  keyPem: string;
  key: KeyObject;
}

function issue(subject: string, issuer: { cn: string; key: KeyObject } | undefined, opts: { ca: boolean; ips?: string[]; dns?: string[]; days?: number }): Issued {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const now = Date.now();
  const exts: Buffer[] = [seq(oid('2.5.29.19'), bool(true), octets(opts.ca ? seq(bool(true)) : seq()))];
  if (opts.ca) exts.push(seq(oid('2.5.29.15'), bool(true), octets(tlv(0x03, Buffer.from([0x01, 0x06])))));
  const sans = [...(opts.ips ?? []).map((ip) => tlv(0x87, Buffer.from(ip.split('.').map(Number)))), ...(opts.dns ?? []).map((d) => tlv(0x82, Buffer.from(d)))];
  if (sans.length > 0) exts.push(seq(oid('2.5.29.17'), octets(seq(...sans))));
  if (!opts.ca) exts.push(seq(oid('2.5.29.37'), octets(seq(oid('1.3.6.1.5.5.7.3.1'), oid('1.3.6.1.5.5.7.3.2')))));
  const tbs = seq(
    tlv(0xa0, int(Buffer.from([2]))),
    int(randomBytes(12)),
    ECDSA_SHA256,
    name(issuer?.cn ?? subject),
    seq(time(new Date(now - 60_000)), time(new Date(now + (opts.days ?? 1) * 86_400_000))),
    name(subject),
    publicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, seq(...exts)),
  );
  const signature = sign('sha256', tbs, issuer?.key ?? privateKey);
  const der = seq(tbs, ECDSA_SHA256, bits(signature));
  const certPem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')}\n-----END CERTIFICATE-----\n`;
  return { certPem, keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), key: privateKey };
}

export interface TestPki {
  ca: Issued;
  leaf(opts: { ips?: string[]; dns?: string[]; cn?: string }): Issued;
}

export function testPki(cn = 'guling-test-ca'): TestPki {
  const ca = issue(cn, undefined, { ca: true, days: 2 });
  return { ca, leaf: (o) => issue(o.cn ?? 'leaf', { cn, key: ca.key }, { ca: false, ...(o.ips ? { ips: o.ips } : {}), ...(o.dns ? { dns: o.dns } : {}) }) };
}
