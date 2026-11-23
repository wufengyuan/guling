// Spec 044 AC4 / AC6 / AC8 / AC9 (server, stand-in runner and supervisor, test clock): rebuild on binding changes and
// reopened confirmations, the installable re-check before an install, orchestration, crash backoff and crash loop,
// version switch and drain, security revoke, the supervisor verdict and the runner pin, credential echo (first hit
// disables, restart requires rotated references). Synthetic only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dataPlugins } from '@guling/core';
import { dataStack, type DataStack } from './data-stack.ts';

let s: DataStack;
beforeAll(async () => {
  s = await dataStack('drt');
}, 180_000);
afterAll(async () => s?.close());

const uniq = () => randomBytes(4).toString('hex');
const audits = async (type: string) => (await s.owner.withOwner((tx) => tx.query<{ payload: string }>('select payload from audit_events where tenant_id = $1 and type = $2 order by seq', [s.tenantId, type]))).rows.map((r) => JSON.parse(r.payload).after as Record<string, unknown>);
const runtime = async (installId: string) => (await s.owner.withOwner((tx) => tx.query<{ sandbox_key: string; state: string; disabled_reason: string | null; archive_sha256: Buffer; failures: number; leaked_refs: string[] }>('select * from data_plugin_runtime where tenant_id = $1 and install_id = $2 order by updated_at', [s.tenantId, installId]))).rows;
const detail = async (installId: string) => (await s.req('GET', `/api/admin/data-plugins/${installId}`, s.cookies.ta1!)).json() as { sandbox: string; disabledReason?: string; toolList: { tool: string; state: string }[]; bindings: { credentialRef: string }[] };
const keyOf = (installId: string, sha: string, server = 'synth') => dataPlugins.sandboxKeyOf(installId, sha, server);
/** A fresh data plugin under its own server name (no name conflict between this file's installs). */
async function fresh(confirm = true): Promise<{ installId: string; sha: string; entryId: string; server: string; versionId: string }> {
  const server = `s${uniq()}`.slice(0, 9);
  const p = await s.publishData({ serverName: server });
  const installId = await s.installData(p);
  await s.ready(installId, { server, confirm });
  return { installId, sha: p.sha, entryId: p.entryId, server, versionId: p.versionId };
}

