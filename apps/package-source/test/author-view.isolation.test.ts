// Spec 043 AC5 / AC11 / AC2 (T008): the package source's author view (`vk: author`) on the authoring listener — tenant and
// member only from the database stand-in (`auth_pkg_author`), the stamp verified against them, a forged `vw` or another
// host refused, a personal host's author claim refused, the authoring listener refusing personal hosts and the personal
// listener refusing authoring hosts, the preparation path (`vk: prep`) unchanged, rate limit and 404 logs without the
// package name. The database functions themselves are covered by packages/db/test/authoring.isolation.test.ts.
// Synthetic packages only.
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gzipFixed, integrityOf, tar } from '@guling/core';
import { devPki, newStampKey, signStamp, type HostRegistration, type NonceStore, type StampView } from '@guling/relay-stamp';
import { listenPackageSource, type Listening, type PkgView } from '../src/server.ts';
import { AuthorArchiveStore, type ArchiveStore, type AuthorSource, type StoredPackage, type ViewContext } from '../src/store.ts';

const TMP = resolve(import.meta.dirname, '../../../.tmp');
const T1 = randomUUID();
const M1 = randomUUID();
const HP = 'runtime-dsh-p1';
const HN = 'runtime-dsh-pn1';
const kp = newStampKey();
const kn = newStampKey();
const INST = 'pa-author-1';
const PINST = 'pi-person-1';

function tgz(name: string, version: string): { bytes: Buffer; integrity: string } {
  const bytes = gzipFixed(tar([{ path: 'package/package.json', data: Buffer.from(JSON.stringify({ name, version })) }]));
  return { bytes, integrity: integrityOf(bytes) };
}
const util = tgz('@guling-fixture/mcp-util', '1.0.0');
const SHA = 'f'.repeat(64);

/** Database stand-in: one authoring instance on HN; the view holds one published archive with `mcp-util` at offset 0. */
const authorSource: AuthorSource & { calls: string[]; authorised: number } = {
  calls: [],
  authorised: 0,
  author: async (i, h) => (authorSource.authorised++, i === INST && h === HN ? { tenantId: T1, memberId: M1 } : undefined),
  authorVersions: async (i, h, name) => {
    authorSource.calls.push(`versions:${name}`);
    if (i !== INST || h !== HN || name !== '@guling-fixture/mcp-util') return [];
    return [{ tenantId: T1, sha256: SHA, package: { name, version: '1.0.0', integrity: util.integrity, file: 'mcp-util-1.0.0.tgz', offset: 0, length: util.bytes.length, dependencies: {} } }];
  },
  authorChunk: async (i, h, sha, seq) => (i === INST && h === HN && sha === SHA && seq === 0 ? { tenantId: T1, data: util.bytes } : undefined),
};
class EmptyStore implements ArchiveStore {
  async get(_c: ViewContext, _s: string): Promise<StoredPackage[] | undefined> {
    return undefined;
  }
  async visibleTo() {
    return false;
  }
  async packageFile() {
    return undefined;
  }
}

let dir: string;
let pki: ReturnType<typeof devPki>;
let authoringListener: Listening;
let personalListener: Listening;
const regs = new Map<string, HostRegistration>([
  [HP, { tenantId: T1, hostClass: 'personal', publicKeyPem: kp.publicKeyPem, keyId: kp.keyId }],
  [HN, { tenantId: T1, hostClass: 'personal-nonprod', publicKeyPem: kn.publicKeyPem, keyId: kn.keyId }],
]);
const seen = new Set<string>();
const nonces: NonceStore = { claim: async (h, n) => (seen.has(`${h}:${n}`) ? false : (seen.add(`${h}:${n}`), true)) };
const logs: Record<string, unknown>[] = [];
let clients: Record<string, { cert: string; key: string }>;
const views = new Map<string, PkgView>();
let now = Date.now();

