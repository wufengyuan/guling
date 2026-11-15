// Spec 018 AC5 (T008): SigV4 against the AWS documentation vectors, `redirect: 'error'`, and the S3 adapter against an
// in-process fake S3 with object-lock semantics (headers, checksums, If-None-Match, versions, the WORM probe).
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S3ArchiveStore, signV4 } from '../src/archive/s3.ts';

const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const AWS = { accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', now: new Date('2013-05-24T00:00:00Z') };
const sigOf = (h: Record<string, string>) => /Signature=([0-9a-f]{64})/.exec(h.authorization!)![1];

describe('REQ-AUD-003 SigV4（AWS 文档示例为向量）', () => {
  it('GET object with a Range header', () => {
    const h = signV4({ ...AWS, method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', query: {}, headers: { range: 'bytes=0-9' }, payloadHash: EMPTY });
    expect(sigOf(h)).toBe('f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
    expect(h.authorization).toContain('SignedHeaders=host;range;x-amz-content-sha256;x-amz-date');
  });
  it('GET bucket lifecycle (empty query value)', () => {
    const h = signV4({ ...AWS, method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/', query: { lifecycle: '' }, headers: {}, payloadHash: EMPTY });
    expect(sigOf(h)).toBe('fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543');
  });
  it('GET bucket list with query parameters', () => {
    const h = signV4({ ...AWS, method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/', query: { 'max-keys': '2', prefix: 'J' }, headers: {}, payloadHash: EMPTY });
    expect(sigOf(h)).toBe('34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
  });
});

interface V {
  id: string;
  body: Buffer;
  mode: string | undefined;
  until: string | undefined;
  checksum: string;
  marker: boolean;
}

const headersOf = (v: V) => ({ 'x-amz-version-id': v.id, etag: `"${v.id}"`, 'x-amz-checksum-sha256': v.checksum, ...(v.mode ? { 'x-amz-object-lock-mode': v.mode } : {}), ...(v.until ? { 'x-amz-object-lock-retain-until-date': v.until } : {}) });

/** Fake S3: versioned bucket with COMPLIANCE locks; `faults` makes chosen probe steps misbehave. */
class FakeS3Server {
  objects = new Map<string, V[]>();
  requests: { method: string; url: string; headers: IncomingMessage['headers'] }[] = [];
  faults = new Set<string>();
  server!: Server;
  port = 0;
  private n = 0;
  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as { port: number }).port;
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    this.requests.push({ method: req.method!, url: req.url!, headers: req.headers });
    const url = new URL(req.url!, 'http://x');
    const parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
    const key = parts.slice(1).join('/');
    const q = url.searchParams;
    const send = (status: number, text = '', headers: Record<string, string> = {}) => {
      res.writeHead(status, headers);
      res.end(text);
    };
    if (!String(req.headers.authorization).startsWith('AWS4-HMAC-SHA256 Credential=archiver/')) return send(403, '<Error><Code>AccessDenied</Code></Error>');
    if (key === '') {
      if (req.method === 'DELETE') return this.faults.has('delete-bucket') ? send(204) : send(403, '<Error><Code>AccessDenied</Code></Error>');
      if (q.has('object-lock')) return send(200, `<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>${this.faults.has('lock-config') ? 'GOVERNANCE' : 'COMPLIANCE'}</Mode><Days>1</Days></DefaultRetention></Rule></ObjectLockConfiguration>`);
      if (q.has('versioning')) return send(200, `<VersioningConfiguration><Status>${this.faults.has('versioning') ? 'Suspended' : 'Enabled'}</Status></VersioningConfiguration>`);
      if (q.has('versions')) {
        const prefix = q.get('prefix') ?? '';
        const xml = [...this.objects.entries()].filter(([k]) => k.startsWith(prefix)).flatMap(([k, vs]) => vs.map((v) => (v.marker ? `<DeleteMarker><Key>${k}</Key><VersionId>${v.id}</VersionId></DeleteMarker>` : `<Version><Key>${k.replaceAll('&', '&amp;')}</Key><VersionId>${v.id}</VersionId><ETag>&quot;${v.id}&quot;</ETag></Version>`)));
        return send(200, `<ListVersionsResult><IsTruncated>false</IsTruncated>${xml.join('')}</ListVersionsResult>`);
      }
      return send(400);
    }
    const versions = this.objects.get(key) ?? [];
    const live = versions.filter((v) => !v.marker);
    const pick = q.get('versionId') === null ? live.at(-1) : live.find((v) => v.id === q.get('versionId'));
    if (req.method === 'PUT' && q.has('retention')) return this.faults.has('shorten') ? send(200) : send(403, '<Error><Code>AccessDenied</Code></Error>');
    if (req.method === 'PUT') {
      if (req.headers['if-none-match'] === '*' && live.length > 0) return send(412, '<Error><Code>PreconditionFailed</Code></Error>');
      const sum = createHash('sha256').update(body).digest('base64');
      if (req.headers['x-amz-checksum-sha256'] !== sum) return send(400, '<Error><Code>BadDigest</Code></Error>');
      const v: V = { id: `v${++this.n}`, body, mode: req.headers['x-amz-object-lock-mode'] as string, until: req.headers['x-amz-object-lock-retain-until-date'] as string, checksum: sum, marker: false };
      if (this.faults.has('no-lock')) v.mode = undefined;
      this.objects.set(key, [...versions, v]);
      return send(200, '', { 'x-amz-version-id': v.id, etag: `"${v.id}"` });
    }
    if (req.method === 'HEAD') return pick === undefined ? send(404) : send(200, '', headersOf(pick));
    if (req.method === 'GET') return pick === undefined ? send(404, '<Error><Code>NoSuchKey</Code></Error>') : send(200, this.faults.has('changed-read') ? 'changed' : pick.body.toString('latin1'), headersOf(pick));
    if (req.method === 'DELETE') {
      const v = live.find((x) => x.id === q.get('versionId'));
      const locked = v?.until !== undefined && new Date(v.until).getTime() > Date.now();
      if (v !== undefined && (!locked || this.faults.has('delete-version'))) {
        this.objects.set(key, versions.filter((x) => x !== v));
        return send(204);
      }
      return send(403, '<Error><Code>AccessDenied</Code></Error>');
    }
    return send(400);
  }
}

const fake = new FakeS3Server();
let store: S3ArchiveStore;
beforeAll(async () => {
  await fake.start();
  store = new S3ArchiveStore({ endpoint: `http://127.0.0.1:${fake.port}`, region: 'us-east-1', bucket: 'guling-audit-archive', accessKey: 'archiver', secretKey: 'synthetic-secret-key' });
});
afterAll(() => new Promise<void>((r) => fake.server.close(() => r())));

describe('REQ-AUD-003 S3 适配器（规格 018 AC5）', () => {
  it('PUT sends COMPLIANCE lock, retain-until, sha256 checksum and If-None-Match; HEAD reads them back; a taken key is "exists"', async () => {
    const bytes = Buffer.from('{"t":"archive-part"}\n');
    const checksum = createHash('sha256').update(bytes).digest('base64');
    const until = new Date('2027-05-20T00:00:00Z');
    const put = await store.put('audit/v1/t/0000000001-000.ndjson', bytes, { retainUntil: until, checksum });
    expect(put).toMatchObject({ versionId: expect.any(String) });
    const req = fake.requests.findLast((r) => r.method === 'PUT')!;
    expect(req.headers).toMatchObject({ 'x-amz-object-lock-mode': 'COMPLIANCE', 'x-amz-object-lock-retain-until-date': '2027-05-20T00:00:00Z', 'x-amz-checksum-sha256': checksum, 'if-none-match': '*' });
    expect(req.headers['x-amz-content-sha256']).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(await store.head('audit/v1/t/0000000001-000.ndjson')).toMatchObject({ lockMode: 'COMPLIANCE', checksum, retainUntil: until });
    expect(await store.put('audit/v1/t/0000000001-000.ndjson', bytes, { retainUntil: until, checksum })).toBe('exists');
    expect((await store.get('audit/v1/t/0000000001-000.ndjson', (put as { versionId: string }).versionId)).equals(bytes)).toBe(true);
    expect(await store.listVersions('audit/v1/t/')).toEqual([{ key: 'audit/v1/t/0000000001-000.ndjson', versionId: (put as { versionId: string }).versionId, etag: expect.any(String), deleteMarker: false }]);
    await expect(store.put('audit/v1/t/x', bytes, { retainUntil: until, checksum: createHash('sha256').update('other').digest('base64') })).rejects.toThrow(/HTTP 400 BadDigest/);
  });

  it('the probe passes against a locking bucket', async () => {
    fake.faults.clear();
    expect(await store.probe()).toEqual({ ok: true });
  });

  it.each([
    ['lock-config', 'bucket-lock-config'],
    ['versioning', 'bucket-versioning'],
    ['no-lock', 'probe-retention-headers'],
    ['delete-version', 'delete-version-allowed'],
    ['shorten', 'shorten-retention-allowed'],
    ['delete-bucket', 'delete-bucket-allowed'],
  ])('the probe fails when %s misbehaves', async (fault, step) => {
    fake.faults.clear();
    fake.faults.add(fault);
    expect(await store.probe()).toEqual({ ok: false, step: expect.stringContaining(step) });
    fake.faults.clear();
  });

  it('expired probe versions are deleted, live ones are kept', async () => {
    fake.objects.set('probe/old', [{ id: 'old1', body: Buffer.from('x'), mode: 'COMPLIANCE', until: '2020-01-01T00:00:00Z', checksum: '', marker: false }]);
    const live = [...fake.objects.entries()].filter(([k, vs]) => k.startsWith('probe/') && k !== 'probe/old' && vs.length > 0).length;
    expect(await store.cleanupExpiredProbes()).toBe(1);
    expect(fake.objects.get('probe/old')).toEqual([]);
    expect([...fake.objects.entries()].filter(([k, vs]) => k.startsWith('probe/') && vs.length > 0)).toHaveLength(live);
  });

  it('never follows redirects and bounds response bodies', async () => {
    const calls: RequestInit[] = [];
    const s = new S3ArchiveStore({ endpoint: 'http://127.0.0.1:1', region: 'us-east-1', bucket: 'b', accessKey: 'archiver', secretKey: 'k' }, (async (_u: string, init: RequestInit) => {
      calls.push(init);
      return new Response('x'.repeat(2 * 1024 * 1024), { status: 200 });
    }) as unknown as typeof fetch);
    await expect(s.listVersions('p/')).rejects.toThrow(/limit/);
    expect(calls[0]!.redirect).toBe('error');
  });
});
