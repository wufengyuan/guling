// Spec 044 AC1 (server): data entries, the declaration read in the scan sandbox and re-validated by the server, install
// scripts and kernel imports, the per-kernel-version decision over the recorded MCP definitions, and that a `dsh` entry's
// guling-data.json is an ordinary file. Fake kernel (its verify rows may carry `mcp` attributes). Synthetic data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveOf, marketStack, pkg, type BuiltPkg, type MarketStack } from './market-stack.ts';

let s: MarketStack;
beforeAll(async () => {
  s = await marketStack('dataintake');
  await s.vulndb();
}, 120_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');
// The kernel vendor's scope, built at run time (kernel isolation: this file never names a kernel package).
const KERNEL_SCOPE = ['@deep', 'seek-ai'].join('');
const BUNDLE = { dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } } };
const declaration = (o: { transport?: string; serverName?: string; entry?: string } = {}) => ({
  format: 1,
  servers: [{
    row: 'dp-mcp', serverName: o.serverName ?? 'synthx', transport: o.transport ?? 'stdio',
    launch: { runtime: 'node', entry: o.entry ?? 'server/main.mjs', args: [], cwd: '.' },
    env: { PGHOST: '${source:pg:host}' }, sources: [{ name: 'pg', protocol: 'postgresql', host: 'pg.synth.example', port: 5432 }],
    credentials: [{ source: 'pg', env: 'PGPASSWORD' }],
    tools: [{ name: 'count_by_ward', kind: 'read', level: 'L1', purposes: ['clinical'], scopeSupport: 'none', resultFormat: 'json-text' }],
  }],
});
function dataPlugin(name: string, o: { decl?: unknown; files?: Record<string, string>; pj?: Record<string, unknown> } = {}): BuiltPkg[] {
  const files: Record<string, string> = { 'cordis.patch.yml': '- insert: []\n', 'server/main.mjs': 'export {};\n', ...o.files };
  if (o.decl !== null) files['guling-data.json'] = JSON.stringify(o.decl ?? declaration());
  return [pkg({ name, pj: { ...BUNDLE, ...o.pj }, files })];
}
async function submit(pkgs: BuiltPkg[], kind: 'dsh' | 'data' = 'data'): Promise<{ versionId: string; state: string; rejectCode: string | null }> {
  const e = await s.req('POST', '/api/admin/market/entries', s.cookies.ta1!, { packageName: pkgs[0]!.name, title: '合成数据插件', description: '合成说明', kind });
  expect(e.statusCode, e.body).toBe(201);
  const r = await s.upload(`/api/admin/market/entries/${e.json().entryId}/versions?reviewerId=${s.members.ta2}`, s.cookies.ta1!, archiveOf(pkgs));
  expect(r.statusCode, r.body).toBe(201);
  await s.intakeAll();
  const v = (await s.req('GET', `/api/admin/market/versions/${r.json().versionId}`, s.cookies.ta1!)).json() as { meta: { versionId: string; state: string; rejectCode: string | null } };
  return v.meta;
}
const row = async (versionId: string) => (await s.owner.withOwner((tx) => tx.query<{ data_declaration: unknown; data_admitted_kernels: string[] | null; mcp_servers: Record<string, unknown[]> }>('select data_declaration, data_admitted_kernels, mcp_servers from market_versions where id = $1', [versionId]))).rows[0]!;

const httpDecl = () => ({ ...declaration(), servers: [{ ...declaration().servers[0], transport: 'http', http: { port: 3000, path: '/mcp' } }] });