beforeAll(async () => {
  mkdirSync(TMP, { recursive: true });
  dir = mkdtempSync(join(TMP, 'pkgsrc-author-'));
  pki = devPki(dir, 'pkgsrc-author-ca', 2);
  clients = { [HP]: pki.issue('hp', HP, 'clientAuth'), [HN]: pki.issue('hn', HN, 'clientAuth') };
  const common = { port: 0, registry: { lookup: async (h: string) => regs.get(h) }, nonces, store: new EmptyStore(), prepareTimeoutMs: 120_000, log: (e: Record<string, unknown>) => logs.push(e), auth: { view: async (i: string, h: string, g: number) => views.get(`${i}|${h}|${g}`) }, now: () => now };
  authoringListener = await listenPackageSource({ ...common, host: '127.0.0.1', tls: { ca: pki.ca, ...pki.issue('srv-pn', 'package-source.kernel-pn1', 'serverAuth') }, hosts: new Set([HN]), listenerClass: 'authoring', author: new AuthorArchiveStore(authorSource), authorRpm: 60 });
  personalListener = await listenPackageSource({ ...common, host: '127.0.0.1', tls: { ca: pki.ca, ...pki.issue('srv-p', 'package-source.kernel-p1', 'serverAuth') }, hosts: new Set([HP]) });
});
afterAll(async () => {
  await authoringListener?.close();
  await personalListener?.close();
  rmSync(dir, { recursive: true, force: true });
});

function get(l: Listening, path: string, o: { client: string; key: typeof kp; host: string; inst: string; view: StampView | null; tenant?: string }): Promise<{ status: number; body: Buffer; code?: string }> {
  const stamp = signStamp(o.key, { host: o.host, tenant: o.tenant ?? T1, inst: o.inst, m: 'GET', p: path, body: Buffer.alloc(0), now, ...(o.view === null ? {} : { view: o.view }) });
  const c = clients[o.client]!;
  return new Promise((res, rej) => {
    const r = request({ host: '127.0.0.1', port: l.port, path, method: 'GET', ca: pki.ca, cert: c.cert, key: c.key, servername: l === authoringListener ? 'package-source.kernel-pn1' : 'package-source.kernel-p1', headers: { 'x-guling-stamp': stamp } }, (resp) => {
      const chunks: Buffer[] = [];
      resp.on('data', (d: Buffer) => chunks.push(d));
      resp.on('end', () => {
        const body = Buffer.concat(chunks);
        let code: string | undefined;
        try {
          code = (JSON.parse(body.toString('utf8')) as { code?: string }).code;
        } catch {
          code = undefined;
        }
        res({ status: resp.statusCode ?? 0, body, ...(code === undefined ? {} : { code }) });
      });
    });
    r.on('error', rej);
    r.end();
  });
}
const author = { client: HN, key: kn, host: HN, inst: INST, view: { vk: 'author' } as StampView };

