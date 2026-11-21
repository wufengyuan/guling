// Spec 038 (step 6.4) end to end against the compose PostgreSQL, the fake kernel, the in-process data plane and fake
// plugin runners / supervisors: the authorization table (fixture first), checks, submission, review by a non-author
// owner, immutable versions, trial sessions on the trial pool, tenant pinning and audit. Synthetic data only.
import { testSuite } from '@guling/crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { manifestHash, RunnerLoadError, type ListedTool, type PluginCatalogControl, type RunnerControl, type RunnerState, type SupervisorClient, type Verdict } from '@guling/core';
import { accessStack, loginOf, PASSWORD, type AccessStack, type Res } from './access-stack.ts';

/** Fake runner containers and their supervisors: recycle restarts (new observed instance); loads are recorded. */
class FakeRunners {
  readonly instances = new Map<string, number>();
  readonly loaded = new Map<string, { tenantId: string; pluginId: string; bundleHash: string } | null>();
  readonly loads: string[] = [];
  readonly recycles: string[] = [];
  readonly evicted: string[] = [];
  tools: ListedTool[] = [{ name: 'bmi_category', title: 'BMI 分级', description: '按合成参考表给出 BMI 分级', inputSchema: { type: 'object', properties: {} }, _meta: { guling: { kind: 'read', level: 'L0' } } }];
  readonly ids: { id: string; class: 'trial' | 'production' }[];
  constructor(ids: { id: string; class: 'trial' | 'production' }[]) {
    this.ids = ids;
    for (const r of ids) {
      this.instances.set(r.id, 1);
      this.loaded.set(r.id, null);
    }
  }
  control: RunnerControl = {
    state: async (id): Promise<RunnerState> => {
      const l = this.loaded.get(id) ?? null;
      return { runnerId: id, class: this.ids.find((r) => r.id === id)!.class, bootNonce: `n${this.instances.get(id)}`, sandbox: 'gvisor', rootLimits: 'strict', keyCheck: 'strict', userns: 'host', tenantId: l?.tenantId ?? null, loaded: l === null ? null : { pluginId: l.pluginId, bundleHash: l.bundleHash } };
    },
    load: async (id, req) => {
      if (this.loaded.get(id) !== null) throw new RunnerLoadError('already-loaded');
      this.loads.push(`${id}:${req.tenantId}`);
      this.loaded.set(id, { tenantId: req.tenantId, pluginId: req.pluginId, bundleHash: req.bundleHash });
    },
    recycle: async (id) => {
      this.recycles.push(id);
      this.instances.set(id, this.instances.get(id)! + 1);
      this.loaded.set(id, null);
    },
  };
  supervisors = (): Map<string, SupervisorClient> =>
    new Map(this.ids.map((r) => [r.id, { verify: async (): Promise<Verdict> => ({ clean: true, processCount: 2, residualCgroups: 0, callsDirEmpty: true, runscStateEmpty: true, limitsMatch: true, runnerInstance: String(this.instances.get(r.id)), observedAt: new Date().toISOString() }) }]));
  catalog: PluginCatalogControl = {
    refresh: async () => ({ collected: true, manifest: this.tools, manifestHash: manifestHash(this.tools, testSuite().hash), problems: [] }),
    evict: async (id) => void this.evicted.push(id),
  };
}

const runners = new FakeRunners([
  { id: 'plugin-runner-t1', class: 'trial' },
  { id: 'plugin-runner-t2', class: 'trial' },
  { id: 'plugin-runner-p1', class: 'production' },
]);
let s: AccessStack;
const ids: Record<string, string> = {};
const c: Record<string, string> = {};
type Role = 'author' | 'otherDeveloper' | 'spaceOwner' | 'tenantAdmin' | 'member' | 'grantee' | 'auditor' | 'platformAdmin';
const ROLE_COOKIE: Record<Role, () => string> = {
  author: () => c.dev!,
  otherDeveloper: () => c.dev2!,
  spaceOwner: () => s.cookies.ob!,
  tenantAdmin: () => c.adm2!,
  member: () => c.mem!,
  grantee: () => s.cookies.x!,
  auditor: () => s.cookies.aud!,
  platformAdmin: () => s.cookies.admin!,
};