describe('AC1 数据插件入库（server）', () => {
  it('REQ-DP-009 数据条目的版本缺少或带非法声明即入库被拒', async () => {
    expect((await submit(dataPlugin(`@dp/none-${uniq()}`, { decl: null }))).rejectCode).toBe('data-declaration-missing');
    expect((await submit(dataPlugin(`@dp/bad-${uniq()}`, { decl: { format: 1, servers: [], extra: true } }))).rejectCode).toBe('data-declaration-invalid');
    // Spec 046: an HTTP server without its `{ port, path }` endpoint is invalid (no longer data-transport-unsupported).
    expect((await submit(dataPlugin(`@dp/http-${uniq()}`, { decl: declaration({ transport: 'http' }) }))).rejectCode).toBe('data-declaration-invalid');
    expect((await submit(dataPlugin(`@dp/entry-${uniq()}`, { decl: declaration({ entry: 'server/missing.mjs' }) }))).rejectCode).toBe('data-declaration-invalid');
    expect((await submit(dataPlugin(`@dp/json-${uniq()}`, { decl: null, files: { 'guling-data.json': '{not json' } }))).rejectCode).toBe('data-declaration-invalid');
  });

  it('REQ-DP-009 数据插件中有安装脚本的包即入库被拒', async () => {
    expect((await submit(dataPlugin(`@dp/script-${uniq()}`, { pj: { scripts: { postinstall: 'node x.js' } } }))).rejectCode).toBe('data-build-unsupported');
  });

  it('REQ-DP-009 导入 @deepseek-ai 的数据插件被拒', async () => {
    expect((await submit(dataPlugin(`@dp/kimport-${uniq()}`, { files: { 'server/main.mjs': `import x from '${KERNEL_SCOPE}/dsh-core';\n` } }))).rejectCode).toBe('data-kernel-import');
  });

  it('REQ-DP-009 声明的行须存在于每个内核版本的参考定义中，同名或无法确定名称的其他 MCP 行即拒绝', async () => {
    const missing = `@dp/norow-${uniq()}`;
    expect((await submit(dataPlugin(missing))).rejectCode).toBe('data-row-mismatch');
    const dup = `@dp/dup-${uniq()}`;
    s.intake.mcpRows.set(dup, [{ id: 'dp-mcp', serverName: 'synthx', transport: 'stdio' }, { id: 'other', serverName: 'synthx', transport: 'stdio' }]);
    expect((await submit(dataPlugin(dup))).rejectCode).toBe('data-row-mismatch');
    const dyn = `@dp/dyn-${uniq()}`;
    s.intake.mcpRows.set(dyn, [{ id: 'dp-mcp', serverName: 'synthx', transport: 'stdio' }, { id: 'dyn', serverName: null, transport: 'stdio' }]);
    expect((await submit(dataPlugin(dyn))).rejectCode).toBe('data-row-mismatch');
  });

  it('REQ-DP-009 合法的数据插件版本记录规范化的声明、接受的内核版本与按内核版本的 MCP 定义', async () => {
    const name = `@dp/ok-${uniq()}`;
    s.intake.mcpRows.set(name, [{ id: 'dp-mcp', serverName: 'synthx', transport: 'stdio' }]);
    const v = await submit(dataPlugin(name));
    expect([v.state, v.rejectCode]).toEqual(['pending-review', null]);
    const r = await row(v.versionId);
    expect(r.data_admitted_kernels).toEqual(['1.0.0']);
    expect((r.data_declaration as { servers: { serverName: string }[] }).servers[0]!.serverName).toBe('synthx');
    expect(r.mcp_servers).toEqual({ '1.0.0': [{ rowId: 'dp-mcp', bundle: name, serverName: 'synthx', transport: 'stdio' }] });
  });

  it('REQ-DP-009 HTTP 数据插件经入库与参考准备被接受，stdio 数据插件的判定不变', async () => {
    const ok = `@dp/http-ok-${uniq()}`;
    s.intake.mcpRows.set(ok, [{ id: 'dp-mcp', serverName: 'synthx', transport: 'http', url: 'http://127.0.0.1:3000/mcp' }]);
    const v = await submit(dataPlugin(ok, { decl: httpDecl() }));
    expect([v.state, v.rejectCode]).toEqual(['pending-review', null]);
    const r = await row(v.versionId);
    expect(r.data_admitted_kernels).toEqual(['1.0.0']);
    expect((r.data_declaration as { servers: { transport: string; http: unknown }[] }).servers[0]).toMatchObject({ transport: 'http', http: { port: 3000, path: '/mcp' } });
    expect(r.mcp_servers).toEqual({ '1.0.0': [{ rowId: 'dp-mcp', bundle: ok, serverName: 'synthx', transport: 'http', url: 'http://127.0.0.1:3000/mcp' }] });
    // The row's URL must be exactly the declared loopback endpoint; the row's transport must match the declaration's.
    const otherUrl = `@dp/http-url-${uniq()}`;
    s.intake.mcpRows.set(otherUrl, [{ id: 'dp-mcp', serverName: 'synthx', transport: 'http', url: 'http://localhost:3000/mcp' }]);
    expect((await submit(dataPlugin(otherUrl, { decl: httpDecl() }))).rejectCode).toBe('data-row-mismatch');
    const stdioRow = `@dp/http-stdio-${uniq()}`;
    s.intake.mcpRows.set(stdioRow, [{ id: 'dp-mcp', serverName: 'synthx', transport: 'stdio' }]);
    expect((await submit(dataPlugin(stdioRow, { decl: httpDecl() }))).rejectCode).toBe('data-row-mismatch');
    const httpRow = `@dp/stdio-http-${uniq()}`;
    s.intake.mcpRows.set(httpRow, [{ id: 'dp-mcp', serverName: 'synthx', transport: 'http', url: 'http://127.0.0.1:3000/mcp' }]);
    expect((await submit(dataPlugin(httpRow))).rejectCode).toBe('data-row-mismatch');
    // A URL or a header anywhere in the declaration is invalid.
    const withUrl = { ...httpDecl(), servers: [{ ...httpDecl().servers[0], url: 'http://169.254.169.254/' }] };
    expect((await submit(dataPlugin(`@dp/http-urlkey-${uniq()}`, { decl: withUrl }))).rejectCode).toBe('data-declaration-invalid');
  });

  it('REQ-DP-009 dsh 条目中的 guling-data.json 只是普通文件', async () => {
    const v = await submit(dataPlugin(`@dp/dsh-${uniq()}`), 'dsh');
    expect(v.state).toBe('pending-review');
    const r = await row(v.versionId);
    expect([r.data_declaration, r.data_admitted_kernels]).toEqual([null, null]);
  });
});
