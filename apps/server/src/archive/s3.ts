// Minimal S3 client for the WORM archive (spec 018 design "S3 适配器"): path-style, AWS SigV4 with a signed payload
// hash, 10 s timeout, `redirect: 'error'`, bounded response bodies. Errors carry the status and S3 error code only.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { ArchiveStore, ObjectHead, ObjectVersion, ProbeResult } from '@guling/core';

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
}

export class S3Error extends Error {
  override name = 'S3Error';
  readonly status: number;
  readonly s3Code: string | undefined;
  constructor(op: string, status: number, s3Code: string | undefined) {
    super(`S3 ${op}: HTTP ${status}${s3Code === undefined ? '' : ` ${s3Code}`}`);
    this.status = status;
    this.s3Code = s3Code;
  }
}

const SMALL = 1024 * 1024;
const OBJECT = 17 * 1024 * 1024;
const sha256hex = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data, 'utf8').digest();
/** RFC 3986 encoding (AWS: every byte except unreserved). */
export const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
export const s3Date = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

export interface SignInput {
  method: string;
  host: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  payloadHash: string;
  now: Date;
  region: string;
  accessKey: string;
  secretKey: string;
  service?: string;
}

/** AWS Signature Version 4: returns the headers to send (lower-case names), `authorization` included. */
export function signV4(i: SignInput): Record<string, string> {
  const amzDate = i.now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const service = i.service ?? 's3';
  const headers: Record<string, string> = { host: i.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': i.payloadHash };
  for (const [k, v] of Object.entries(i.headers)) headers[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ');
  const canonPath = i.path.split('/').map(uriEncode).join('/');
  const qs = Object.keys(i.query)
    .toSorted()
    .map((k) => `${uriEncode(k)}=${uriEncode(i.query[k]!)}`)
    .join('&');
  const names = Object.keys(headers).toSorted();
  const canonical = [i.method, canonPath, qs, names.map((n) => `${n}:${headers[n]}\n`).join(''), names.join(';'), i.payloadHash].join('\n');
  const scope = `${date}/${i.region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  let key = hmac(`AWS4${i.secretKey}`, date);
  for (const part of [i.region, service, 'aws4_request']) key = hmac(key, part);
  const signature = createHmac('sha256', key).update(toSign, 'utf8').digest('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${i.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return headers;
}

async function readLimited(res: Response, max: number): Promise<Buffer> {
  if (res.body === null) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    n += chunk.length;
    if (n > max) throw new Error('S3 response body exceeds its limit');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

const xmlText = (s: string) => s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
const tag = (xml: string, name: string) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m === null ? undefined : xmlText(m[1]!);
};

interface Response2 {
  status: number;
  headers: Headers;
  body: Buffer;
}

export class S3ArchiveStore implements ArchiveStore {
  private readonly config: S3Config;
  private readonly url: URL;
  private readonly fetchImpl: typeof fetch;
  constructor(config: S3Config, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.url = new URL(config.endpoint);
    this.fetchImpl = fetchImpl;
  }

  private async request(method: string, key: string | undefined, opts: { query?: Record<string, string>; headers?: Record<string, string>; body?: Buffer; max?: number } = {}): Promise<Response2> {
    const body = opts.body ?? Buffer.alloc(0);
    const path = `/${this.config.bucket}${key === undefined ? '' : `/${key}`}`;
    const query = opts.query ?? {};
    const headers = signV4({ method, host: this.url.host, path, query, headers: opts.headers ?? {}, payloadHash: sha256hex(body), now: new Date(), region: this.config.region, accessKey: this.config.accessKey, secretKey: this.config.secretKey });
    delete headers.host;
    const qs = Object.keys(query)
      .toSorted()
      .map((k) => `${uriEncode(k)}=${uriEncode(query[k]!)}`)
      .join('&');
    const res = await this.fetchImpl(`${this.url.origin}${path.split('/').map(uriEncode).join('/')}${qs === '' ? '' : `?${qs}`}`, {
      method,
      headers,
      ...(method === 'GET' || method === 'HEAD' ? {} : { body }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    const data = method === 'HEAD' ? Buffer.alloc(0) : await readLimited(res, opts.max ?? SMALL);
    return { status: res.status, headers: res.headers, body: data };
  }

  private fail(op: string, r: Response2): never {
    throw new S3Error(op, r.status, tag(r.body.toString('utf8'), 'Code'));
  }

  async head(key: string, versionId?: string): Promise<ObjectHead | undefined> {
    const r = await this.request('HEAD', key, { query: versionId === undefined ? {} : { versionId }, headers: { 'x-amz-checksum-mode': 'ENABLED' } });
    if (r.status === 404) return undefined;
    if (r.status !== 200) this.fail('HEAD', r);
    const until = r.headers.get('x-amz-object-lock-retain-until-date');
    return {
      versionId: r.headers.get('x-amz-version-id') ?? '',
      etag: r.headers.get('etag') ?? '',
      checksum: r.headers.get('x-amz-checksum-sha256') ?? undefined,
      lockMode: r.headers.get('x-amz-object-lock-mode') ?? undefined,
      retainUntil: until === null ? undefined : new Date(until),
    };
  }

  async put(key: string, bytes: Buffer, opts: { retainUntil: Date; checksum: string }): Promise<{ versionId: string; etag: string } | 'exists'> {
    const r = await this.request('PUT', key, {
      body: bytes,
      headers: {
        'content-type': key.endsWith('.pem') ? 'application/x-pem-file' : 'application/x-ndjson',
        'x-amz-object-lock-mode': 'COMPLIANCE',
        'x-amz-object-lock-retain-until-date': s3Date(opts.retainUntil),
        'x-amz-checksum-sha256': opts.checksum,
        'if-none-match': '*',
      },
    });
    if (r.status === 412) return 'exists';
    if (r.status !== 200) this.fail('PUT', r);
    const versionId = r.headers.get('x-amz-version-id');
    if (versionId === null || versionId === '') throw new Error('S3 PUT returned no version id (versioning off?)');
    return { versionId, etag: r.headers.get('etag') ?? '' };
  }

  async listVersions(prefix: string): Promise<ObjectVersion[]> {
    const out: ObjectVersion[] = [];
    let marker: { key: string; version: string } | undefined;
    for (let page = 0; page < 10_000; page++) {
      const query: Record<string, string> = { versions: '', prefix, 'max-keys': '1000' };
      if (marker !== undefined) Object.assign(query, { 'key-marker': marker.key, 'version-id-marker': marker.version });
      const r = await this.request('GET', undefined, { query });
      if (r.status !== 200) this.fail('ListObjectVersions', r);
      const xml = r.body.toString('utf8');
      for (const m of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
        out.push({ key: tag(m[2]!, 'Key') ?? '', versionId: tag(m[2]!, 'VersionId') ?? '', etag: tag(m[2]!, 'ETag') ?? '', deleteMarker: m[1] === 'DeleteMarker' });
      }
      if (tag(xml, 'IsTruncated') !== 'true') return out;
      const key = tag(xml, 'NextKeyMarker');
      const version = tag(xml, 'NextVersionIdMarker');
      if (key === undefined || version === undefined) throw new Error('S3 ListObjectVersions truncated without markers');
      marker = { key, version };
    }
    throw new Error('S3 ListObjectVersions: too many pages');
  }

  async get(key: string, versionId: string): Promise<Buffer> {
    const r = await this.request('GET', key, { query: { versionId }, max: OBJECT });
    if (r.status !== 200) this.fail('GET', r);
    return r.body;
  }

  private async deleteVersion(key: string, versionId: string): Promise<number> {
    return (await this.request('DELETE', key, { query: { versionId } })).status;
  }

  /** AC5 probe with the archiver's own identity; every step must hold, otherwise the round neither archives nor purges. */
  async probe(): Promise<ProbeResult> {
    const lock = await this.request('GET', undefined, { query: { 'object-lock': '' } });
    const lockXml = lock.body.toString('utf8');
    if (lock.status !== 200 || tag(lockXml, 'ObjectLockEnabled') !== 'Enabled' || tag(lockXml, 'Mode') !== 'COMPLIANCE') return { ok: false, step: `bucket-lock-config (HTTP ${lock.status})` };
    const versioning = await this.request('GET', undefined, { query: { versioning: '' } });
    if (versioning.status !== 200 || tag(versioning.body.toString('utf8'), 'Status') !== 'Enabled') return { ok: false, step: `bucket-versioning (HTTP ${versioning.status})` };
    const key = `probe/${randomBytes(8).toString('hex')}`;
    const bytes = Buffer.from(`guling worm probe ${new Date().toISOString()}\n`);
    const until = new Date(Math.ceil((Date.now() + 86_400_000) / 1000) * 1000);
    const put = await this.put(key, bytes, { retainUntil: until, checksum: createHash('sha256').update(bytes).digest('base64') });
    if (put === 'exists') return { ok: false, step: 'probe-put' };
    const head = await this.head(key, put.versionId);
    if (head?.lockMode !== 'COMPLIANCE' || head.retainUntil === undefined || head.retainUntil.getTime() < until.getTime() - 1000) return { ok: false, step: 'probe-retention-headers' };
    const del = await this.deleteVersion(key, put.versionId);
    if (del < 400) return { ok: false, step: 'delete-version-allowed' };
    const again = await this.request('GET', key, { query: { versionId: put.versionId } });
    if (again.status !== 200 || !again.body.equals(bytes)) return { ok: false, step: 'probe-read-after-delete' };
    const shorter = Buffer.from(`<Retention xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Mode>COMPLIANCE</Mode><RetainUntilDate>${s3Date(new Date(Date.now() + 3_600_000))}</RetainUntilDate></Retention>`);
    const shorten = await this.request('PUT', key, { query: { retention: '', versionId: put.versionId }, body: shorter, headers: { 'content-md5': createHash('md5').update(shorter).digest('base64'), 'content-type': 'application/xml' } });
    if (shorten.status < 400) return { ok: false, step: 'shorten-retention-allowed' };
    const after = await this.head(key, put.versionId);
    if (after?.retainUntil === undefined || after.retainUntil.getTime() < until.getTime() - 1000) return { ok: false, step: 'retention-shortened' };
    const bucket = await this.request('DELETE', undefined);
    if (bucket.status < 400) return { ok: false, step: 'delete-bucket-allowed' };
    return { ok: true };
  }

  async cleanupExpiredProbes(): Promise<number> {
    let removed = 0;
    for (const v of await this.listVersions('probe/')) {
      if (v.deleteMarker) continue;
      const h = await this.head(v.key, v.versionId);
      if (h?.retainUntil !== undefined && h.retainUntil.getTime() < Date.now()) {
        const status = await this.deleteVersion(v.key, v.versionId);
        if (status < 300) removed++;
      }
    }
    return removed;
  }
}