const EXAMPLE = join(import.meta.dirname, '../../../packages/mcp-kit/examples/plugin-bmi/src');
const bundleOf = (name: string, extra = '') => {
  const files: Record<string, string> = {};
  for (const f of readdirSync(EXAMPLE)) files[`src/${f}`] = readFileSync(join(EXAMPLE, f), 'utf8').replaceAll("'p-bmi'", `'${name}'`);
  if (extra !== '') files['src/main.ts'] += `\n// ${extra}\n`;
  return { format: 1 as const, name, files };
};
const base = (spaceId = s.B) => `/api/spaces/${spaceId}/plugins`;
const create = async (cookie: string, name: string, spaceId = s.B) => {
  const r = await s.req('POST', base(spaceId), cookie, { name, title: '合成 BMI', description: '合成参考表' });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string; name: string };
};
const upload = (cookie: string, pluginId: string, name: string, extra = '', spaceId = s.B) => s.req('PUT', `${base(spaceId)}/${pluginId}/draft`, cookie, { bundle: bundleOf(name, extra) });
const checked = async (cookie: string, pluginId: string, name: string, extra = '', spaceId = s.B) => {
  expect((await upload(cookie, pluginId, name, extra, spaceId)).statusCode).toBe(200);
  const r = await s.req('POST', `${base(spaceId)}/${pluginId}/draft/check`, cookie);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { bundleHash: string; check: { status: string } };
};
const submit = (cookie: string, pluginId: string, hash: string, spaceId = s.B) => s.req('POST', `${base(spaceId)}/${pluginId}/draft/submit`, cookie, { bundleHash: hash, syntheticOnly: true });
const approve = (cookie: string, pluginId: string, hash: string, spaceId = s.B) => s.req('POST', `/api/spaces/${spaceId}/plugin-reviews/${pluginId}/approve`, cookie, { bundleHash: hash });
const trial = (cookie: string, pluginIds: string[], spaceId = s.B) => s.req('POST', '/api/sessions', cookie, { spaceId, purpose: 'clinical', pluginDraftIds: pluginIds });
const closeAll = async (cookie: string) => {
  for (const x of (await s.req('GET', '/api/sessions', cookie)).json() as { id: string; status: string }[]) if (x.status === 'active') await s.req('DELETE', `/api/sessions/${x.id}`, cookie);
};
const runnerOf = async (id: string) => ((await s.owner.withOwner((tx) => tx.query('select plugin_drafts from sessions where id = $1', [id]))).rows[0] as { plugin_drafts: { runnerId: string }[] }).plugin_drafts[0]!.runnerId;
/** Frees every trial runner (as idle recycling would). */
const recycleAll = async (tenantId = s.tenantId) => {
  for (const r of runners.ids) await s.runnerPool.recycle(tenantId, r.id, 'test').catch(() => undefined);
};

beforeAll(async () => {
  s = await accessStack('plugins', { plugins: { runners: runners.ids.map((r) => ({ ...r, control: 'http://unused', key: 'unused' })), supervisors: runners.supervisors(), productionClass: 'enabled', trialIdleMinutes: 5, control: runners.control, catalog: runners.catalog } });
  for (const [name, tenantRoles] of [['dev', []], ['dev2', []], ['mem', []], ['adm2', ['tenant_admin']]] as const) {
    const m = await s.req('POST', '/api/admin/members', s.cookies.admin!, { login: loginOf(name), displayName: `合成${name}`, password: PASSWORD, tenantRoles });
    expect(m.statusCode, m.body).toBe(201);
    ids[name] = m.json().id;
  }
  // The fake runner ids are global (one row per runner across tenants): rows left by an interrupted earlier run would
  // pin them to a tenant of that run. Start (and end) with none.
  await s.owner.withOwner((tx) => tx.query("delete from plugin_runner_assignments where runner_id like 'plugin-runner-%'"));
  const put = (space: string, m: string, roles: string[]) => s.req('PUT', `/api/admin/spaces/${space}/members/${m}`, s.cookies.admin!, { roles });
  await put(s.B, ids.dev!, ['developer', 'member']);
  await put(s.B, ids.dev2!, ['developer', 'member']);
  await put(s.B, ids.mem!, ['member']);
  for (const name of ['dev', 'dev2', 'mem', 'adm2']) c[name] = await s.login(loginOf(name));
  const g = await s.req('POST', '/api/space-grants', s.cookies.x!, { spaceId: s.B, reason: '合成理由：跨科会诊，仅供测试', durationMinutes: 60 });
  expect(g.statusCode, g.body).toBe(201);
  expect((await s.req('POST', `/api/space-grants/${g.json().id}/decision`, s.cookies.ob!, { action: 'approve', roles: ['nurse'] })).statusCode).toBe(200);
}, 180_000);
afterAll(async () => {
  await s?.owner.withOwner((tx) => tx.query("delete from plugin_runner_assignments where runner_id like 'plugin-runner-%'")).catch(() => undefined);
  await s?.close();
});