describe('AC4 / AC9 编排与重建', () => {
  it('REQ-DP-009 绑定变化后数据沙箱以新绑定重建并在就绪后切换', async () => {
    const f = await fresh();
    const key = keyOf(f.installId, f.sha, f.server);
    expect(s.runner.sandboxes.get(key)?.state).toBe('ready');
    expect(s.runner.installed.has(f.sha)).toBe(true);
    const before = s.runner.sandboxes.get(key)!.spec;
    // The spec carries references and the registered names / sandbox ports, never a value.
    expect(before.credentials.map((c) => c.env).toSorted()).toEqual(['FHIR_TOKEN', 'PGPASSWORD']);
    expect(before.env).toMatchObject({ PGHOST: 'pg.synth-data.example', PGPORT: '5432', FHIR_BASE_URL: 'https://fhir.synth-data.example:10443/fhir' });
    expect(before.sources.map((x) => [x.hostname, x.port])).toEqual(expect.arrayContaining([['pg.synth-data.example', 5432], ['fhir.synth-data.example', 443]]));
    const [r1, r2] = [`pg-new-${uniq()}`, `fhir-new-${uniq()}`];
    s.refs.add(r1);
    s.refs.add(r2);
    await s.req('PUT', `/api/admin/data-plugins/${f.installId}/bindings`, s.cookies.ta1!, { bindings: [
      { server: f.server, source: 'pg', dataSourceId: s.sources.get('pg'), credentialRef: r1, accountAck: true },
      { server: f.server, source: 'fhir', dataSourceId: s.sources.get('fhir'), credentialRef: r2, accountAck: true },
    ] });
    const calls = s.runner.calls.length;
    await s.reconcile();
    const after = s.runner.sandboxes.get(key)!.spec;
    expect(after.credentials.map((c) => c.ref).toSorted()).toEqual([r2, r1].toSorted());
    expect(s.runner.calls.slice(calls)).toEqual(expect.arrayContaining([`delete ${key}`, `put ${key}`]));
  });

  it('REQ-DP-009 绑定变化使该安装的工具确认回到待确认', async () => {
    const f = await fresh();
    expect((await detail(f.installId)).toolList.filter((t) => t.state === 'confirmed').map((t) => t.tool).toSorted()).toEqual(['count_by_ward', 'list_ward_patients']);
    const r1 = `pg-re-${uniq()}`;
    s.refs.add(r1);
    const d = await detail(f.installId);
    await s.req('PUT', `/api/admin/data-plugins/${f.installId}/bindings`, s.cookies.ta1!, { bindings: [
      { server: f.server, source: 'pg', dataSourceId: s.sources.get('pg'), credentialRef: r1, accountAck: true },
      { server: f.server, source: 'fhir', dataSourceId: s.sources.get('fhir'), credentialRef: d.bindings.find((b) => b.credentialRef.startsWith('fhir'))!.credentialRef, accountAck: true },
    ] });
    expect((await detail(f.installId)).toolList.filter((t) => t.state === 'confirmed')).toEqual([]);
    expect((await audits('data-tool.reopened')).filter((a) => a.installId === f.installId && a.reason === 'binding-changed').length).toBe(2);
    // Write tools are never confirmable; L3 stays pending (refused at call time).
    expect((await detail(f.installId)).toolList.find((t) => t.tool === 'write_note')?.state).toBe('write-unsupported');
  });

  it('REQ-PLG-004 运行器安装前复核版本仍可安装', async () => {
    const server = `s${uniq()}`.slice(0, 9);
    const p = await s.publishData({ serverName: server });
    const installId = await s.installData(p);
    // Bindings complete, but the version is security-withdrawn before the next reconcile: no install, no sandbox.
    const w = await s.req('POST', `/api/admin/market/versions/${p.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成安全撤回', security: true });
    expect(w.statusCode, w.body).toBeLessThan(300);
    await s.ready(installId, { server, confirm: false }).catch(() => undefined);
    await s.reconcile();
    expect(s.runner.installed.has(p.sha)).toBe(false);
    expect(s.runner.sandboxes.has(keyOf(installId, p.sha, server))).toBe(false);
  });

  it('REQ-PLG-004 安全撤回的数据插件版本的数据沙箱在 5 分钟内停止，挂载立即拒绝', async () => {
    const f = await fresh();
    const key = keyOf(f.installId, f.sha, f.server);
    expect(s.runner.sandboxes.get(key)?.state).toBe('ready');
    await s.req('POST', `/api/admin/market/versions/${f.versionId}/withdraw`, s.cookies.ta1!, { reason: '合成安全撤回', security: true });
    // The revocation listener stops it at once (no reconcile needed).
    expect(s.runner.sandboxes.has(key)).toBe(false);
    expect((await runtime(f.installId))[0]).toMatchObject({ state: 'disabled', disabled_reason: 'revoked' });
    await s.reconcile();
    expect(s.runner.sandboxes.has(key)).toBe(false);
  });

  it('REQ-DP-009 数据沙箱崩溃按退避重启，连续失败即停用安装', async () => {
    const f = await fresh(false);
    const key = keyOf(f.installId, f.sha, f.server);
    s.runner.sandboxes.get(key)!.state = 'exited';
    s.runner.failStart = 100;
    for (let i = 0; i < 6; i++) {
      await s.reconcile();
      s.clock.advance(6 * 60_000 / 6);
    }
    s.runner.failStart = 0;
    expect((await runtime(f.installId))[0]).toMatchObject({ state: 'disabled', disabled_reason: 'crash-loop' });
    expect((await audits('data-plugin.disabled')).some((a) => a.installId === f.installId && a.reason === 'crash-loop')).toBe(true);
    // A tenant admin restart clears it.
    expect((await s.req('POST', `/api/admin/data-plugins/${f.installId}/restart`, s.cookies.ta1!)).statusCode).toBe(202);
    await s.reconcile();
    expect((await runtime(f.installId))[0]).toMatchObject({ state: 'ready' });
  });

  it('REQ-DP-009 版本切换在新沙箱就绪后进行，旧沙箱排空后停止', async () => {
    const f = await fresh();
    const v2 = await s.publishData({ name: (await s.owner.withOwner((tx) => tx.query<{ package_name: string }>('select package_name from market_entries where id = $1', [f.entryId]))).rows[0]!.package_name, version: '1.1.0', serverName: f.server, entryId: f.entryId });
    const u = await s.req('PATCH', `/api/market/installs/${f.installId}`, s.cookies.ta1!, { versionId: v2.versionId });
    expect(u.statusCode, u.body).toBe(200);
    await s.reconcile();
    expect(s.runner.sandboxes.get(keyOf(f.installId, v2.sha, f.server))?.state).toBe('ready');
    // No live session mount points at the old version: stopped at once (otherwise it drains up to DATA_SANDBOX_DRAIN_MINUTES).
    expect(s.runner.sandboxes.has(keyOf(f.installId, f.sha, f.server))).toBe(false);
    // Same declaration and signature in the same install: confirmations carried over.
    expect((await audits('data-tool.carried')).filter((a) => a.installId === f.installId).length).toBe(2);
    expect((await detail(f.installId)).toolList.filter((t) => t.state === 'confirmed').length).toBe(2);
  });
});

describe('AC8 凭据回显与 AC9 监督判定、运行器固定', () => {
  it('NFR-SEC-008 凭据回显第一次命中即停用安装，重新启动须轮换凭据引用', async () => {
    const f = await fresh();
    const key = keyOf(f.installId, f.sha, f.server);
    const refs = (await detail(f.installId)).bindings.map((b) => b.credentialRef).toSorted();
    s.runner.sandboxes.get(key)!.credentialLeaks = 1;
    await s.reconcile();
    expect((await runtime(f.installId))[0]).toMatchObject({ state: 'disabled', disabled_reason: 'credential-leak', leaked_refs: expect.arrayContaining(refs) });
    expect(s.runner.sandboxes.has(key)).toBe(false);
    expect((await audits('data.credential-leak')).some((a) => a.installId === f.installId)).toBe(true);
    const r = await s.req('POST', `/api/admin/data-plugins/${f.installId}/restart`, s.cookies.ta1!);
    expect([r.statusCode, r.json().code]).toEqual([409, 'credential-rotation-required']);
    const [n1, n2] = [`pg-rot-${uniq()}`, `fhir-rot-${uniq()}`];
    s.refs.add(n1);
    s.refs.add(n2);
    await s.req('PUT', `/api/admin/data-plugins/${f.installId}/bindings`, s.cookies.ta1!, { bindings: [
      { server: f.server, source: 'pg', dataSourceId: s.sources.get('pg'), credentialRef: n1, accountAck: true },
      { server: f.server, source: 'fhir', dataSourceId: s.sources.get('fhir'), credentialRef: n2, accountAck: true },
    ] });
    expect((await s.req('POST', `/api/admin/data-plugins/${f.installId}/restart`, s.cookies.ta1!)).statusCode).toBe(202);
    expect((await audits('data-plugin.restarted')).find((a) => a.installId === f.installId)?.rotatedRefs).toEqual(expect.arrayContaining([n1, n2]));
    await s.reconcile();
    expect(s.runner.sandboxes.get(key)?.state).toBe('ready');
    // A credential echo in the tool list disables as well.
    s.runner.toolsLeak.add(key);
    s.runner.sandboxes.get(key)!.spec = { ...s.runner.sandboxes.get(key)!.spec };
    await s.owner.withOwner((tx) => tx.query("update data_plugin_runtime set spec_sha256 = null where tenant_id = $1 and sandbox_key = $2", [s.tenantId, key]));
    await s.reconcile();
    expect((await runtime(f.installId))[0]).toMatchObject({ state: 'disabled', disabled_reason: 'credential-leak' });
    s.runner.toolsLeak.delete(key);
  });

  it('NFR-SEC-008 数据平面报告的凭据回显持久停用：对账时停用并记录凭据引用，运行器重启后仍生效（安全审查 L5）', async () => {
    const f = await fresh();
    const key = keyOf(f.installId, f.sha, f.server);
    const refs = (await detail(f.installId)).bindings.map((b) => b.credentialRef).toSorted();
    // The data plane's definer marked the row (simulated on the owner connection); the runner restarted and counts 0.
    await s.owner.withOwner((tx) => tx.query('update data_plugin_runtime set leak_reported_at = now() where tenant_id = $1 and sandbox_key = $2', [s.tenantId, key]));
    s.runner.sandboxes.get(key)!.credentialLeaks = 0;
    // Before the reconciliation handled it, a restart is refused.
    expect((await s.req('POST', `/api/admin/data-plugins/${f.installId}/restart`, s.cookies.ta1!)).json().code).toBe('state-conflict');
    await s.reconcile();
    expect((await runtime(f.installId))[0]).toMatchObject({ state: 'disabled', disabled_reason: 'credential-leak', leaked_refs: expect.arrayContaining(refs) });
    expect(s.runner.sandboxes.has(key)).toBe(false);
    expect((await audits('data-plugin.disabled')).some((a) => a.installId === f.installId && a.reason === 'credential-leak')).toBe(true);
    // Still disabled after another pass; a restart needs rotated references and clears the mark.
    await s.reconcile();
    expect((await runtime(f.installId))[0]?.state).toBe('disabled');
    expect((await s.req('POST', `/api/admin/data-plugins/${f.installId}/restart`, s.cookies.ta1!)).json().code).toBe('credential-rotation-required');
    const [n1, n2] = [`pg-l5-${uniq()}`, `fhir-l5-${uniq()}`];
    s.refs.add(n1);
    s.refs.add(n2);
    await s.req('PUT', `/api/admin/data-plugins/${f.installId}/bindings`, s.cookies.ta1!, { bindings: [
      { server: f.server, source: 'pg', dataSourceId: s.sources.get('pg'), credentialRef: n1, accountAck: true },
      { server: f.server, source: 'fhir', dataSourceId: s.sources.get('fhir'), credentialRef: n2, accountAck: true },
    ] });
    expect((await s.req('POST', `/api/admin/data-plugins/${f.installId}/restart`, s.cookies.ta1!)).statusCode).toBe(202);
    const after = (await s.owner.withOwner((tx) => tx.query<{ leak_reported_at: Date | null }>('select leak_reported_at from data_plugin_runtime where tenant_id = $1 and sandbox_key = $2', [s.tenantId, key]))).rows[0];
    expect(after?.leak_reported_at).toBeNull();
  });

  // Spec 044 AC10 (server part; the token part is the runner unit test of the same name): a claims key rotation changes
  // the sandbox spec of every claims-enabled server only, so the reconciliation rebuilds exactly those sandboxes.
  it('REQ-DP-010 声明令牌不能用作调用令牌，声明密钥轮换即重建启用 claims 的数据沙箱', async () => {
    const server = `c${uniq()}`.slice(0, 9);
    const p = await s.publishData({ serverName: server, claims: true });
    const withClaims = await s.installData(p);
    await s.ready(withClaims, { server, confirm: false });
    const plain = await fresh(false);
    const kc = keyOf(withClaims, p.sha, server);
    const kp = keyOf(plain.installId, plain.sha, plain.server);
    expect(s.runner.sandboxes.get(kc)?.spec.claimsKeys).toEqual({ 'data-claims': 'synthetic-public-key' });
    expect(s.runner.sandboxes.get(kp)?.spec.claimsKeys).toEqual({});
    const puts = (k: string) => s.runner.calls.filter((c) => c === `put ${k}`).length;
    const [before, beforePlain] = [puts(kc), puts(kp)];
    await s.reconcile();
    expect([puts(kc), puts(kp)]).toEqual([before, beforePlain]);
    // Rotation: the distributed public keys change.
    delete s.claimsKeys['data-claims'];
    s.claimsKeys['data-claims-2'] = 'synthetic-public-key-2';
    try {
      await s.reconcile();
      expect(puts(kc)).toBe(before + 1);
      expect(s.runner.sandboxes.get(kc)?.spec.claimsKeys).toEqual({ 'data-claims-2': 'synthetic-public-key-2' });
      expect(puts(kp)).toBe(beforePlain);
    } finally {
      delete s.claimsKeys['data-claims-2'];
      s.claimsKeys['data-claims'] = 'synthetic-public-key';
    }
  });

  it('REQ-DP-009 监督进程判定不可用时数据挂载被拒', async () => {
    const f = await fresh(false);
    s.runner.supervisorDown = true;
    await s.reconcile();
    expect((await runtime(f.installId))[0]?.state).toBe('exited');
    s.runner.supervisorDown = false;
    s.clock.advance(60_000);
    await s.reconcile();
    expect((await runtime(f.installId))[0]?.state).toBe('ready');
  });

  it('REQ-DP-009 运行器报告的租户与固定记录或证书身份不一致即不再使用', async () => {
    const f = await fresh(false);
    s.runner.reportedTenant = s.tenantU;
    await s.reconcile();
    expect((await runtime(f.installId))[0]?.state).toBe('exited');
    expect((await audits('data-runner.pin-mismatch')).length).toBeGreaterThanOrEqual(1);
    s.runner.answers.set('db7.synth-hosp.example', { a: ['10.77.0.30'], aaaa: [] });
    expect((await s.req('POST', '/api/admin/data-sources', s.cookies.ta1!, { name: `源-${uniq()}`, protocol: 'postgresql', hostname: 'db7.synth-hosp.example', port: 5432 })).json().code).toBe('data-runner-unavailable');
    const runners = (await s.req('GET', '/api/platform/data-runners', s.cookies.p1!)).json() as { pinMatches: boolean }[];
    expect(runners[0]?.pinMatches).toBe(false);
    s.runner.reportedTenant = undefined;
    await s.reconcile();
    expect((await s.req('GET', '/api/platform/data-runners', s.cookies.p1!)).json()[0]).toMatchObject({ pinMatches: true, verdict: 'ok' });
  });
});

// Spec 046 AC7 / AC11 (security L8): HTTP data sandboxes are dispatched only to a runner that reports `http` (re-read right
// before each dispatch), a transport the runner reports differently stops the sandbox, a lost session restarts with
// backoff, and stdio specs carry no transport field (unchanged digests).
async function freshHttp(confirm = false): Promise<{ installId: string; sha: string; server: string; key: string }> {
  const server = `h${uniq()}`.slice(0, 9);
  const p = await s.publishData({ serverName: server, http: true });
  const installId = await s.installData(p);
  await s.ready(installId, { server, confirm });
  return { installId, sha: p.sha, server, key: keyOf(installId, p.sha, server) };
}
const runtimeRow = async (installId: string) => (await s.owner.withOwner((tx) => tx.query<{ state: string; failures: number; last_failure_code: string | null; next_attempt_at: Date | null }>('select state, failures, last_failure_code, next_attempt_at from data_plugin_runtime where tenant_id = $1 and install_id = $2', [s.tenantId, installId]))).rows[0];

describe('AC11 运行器传输（规格 046）', () => {
  it('REQ-DP-009 server 只把 HTTP 数据沙箱下发给支持 HTTP 的运行器', async () => {
    // An older runner (no `transports`): not dispatched, not counted as a failure.
    s.runner.transports = undefined;
    const f = await freshHttp();
    await s.reconcile();
    expect(s.runner.calls.some((c) => c === `put ${f.key}`)).toBe(false);
    expect(await runtimeRow(f.installId)).toMatchObject({ state: 'starting', failures: 0, last_failure_code: 'runner-transport-unsupported' });
    // A data mount of the install is unavailable meanwhile (the sandbox is not ready).
    expect((await s.req('GET', `/api/admin/data-plugins/${f.installId}`, s.cookies.ta1!)).json()).toMatchObject({ sandbox: expect.not.stringMatching(/^ready$/) });
    // Re-read right before the dispatch: the runner reported http to the reconcile's first read, then an older runner answered.
    s.runner.transports = ['stdio', 'http'];
    s.runner.transportsSequence.push(['stdio', 'http'], undefined);
    await s.reconcile();
    expect(s.runner.calls.some((c) => c === `put ${f.key}`)).toBe(false);
    expect(await runtimeRow(f.installId)).toMatchObject({ state: 'starting', failures: 0, last_failure_code: 'runner-transport-unsupported' });
    // A runner that supports http: dispatched with the declaration's endpoint.
    await s.reconcile();
    expect(s.runner.sandboxes.get(f.key)?.spec).toMatchObject({ transport: 'http', http: { port: 3000, path: '/mcp' } });
    expect(await runtimeRow(f.installId)).toMatchObject({ state: 'ready', failures: 0 });
    // stdio specs never carry the fields (their digests are unchanged).
    const st = await fresh();
    const spec = s.runner.sandboxes.get(keyOf(st.installId, st.sha, st.server))!.spec as unknown as Record<string, unknown>;
    expect(['transport', 'http'].filter((k) => k in spec)).toEqual([]);
  });

  it('REQ-DP-009 运行器回报的沙箱传输与下发的不一致即停止', async () => {
    const f = await freshHttp();
    await s.reconcile();
    expect(s.runner.sandboxes.get(f.key)?.state).toBe('ready');
    s.runner.sandboxes.get(f.key)!.reportedTransport = 'stdio';
    const calls = s.runner.calls.length;
    await s.reconcile();
    expect(s.runner.calls.slice(calls)).toContain(`delete ${f.key}`);
    expect(await runtimeRow(f.installId)).toMatchObject({ state: 'exited', last_failure_code: 'transport-mismatch' });
  });

  it('REQ-DP-009 HTTP 沙箱因会话失效退出后按退避重启', async () => {
    const f = await freshHttp();
    await s.reconcile();
    const sb = s.runner.sandboxes.get(f.key)!;
    sb.state = 'exited';
    sb.exitReason = 'session-lost';
    await s.reconcile();
    const r = await runtimeRow(f.installId);
    expect(r).toMatchObject({ state: 'exited', failures: 1, last_failure_code: 'session-lost' });
    expect(r!.next_attempt_at).not.toBeNull();
    // Not before the backoff; then rebuilt (a new initialize — the call itself was never retried by the runner).
    const puts = () => s.runner.calls.filter((c) => c === `put ${f.key}`).length;
    const before = puts();
    await s.reconcile();
    expect(puts()).toBe(before);
    s.clock.advance(60_000);
    await s.reconcile();
    expect(puts()).toBe(before + 1);
    expect(await runtimeRow(f.installId)).toMatchObject({ state: 'ready' });
  });
});

describe('NFR-SEC-009 数据沙箱按层分开（规格 024 AC28）', () => {
  it('NFR-SEC-009 每个服务器在个人层与执行者层各有一个沙箱，规格相同、键不同、运行时行带层级', async () => {
    const f = await fresh();
    const personal = keyOf(f.installId, f.sha, f.server);
    const executor = dataPlugins.sandboxKeyOf(f.installId, f.sha, f.server, 'executor');
    expect(s.runner.sandboxes.get(personal)?.state).toBe('ready');
    expect(s.runner.sandboxes.get(executor)?.state).toBe('ready');
    expect(s.runner.sandboxes.get(executor)!.spec).toEqual(s.runner.sandboxes.get(personal)!.spec);
    const rows = (await s.owner.withOwner((tx) => tx.query<{ sandbox_key: string; tier: string }>('select sandbox_key, tier from data_plugin_runtime where tenant_id = $1 and install_id = $2', [s.tenantId, f.installId]))).rows;
    expect(rows.map((r) => [r.sandbox_key, r.tier]).toSorted()).toEqual([[personal, 'personal'], [executor, 'executor']].toSorted());
  });
});
