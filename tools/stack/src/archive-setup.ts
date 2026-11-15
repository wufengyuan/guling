// pnpm stack:up, spec 018: create the object-lock archive bucket with the Admin identity (local: default retention
// COMPLIANCE 1 day), and an Admin S3 helper for smoke. guling_archiver's password is an OpenBao static role (spec 019).
import { createHash, randomBytes } from 'node:crypto';
import { s3Date, signV4, uriEncode } from '../../../apps/server/src/archive/s3.ts';
import { ARCHIVE_BUCKET } from './env.ts';

export interface S3Reply {
  status: number;
  headers: Headers;
  body: Buffer;
}

/** One request with the local Admin identity through dev-ports (127.0.0.1:S3_PORT). */
export async function adminS3(env: Record<string, string>, method: string, path: string, opts: { query?: Record<string, string>; headers?: Record<string, string>; body?: Buffer } = {}): Promise<S3Reply> {
  const host = `127.0.0.1:${env.S3_PORT ?? '18333'}`;
  const body = opts.body ?? Buffer.alloc(0);
  const query = opts.query ?? {};
  const headers = signV4({ method, host, path, query, headers: opts.headers ?? {}, payloadHash: createHash('sha256').update(body).digest('hex'), now: new Date(), region: 'us-east-1', accessKey: env.S3_ACCESS_KEY!, secretKey: env.S3_SECRET_KEY! });
  delete headers.host;
  const qs = Object.keys(query)
    .toSorted()
    .map((k) => `${uriEncode(k)}=${uriEncode(query[k]!)}`)
    .join('&');
  const res = await fetch(`http://${host}${path.split('/').map(uriEncode).join('/')}${qs === '' ? '' : `?${qs}`}`, { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body }), redirect: 'error', signal: AbortSignal.timeout(10_000) });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A locked PUT that succeeds proves object lock is ready (right after a restart the first one may return 500, T001). */
export async function lockedPut(env: Record<string, string>, key: string, bytes: Buffer, retainUntil: Date): Promise<S3Reply> {
  return adminS3(env, 'PUT', `/${ARCHIVE_BUCKET}/${key}`, {
    body: bytes,
    headers: { 'x-amz-object-lock-mode': 'COMPLIANCE', 'x-amz-object-lock-retain-until-date': s3Date(retainUntil), 'x-amz-checksum-sha256': createHash('sha256').update(bytes).digest('base64') },
  });
}

export async function ensureArchiveBucket(env: Record<string, string>, log: (s: string) => void = console.log): Promise<void> {
  let head: S3Reply | undefined;
  for (let i = 0; i < 60; i++) {
    head = await adminS3(env, 'HEAD', `/${ARCHIVE_BUCKET}`).catch(() => undefined);
    if (head !== undefined && head.status < 500) break;
    await sleep(1000);
  }
  if (head === undefined || head.status >= 500) throw new Error('S3 gateway not answering');
  // A first start whose lock-configuration request timed out leaves the bucket without its default retention: re-apply.
  const configured = head.status === 200 && /<Mode>COMPLIANCE<\/Mode>/.test((await adminS3(env, 'GET', `/${ARCHIVE_BUCKET}`, { query: { 'object-lock': '' } }).catch(() => undefined))?.body.toString('utf8') ?? '');
  if (head.status === 404 || (head.status === 200 && !configured)) {
    if (head.status === 404) {
      const created = await adminS3(env, 'PUT', `/${ARCHIVE_BUCKET}`, { headers: { 'x-amz-bucket-object-lock-enabled': 'true' } });
      if (created.status !== 200) throw new Error(`create bucket: HTTP ${created.status}`);
    }
    const xml = Buffer.from('<ObjectLockConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Days>1</Days></DefaultRetention></Rule></ObjectLockConfiguration>');
    const lock = await adminS3(env, 'PUT', `/${ARCHIVE_BUCKET}`, { query: { 'object-lock': '' }, body: xml, headers: { 'content-md5': createHash('md5').update(xml).digest('base64'), 'content-type': 'application/xml' } });
    if (lock.status !== 200) throw new Error(`object lock configuration: HTTP ${lock.status}`);
    log(`已创建对象锁归档桶 ${ARCHIVE_BUCKET}（版本控制、默认保留 COMPLIANCE 1 天，仅本地；生产按 ≥ 186 天配置）`);
  } else if (head.status !== 200) throw new Error(`HEAD bucket: HTTP ${head.status}`);
  for (let i = 0; i < 30; i++) {
    // Right after a (re)start the gateway may not answer yet: a timeout or a refused connection is just "not ready".
    const r = await lockedPut(env, `probe/ready-${randomBytes(6).toString('hex')}`, Buffer.from('guling lock readiness\n'), new Date(Date.now() + 86_400_000)).catch(() => undefined);
    if (r?.status === 200) return;
    await sleep(2000);
  }
  throw new Error('object lock not ready: locked PUT keeps failing');
}