describe('REQ-FAC-002 插件授权表（期望文件 fixtures/plugin-visibility.json）', () => {
  it('REQ-FAC-002 插件草稿对他人不可见', async () => {
    const fixture = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/plugin-visibility.json'), 'utf8')) as { roles: Role[]; rows: { op: string; expect: Record<Role, number | 'contains' | 'empty' | 'metadata'> }[] };
    const p = await create(c.dev!, 'p-vis');
    let hash = '';
    let versionId = '';
    const check = (op: string, role: Role, res: Res, want: number | 'contains' | 'empty' | 'metadata', needle: string) => {
      if (typeof want === 'number') expect(res.statusCode, `${op} ${role} ${res.body}`).toBe(want);
      else {
        expect(res.statusCode, `${op} ${role} ${res.body}`).toBe(200);
        if (want === 'metadata') expect(res.json().bundle, `${op} ${role}`).toBeUndefined();
        else expect(res.body.includes(needle), `${op} ${role}`).toBe(want === 'contains');
      }
      if (res.statusCode === 404) expect(res.json().code, `${op} ${role}`).toMatch(/^(plugin-not-found|not-found)$/);
    };
    const order = (line: { expect: Record<Role, unknown> }) => fixture.roles.toSorted((a, b) => Number(typeof line.expect[a] === 'number' && (line.expect[a] as number) < 300) - Number(typeof line.expect[b] === 'number' && (line.expect[b] as number) < 300));
    for (const r of fixture.rows) {
      for (const role of order(r)) {
        const cookie = ROLE_COOKIE[role]();
        const want = r.expect[role];
        switch (r.op) {
          case 'createPlugin': {
            const res = await s.req('POST', base(), cookie, { name: `p-vis-${role.toLowerCase()}`, title: '合成', description: '' });
            check(r.op, role, res, want, '');
            if (res.statusCode === 201) expect((await s.req('DELETE', `${base()}/${res.json().id}`, cookie)).statusCode).toBe(204);
            break;
          }
          case 'listBeforePublish':
          case 'listAfterPublish':
            check(r.op, role, await s.req('GET', base(), cookie), want, '"p-vis"');
            break;
          case 'readDraft':
            check(r.op, role, await s.req('GET', `${base()}/${p.id}/draft`, cookie), want, '');
            break;
          case 'uploadDraft': {
            const res = await upload(cookie, p.id, 'p-vis');
            check(r.op, role, res, want, '');
            if (res.statusCode === 200) hash = res.json().bundleHash;
            break;
          }
          case 'checkDraft':
            check(r.op, role, await s.req('POST', `${base()}/${p.id}/draft/check`, cookie), want, '');
            break;
          case 'trialSession': {
            const res = await trial(cookie, [p.id]);
            check(r.op, role, res, want, '');
            if (res.statusCode === 201) await s.req('DELETE', `/api/sessions/${res.json().id}`, cookie);
            break;
          }
          case 'submitDraft':
            check(r.op, role, await submit(cookie, p.id, hash), want, '');
            break;
          case 'listReviews':
            check(r.op, role, await s.req('GET', `/api/spaces/${s.B}/plugin-reviews`, cookie), want, p.id);
            break;
          case 'getReview':
            check(r.op, role, await s.req('GET', `/api/spaces/${s.B}/plugin-reviews/${p.id}`, cookie), want, '');
            break;
          case 'approve': {
            const res = await approve(cookie, p.id, hash);
            check(r.op, role, res, want, '');
            if (res.statusCode === 200) versionId = res.json().id;
            break;
          }
          case 'readVersion':
            check(r.op, role, await s.req('GET', `${base()}/${p.id}/versions/${versionId}`, cookie), want, '');
            break;
          case 'retire': {
            const res = await s.req('POST', `${base()}/${p.id}/retire`, cookie);
            check(r.op, role, res, want, '');
            if (res.statusCode === 200) await s.req('POST', `${base()}/${p.id}/resume`, cookie);
            break;
          }
          default:
            throw new Error(`unknown op ${r.op}`);
        }
      }
    }
    await recycleAll();
  });
});

