// Prototype P0-2 (spec 044 revision 2026-11-23): the server's write-only data source credential calls against the fake
// OpenBao — exact KV v2 paths of the given tenant, the value only in the request body, never in an error or a log.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { httpsTransport, OpenBaoClient } from '../src/index.ts';
import { startFakeOpenBao, type FakeOpenBao } from './fake-openbao.ts';

let bao: FakeOpenBao;
beforeEach(async () => {
  bao = await startFakeOpenBao();
});
afterEach(async () => {
  await bao.close();
});
const T = '11111111-1111-4111-8111-111111111111';
const VALUE = 'synthetic-Credential-0123456789';

async function client() {
  const logs: Record<string, unknown>[] = [];
  const c = new OpenBaoClient({ transport: httpsTransport(bao.url, bao.pki.ca.certPem, 2000), roleId: bao.roleId, secretId: bao.secretId, maxStalenessMs: 60_000, log: (e) => logs.push(e) });
  await c.start();
  return { c, logs };
}

describe('REQ-DP-009 数据源凭据只写（原型期 P0-2）', () => {
  it('REQ-DP-009 写入本租户的确切路径（字段 value）；列表只走元数据 list', async () => {
    const { c } = await client();
    const seen: { method: string; path: string; body: unknown }[] = [];
    bao.state.override = (req) => {
      seen.push(req);
      if (req.path.endsWith('?list=true')) return { status: 200, json: { data: { keys: ['synth-pg-ro', 'Bad Key', 'nested/'] } } };
      if (req.path.includes('/data-sources/')) return { status: 204 };
      return undefined;
    };
    await c.writeDataSourceCredential(T, 'synth-pg-ro', VALUE);
    expect(await c.listDataSourceCredentialRefs(T)).toEqual(['synth-pg-ro']);
    const own = seen.filter((r) => r.path.includes('data-sources'));
    expect(own.map((r) => [r.method, r.path])).toEqual([['POST', `kv/data/guling/data-sources/${T}/synth-pg-ro`], ['GET', `kv/metadata/guling/data-sources/${T}?list=true`]]);
    expect(own[0]!.body).toEqual({ data: { value: VALUE } });
    c.stop();
  });

  it('REQ-DP-009 非法租户或引用不发请求；失败的错误与日志不含值；没有引用时列表为空', async () => {
    const { c, logs } = await client();
    const before = bao.state.requests.length;
    for (const [t, r] of [['not-a-uuid', 'synth-pg-ro'], [T, '../platform'], [T, 'a/b']]) await expect(c.writeDataSourceCredential(t!, r!, VALUE)).rejects.toMatchObject({ category: 'malformed' });
    expect(bao.state.requests.length).toBe(before);
    bao.state.override = (req) => (req.path.includes('data-sources') ? (req.path.endsWith('?list=true') ? { status: 404 } : { status: 500, json: { errors: ['boom'] } }) : undefined);
    const e = await c.writeDataSourceCredential(T, 'synth-pg-ro', VALUE).catch((x: unknown) => x);
    expect(e).toMatchObject({ category: 'unavailable' });
    expect(`${String(e)} ${JSON.stringify(e)} ${JSON.stringify(logs)}`).not.toContain(VALUE);
    expect(await c.listDataSourceCredentialRefs(T)).toEqual([]);
    c.stop();
  });
});
