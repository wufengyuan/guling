// Strict HTTP/1.1 request parser of the relay (spec 039 design 5; from the PX-E13 prototype). Anything ambiguous is
// refused before a byte is forwarded: bare CR / LF, obs-fold, CL + TE, duplicate CL, transfer codings other than
// `chunked`, chunk extensions and trailers, CONNECT, absolute-form targets, HTTP/1.0 and HTTP/2, Upgrade, Expect,
// more or fewer than one Host, and request targets with a query, percent-encoding, a fragment, dot segments or `//`.

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export class FramingError extends Error {
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

/** Reasons that indicate a smuggling attempt (they raise an alert at once, design 5 "计数与告警"). */
export const SMUGGLING_REASONS: ReadonlySet<string> = new Set([
  'bare-cr-or-lf', 'obs-fold', 'cl-and-te', 'duplicate-content-length', 'unsupported-transfer-encoding', 'bad-chunk-size',
  'trailers-refused', 'bad-chunk-terminator', 'host-header-count', 'upgrade-refused', 'connect-refused', 'bad-request-line',
]);

export interface ParsedRequest {
  method: string;
  /** Raw request target as received (origin-form, already checked). */
  target: string;
  headers: [string, string][];
  body: Buffer;
  close: boolean;
}

export interface ParseLimits {
  maxHeaderBytes: number;
  maxBodyBytes: number;
  /** Spec 040 `pkg` upstream: the npm scope separator `%2f` / `%2F` is the only percent-encoding allowed. */
  scopeEscape?: boolean;
}

export const MODEL_LIMITS: ParseLimits = { maxHeaderBytes: 16 * 1024, maxBodyBytes: 8 * 1024 * 1024 };
export const DP_LIMITS: ParseLimits = { maxHeaderBytes: 16 * 1024, maxBodyBytes: 1024 * 1024 };
/** `pkg` (spec 040 AC4): GET only, never a body. */
export const PKG_LIMITS: ParseLimits = { maxHeaderBytes: 16 * 1024, maxBodyBytes: 0, scopeEscape: true };

/** Design 5: origin-form only; no `?`, `%`, `#`, no `.` / `..` segments and no empty segment. */
export function checkTarget(target: string, scopeEscape = false): void {
  // eslint-disable-next-line no-control-regex -- control characters in the target are refused
  if (target.length > 2048 || /[\x00-\x20\x7f-\xff]/.test(target)) throw new FramingError(414, 'bad-target');
  if (!target.startsWith('/')) throw new FramingError(400, 'bad-target');
  // The only percent-encoding ever allowed is one npm scope separator right after `/@<scope>` (pkg upstream).
  const plain = scopeEscape ? target.replace(/^\/@[a-z0-9][a-z0-9._-]*%2[fF]/, '/@s/') : target;
  if (/[?#%]/.test(plain)) throw new FramingError(400, 'target-not-plain');
  const segments = target.slice(1).split('/');
  if (segments.some((s) => s === '.' || s === '..')) throw new FramingError(400, 'dot-segment');
  if (target !== '/' && segments.some((s) => s === '')) throw new FramingError(400, 'empty-segment');
}

/** Parses one request from the front of `buf`; undefined when more bytes are needed. Throws FramingError. */
export function parseRequest(buf: Buffer, limits: ParseLimits = MODEL_LIMITS): { req: ParsedRequest; used: number } | undefined {
  const { maxHeaderBytes: maxHeader, maxBodyBytes: maxBody } = limits;
  const end = buf.indexOf('\r\n\r\n');
  let area = (end < 0 ? buf.subarray(0, maxHeader) : buf.subarray(0, end + 4)).toString('latin1');
  if (end < 0 && area.endsWith('\r')) area = area.slice(0, -1);
  if (/\r(?!\n)|(?<!\r)\n/.test(area)) throw new FramingError(400, 'bare-cr-or-lf');
  if (end < 0) {
    if (buf.length > maxHeader) throw new FramingError(431, 'header-too-large');
    return undefined;
  }
  if (end > maxHeader) throw new FramingError(431, 'header-too-large');
  const lines = buf.subarray(0, end).toString('latin1').split('\r\n');
  const first = lines[0] ?? '';
  if (first.startsWith('CONNECT ')) throw new FramingError(405, 'connect-refused');
  const m = /^([A-Z]{1,16}) (\S+) HTTP\/1\.1$/.exec(first);
  if (!m) throw new FramingError(400, 'bad-request-line');
  const method = m[1]!;
  const target = m[2]!;
  checkTarget(target, limits.scopeEscape === true);
  const headers: [string, string][] = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith(' ') || line.startsWith('\t')) throw new FramingError(400, 'obs-fold');
    const i = line.indexOf(':');
    if (i <= 0) throw new FramingError(400, 'bad-header-line');
    const name = line.slice(0, i);
    if (!TOKEN.test(name)) throw new FramingError(400, 'bad-header-name');
    const value = line.slice(i + 1).replace(/^[ \t]+|[ \t]+$/g, '');
    // eslint-disable-next-line no-control-regex -- control characters in header values are refused
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) throw new FramingError(400, 'bad-header-value');
    headers.push([name.toLowerCase(), value]);
  }
  const all = (n: string) => headers.filter(([k]) => k === n).map(([, v]) => v);
  const cl = all('content-length');
  const te = all('transfer-encoding');
  if (cl.length > 1) throw new FramingError(400, 'duplicate-content-length');
  if (cl.length > 0 && te.length > 0) throw new FramingError(400, 'cl-and-te');
  if (te.length > 1 || (te.length === 1 && te[0]!.toLowerCase() !== 'chunked')) throw new FramingError(400, 'unsupported-transfer-encoding');
  if (all('upgrade').length > 0 || all('http2-settings').length > 0) throw new FramingError(400, 'upgrade-refused');
  if (all('host').length !== 1) throw new FramingError(400, 'host-header-count');
  if (all('expect').length > 0) throw new FramingError(417, 'expect-refused');
  const close = all('connection').join(',').toLowerCase().split(',').map((s) => s.trim()).includes('close');
  let pos = end + 4;
  let body: Buffer;
  if (te.length > 0) {
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      const le = buf.indexOf('\r\n', pos);
      if (le < 0) {
        if (buf.length - pos > 64) throw new FramingError(400, 'bad-chunk-size');
        return undefined;
      }
      const sizeLine = buf.subarray(pos, le).toString('latin1');
      if (!/^[0-9a-fA-F]{1,8}$/.test(sizeLine)) throw new FramingError(400, 'bad-chunk-size');
      const size = parseInt(sizeLine, 16);
      if (size === 0) {
        if (buf.length < le + 4) return undefined;
        if (buf.subarray(le + 2, le + 4).toString('latin1') !== '\r\n') throw new FramingError(400, 'trailers-refused');
        pos = le + 4;
        break;
      }
      total += size;
      if (total > maxBody) throw new FramingError(413, 'body-too-large');
      if (buf.length < le + 2 + size + 2) return undefined;
      parts.push(buf.subarray(le + 2, le + 2 + size));
      if (buf.subarray(le + 2 + size, le + 4 + size).toString('latin1') !== '\r\n') throw new FramingError(400, 'bad-chunk-terminator');
      pos = le + 4 + size;
    }
    body = Buffer.concat(parts);
  } else if (cl.length > 0) {
    if (!/^\d{1,10}$/.test(cl[0]!)) throw new FramingError(400, 'bad-content-length');
    const n = Number(cl[0]);
    if (n > maxBody) throw new FramingError(413, 'body-too-large');
    if (buf.length < pos + n) return undefined;
    body = buf.subarray(pos, pos + n);
    pos += n;
  } else body = Buffer.alloc(0);
  return { req: { method, target, headers, body: Buffer.from(body), close }, used: pos };
}