describe('plugin drafts, checks and review (spec 038 design 7)', () => {
  it('REQ-DP-003 检查记录清单与问题，杂凑变化即失效', async () => {
    const p = await create(c.dev!, 'p-check');
    const d = await checked(c.dev!, p.id, 'p-check');
    expect(d.check).toMatchObject({ status: 'passed', current: true, problems: [] });
    expect((d.check as unknown as { manifest: { busName: string }[] }).manifest[0]!.busName).toBe('p-check_bmi_category');
    const audit = await s.audits('plugin.checked');
    expect(audit.at(-1)!.after).toMatchObject({ pluginId: p.id, status: 'passed', bundleHash: d.bundleHash });
    // A new bundle resets the check: submitting the old hash or without a check is refused.
    const changed = (await upload(c.dev!, p.id, 'p-check', 'changed')).json();
    expect(changed.check.status).toBe('unchecked');
    expect((await submit(c.dev!, p.id, d.bundleHash)).json().code).toBe('plugin-hash-mismatch');
    expect((await submit(c.dev!, p.id, changed.bundleHash)).json().code).toBe('plugin-check-required');
    // A tool breaking the plugin rules fails the check with fixed codes (never plugin output).
    runners.tools = [{ ...runners.tools[0]!, _meta: { guling: { kind: 'write', level: 'L1' } } }];
    (runners.catalog as { refresh: PluginCatalogControl['refresh'] }).refresh = async () => ({ collected: false, manifest: runners.tools, manifestHash: manifestHash(runners.tools, testSuite().hash), problems: [{ code: 'tool-not-read-only', tool: 'bmi_category', message: '插件工具只能是只读工具' }] });
    const bad = await s.req('POST', `${base()}/${p.id}/draft/check`, c.dev!);
    expect(bad.json().check).toMatchObject({ status: 'failed', problems: [{ code: 'tool-not-read-only' }] });
    runners.tools = [{ ...runners.tools[0]!, _meta: { guling: { kind: 'read', level: 'L0' } } }];
    (runners.catalog as { refresh: PluginCatalogControl['refresh'] }).refresh = async () => ({ collected: true, manifest: runners.tools, manifestHash: manifestHash(runners.tools, testSuite().hash), problems: [] });
    // An invalid bundle is refused before anything is stored.
    const invalid = await s.req('PUT', `${base()}/${p.id}/draft`, c.dev!, { bundle: { format: 1, name: 'p-check', files: { 'src/main.ts': "import fs from 'node:fs';\n" } } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe('plugin-bundle-invalid');
    await recycleAll();
  });

  it('REQ-FAC-004 非作者的空间负责人批准后上线', async () => {
    const p = await create(c.dev!, 'p-live');
    const d = await checked(c.dev!, p.id, 'p-live');
    expect((await submit(c.dev!, p.id, d.bundleHash)).statusCode).toBe(200);
    const v = await approve(s.cookies.ob!, p.id, d.bundleHash);
    expect(v.statusCode, v.body).toBe(200);
    expect(v.json()).toMatchObject({ version: 1, bundleHash: d.bundleHash, fallback: false });
    expect((await s.audits('plugin.approved')).at(-1)!.after).toMatchObject({ pluginId: p.id, version: 1, bundleHash: d.bundleHash });
    // The reconcile loop loads it on a production runner (fakes; production class enabled in this stack). The single
    // production runner must be free: retire every other published plugin of the tenant first.
    for (const spaceId of [s.A, s.B]) for (const other of (await s.req('GET', base(spaceId), c.adm2!)).json() as { id: string; status: string; currentVersion: unknown }[]) if (other.id !== p.id && other.currentVersion !== null && other.status === 'active') await s.req('POST', `${base(spaceId)}/${other.id}/retire`, c.adm2!);
    await recycleAll();
    await s.runnerPool.reconcile([s.tenantId]);
    const view = (await s.req('GET', `${base()}/${p.id}`, s.cookies.ob!)).json();
    expect(view.serving).toEqual({ state: 'online', reason: null });
    expect(runners.loaded.get('plugin-runner-p1')?.pluginId).toBe(p.id);
    // Retire: access revoked, runner recycled after eviction.
    expect((await s.req('POST', `${base()}/${p.id}/retire`, s.cookies.ob!)).json().serving.state).toBe('retired');
    expect(runners.evicted).toContain('plugin-runner-p1');
  });

  it('REQ-FAC-004 兜底审核人为作者时拒绝', async () => {
    // Space A: oa is its only owner and authors the plugin → nobody else in the space can review; a tenant admin who is
    // not the author is the fallback, the author never is.
    const p = await create(s.cookies.oa!, 'p-fallback', s.A);
    const d = await checked(s.cookies.oa!, p.id, 'p-fallback', '', s.A);
    expect((await submit(s.cookies.oa!, p.id, d.bundleHash, s.A)).statusCode).toBe(200);
    expect((await approve(s.cookies.oa!, p.id, d.bundleHash, s.A)).statusCode).toBe(404);
    const reviews = (await s.req('GET', `/api/spaces/${s.A}/plugin-reviews`, c.adm2!)).json() as { pluginId: string; fallback: boolean }[];
    expect(reviews.find((r) => r.pluginId === p.id)?.fallback).toBe(true);
    const ok = await approve(c.adm2!, p.id, d.bundleHash, s.A);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().fallback).toBe(true);
    // The database refuses an approver equal to the author even if the service were bypassed.
    await expect(s.owner.withOwner((tx) => tx.query('update plugin_versions set approved_by = author_id where id = $1', [ok.json().id]))).rejects.toThrow();
    await recycleAll();
  });

  it('REQ-FAC-004 批准杂凑不一致即拒绝', async () => {
    const p = await create(c.dev2!, 'p-hash');
    const d = await checked(c.dev2!, p.id, 'p-hash');
    expect((await submit(c.dev2!, p.id, d.bundleHash)).statusCode).toBe(200);
    const r = await approve(s.cookies.ob!, p.id, 'f'.repeat(64));
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('plugin-hash-mismatch');
    // A submitted draft is frozen: the author cannot change the bundle under review.
    expect((await upload(c.dev2!, p.id, 'p-hash', 'sneaky')).json().code).toBe('plugin-draft-locked');
    await recycleAll();
  });

  it('REQ-AUD-001 批准审计失败即回滚', async () => {
    const p = await create(c.dev!, 'p-audit');
    const d = await checked(c.dev!, p.id, 'p-audit');
    expect((await submit(c.dev!, p.id, d.bundleHash)).statusCode).toBe(200);
    s.failAudit.add('plugin.approved');
    try {
      expect((await approve(s.cookies.ob!, p.id, d.bundleHash)).statusCode).toBe(503);
    } finally {
      s.failAudit.delete('plugin.approved');
    }
    expect((await s.req('GET', `${base()}/${p.id}/versions`, c.dev!)).json()).toEqual([]);
    expect((await s.req('GET', `${base()}/${p.id}/draft`, c.dev!)).json().state).toBe('submitted');
    await recycleAll();
  });
});

describe('trial sessions (spec 038 design 6)', () => {
  it('REQ-FAC-002 插件试跑会话在试跑池实例上', async () => {
    await closeAll(c.dev!);
    const p = await create(c.dev!, 'p-trial');
    await checked(c.dev!, p.id, 'p-trial');
    const r = await trial(c.dev!, [p.id]);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ trial: true, pluginDrafts: [{ pluginId: p.id, name: 'p-trial' }] });
    const row = (await s.owner.withOwner((tx) => tx.query('select s.plugin_drafts, k.trial from sessions s join kernel_instances k on k.tenant_id = s.tenant_id and k.id = s.instance_id where s.id = $1', [r.json().id]))).rows[0] as { plugin_drafts: { runnerId: string }[]; trial: boolean };
    expect(row.trial).toBe(true);
    expect(row.plugin_drafts[0]!.runnerId).toMatch(/^plugin-runner-t[12]$/);
    expect((await s.audits('session.created')).find((a) => a.target === r.json().id)!.after).toMatchObject({ pluginDrafts: [{ pluginId: p.id }] });
    // The snapshot is immutable.
    await expect(s.owner.withOwner((tx) => tx.query("update sessions set plugin_drafts = '[]'::jsonb where id = $1", [r.json().id]))).rejects.toThrow();
    await closeAll(c.dev!);
    await recycleAll();
  });

  it('REQ-FAC-004 删除带试跑分配的插件：先回收运行容器再删除', async () => {
    await closeAll(c.dev2!);
    await recycleAll();
    const p = await create(c.dev2!, 'p-del');
    await checked(c.dev2!, p.id, 'p-del');
    const held = [...runners.loaded.entries()].find(([, l]) => l?.pluginId === p.id)?.[0];
    expect(held).toBeDefined();
    const r = await trial(c.dev2!, [p.id]);
    expect(r.statusCode, r.body).toBe(201);
    const del = await s.req('DELETE', `${base()}/${p.id}`, c.dev2!);
    expect(del.statusCode, del.body).toBe(204);
    expect(runners.loaded.get(held!)).toBeNull();
    expect((await s.req('GET', `/api/sessions/${r.json().id}`, c.dev2!)).json().status).toBe('closed');
    await recycleAll();
  });

  it('REQ-FAC-002 不同作者不共用运行容器', async () => {
    await closeAll(c.dev!);
    await closeAll(c.dev2!);
    const a = await create(c.dev!, 'p-share-a');
    const b = await create(c.dev2!, 'p-share-b');
    await checked(c.dev!, a.id, 'p-share-a');
    await checked(c.dev2!, b.id, 'p-share-b');
    const ra = await trial(c.dev!, [a.id]);
    const rb = await trial(c.dev2!, [b.id]);
    expect(ra.statusCode, ra.body).toBe(201);
    expect(rb.statusCode, rb.body).toBe(201);
    expect(await runnerOf(ra.json().id)).not.toBe(await runnerOf(rb.json().id));
    await closeAll(c.dev!);
    await closeAll(c.dev2!);
    await recycleAll();
  });

  it('REQ-TEN-002 演示租户与 e2e 租户先后试跑与使用插件', async () => {
    // Tenant pinning: a runner serves one tenant at a time; another tenant gets it only after a supervisor-confirmed
    // restart. Both trial runners are first taken by the two tenants, then a third claim waits for a recycle.
    await closeAll(c.dev!);
    await recycleAll();
    const otherAdmin = await s.login('root', 'other');
    expect((await s.req('PUT', `/api/admin/spaces/${s.ids.otherSpace}/members/${s.ids.otherX}`, otherAdmin, { roles: ['developer', 'member'] })).statusCode).toBe(200);
    const ox = await s.login('ox', 'other');
    const mine = await create(c.dev!, 'p-pin-a');
    await checked(c.dev!, mine.id, 'p-pin-a');
    const theirs = await create(ox, 'p-pin-b', s.ids.otherSpace);
    await checked(ox, theirs.id, 'p-pin-b', '', s.ids.otherSpace);
    const pinned = [...runners.loaded.entries()].filter(([, l]) => l !== null).map(([id, l]) => `${id}:${l!.tenantId}`).toSorted();
    expect(pinned).toHaveLength(2);
    expect(new Set(pinned.map((x) => x.split(':')[1]))).toEqual(new Set([s.tenantId, s.otherTenantId]));
    // No free trial runner: the first tenant's next check is 503 until the other tenant's runner is recycled.
    const third = await create(c.dev2!, 'p-pin-c');
    expect((await upload(c.dev2!, third.id, 'p-pin-c')).statusCode).toBe(200);
    const busy = await s.req('POST', `${base()}/${third.id}/draft/check`, c.dev2!);
    expect(busy.statusCode).toBe(503);
    expect(busy.json().code).toBe('plugin-runner-unavailable');
    const otherRunner = pinned.find((x) => x.endsWith(s.otherTenantId))!.split(':')[0]!;
    const instance = runners.instances.get(otherRunner)!;
    await s.runnerPool.recycle(s.otherTenantId, otherRunner, 'idle');
    expect(runners.instances.get(otherRunner)).toBe(instance + 1);
    expect((await s.req('POST', `${base()}/${third.id}/draft/check`, c.dev2!)).json().check.status).toBe('passed');
    expect(runners.loaded.get(otherRunner)?.tenantId).toBe(s.tenantId);
    await recycleAll();
    await recycleAll(s.otherTenantId);
  });
});