describe('规格 043 AC5 作者视图（包源）', () => {
  it('REQ-PLG-005 作者视图只含数据库给出的归档：元数据与包文件按完整性重核', async () => {
    const meta = await get(authoringListener, '/@guling-fixture%2Fmcp-util', author);
    expect(meta.status).toBe(200);
    expect(Object.keys((JSON.parse(meta.body.toString('utf8')) as { versions: Record<string, unknown> }).versions)).toEqual(['1.0.0']);
    const file = await get(authoringListener, '/@guling-fixture/mcp-util/-/mcp-util-1.0.0.tgz', author);
    expect(file.status).toBe(200);
    expect(integrityOf(file.body)).toBe(util.integrity);
    expect((await get(authoringListener, '/@guling-fixture%2Fabsent', author)).status).toBe(404);
  });

  it('REQ-PLG-005 作者视图由数据库推出，伪造的视图声明无效（vw、他宿主、他实例）', async () => {
    // a prep claim with a forged view from the authoring host: no preparation record → refused
    expect((await get(authoringListener, '/@guling-fixture%2Fmcp-util', { ...author, view: { vk: 'prep', vw: [SHA], gen: 1 } })).code).toBe('view-not-authorized');
    // another instance id on the same host: the database knows no authoring instance there
    expect((await get(authoringListener, '/@guling-fixture%2Fmcp-util', { ...author, inst: 'pa-other-1' })).code).toBe('author-view-not-authorized');
    // a stamp without any view claim
    expect((await get(authoringListener, '/@guling-fixture%2Fmcp-util', { ...author, view: null })).code).toBe('stamp-invalid');
  });

  it('REQ-EGR-005 个人实例不能使用作者视图；创作监听拒绝个人宿主，个人监听拒绝创作宿主', async () => {
    // a personal host's author claim on the personal listener
    expect((await get(personalListener, '/@guling-fixture%2Fmcp-util', { client: HP, key: kp, host: HP, inst: PINST, view: { vk: 'author' } })).code).toBe('view-kind-invalid');
    // a personal host's certificate on the authoring listener
    expect((await get(authoringListener, '/@guling-fixture%2Fmcp-util', { client: HP, key: kp, host: HP, inst: PINST, view: { vk: 'author' } })).status).toBe(403);
    // an authoring host's certificate on the personal listener
    expect((await get(personalListener, '/@guling-fixture%2Fmcp-util', { client: HN, key: kn, host: HN, inst: INST, view: { vk: 'author' } })).status).toBe(403);
  });

  it('REQ-KER-011 视图种类上线后个人实例的准备路径不变', async () => {
    views.set(`${PINST}|${HP}|3`, { tenantId: T1, view: [SHA], startedAt: new Date(now) });
    // the personal listener still authorises prep views through the preparation record and verifies the stamp; it then
    // asks the store (empty here) about the archive's visibility
    const r = await get(personalListener, '/@guling-fixture%2Fmcp-util', { client: HP, key: kp, host: HP, inst: PINST, view: { vk: 'prep', vw: [SHA], gen: 3 } });
    expect(r.code).toBe('archive-not-visible');
    // a prep claim outside the authorised view is still refused
    expect((await get(personalListener, '/@guling-fixture%2Fmcp-util', { client: HP, key: kp, host: HP, inst: PINST, view: { vk: 'prep', vw: ['e'.repeat(64)], gen: 3 } })).code).toBe('view-not-authorized');
  });

  it('REQ-PLG-005 作者视图按实例限速且 404 日志不含包名原文', async () => {
    logs.length = 0;
    const secretName = '/@guling-fixture%2F13800138000-name';
    expect((await get(authoringListener, secretName, author)).status).toBe(404);
    const refused = logs.find((l) => l.event === 'package-source.refused' && l.status === 404)!;
    expect(JSON.stringify(refused)).not.toContain('13800138000');
    expect(refused.nameLength).toBe('@guling-fixture/13800138000-name'.length);
    // 60 per minute: the bucket runs dry, then refills with time
    now += 120_000;
    let last = 0;
    for (let i = 0; i < 70; i++) last = (await get(authoringListener, '/@guling-fixture%2Fmcp-util', author)).status;
    expect(last).toBe(429);
    now += 61_000;
    expect((await get(authoringListener, '/@guling-fixture%2Fmcp-util', author)).status).toBe(200);
  });

  it('REQ-PLG-005 作者视图在数据库鉴权前按（宿主、实例）取令牌，拒绝日志按实例抽样（安全审查 L6）', async () => {
    now += 600_000;
    logs.length = 0;
    const before = authorSource.authorised;
    const flood = { ...author, inst: 'pa-flood-1' };
    const statuses: number[] = [];
    // 2 × 60 per minute before the database: the rest is refused without any authorisation lookup
    for (let i = 0; i < 140; i++) statuses.push((await get(authoringListener, '/@guling-fixture%2Fmcp-util', flood)).status);
    expect(statuses.slice(0, 120).every((x) => x === 403)).toBe(true);
    expect(statuses.slice(120).every((x) => x === 429)).toBe(true);
    expect(authorSource.authorised - before).toBe(120);
    // at most 20 refusal lines per (host, instance) and minute; the suppressed count is reported when the window rolls over
    expect(logs.filter((l) => l.event === 'package-source.refused' && l.instanceId === 'pa-flood-1')).toHaveLength(20);
    now += 61_000;
    await get(authoringListener, '/@guling-fixture%2Fmcp-util', flood);
    expect(logs.find((l) => l.event === 'package-source.refusals-suppressed' && l.instanceId === 'pa-flood-1')).toMatchObject({ count: 120 });
  });
});
