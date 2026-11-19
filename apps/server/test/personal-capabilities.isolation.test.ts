// Spec 040 (T014) against the compose PostgreSQL: the personal composition and its preparation records (AC1, AC5), the
// "local tools" switch (AC2), sticky rebuilds (AC7), workspace export / reset (AC8), skills (AC12), the executable-content
// source (AC13), personal presets (AC15) and the fixture guard (AC20). The fake kernel runs in personal mode and stand-in
// hosts "prepare" and "verify" generations. Synthetic data only.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { capStack, until, type CapStack } from './personal-cap-stack.ts';

let s: CapStack;
interface Inst {
  id: string;
  spaceId: string;
  purpose: string;
  status: string;
  capabilityPolicy: string;
  profileGeneration: number | null;
  pendingComposition: boolean;
  pendingRebuild: boolean;
  domainOnly: boolean;
  lastRebuild: { reason: string; quarantineDir: string | null } | null;
  lastPreparation: { outcome: string; failureCode: string | null } | null;
}
const create = (who: string, purpose = 'clinical', extra: Record<string, unknown> = {}) => s.req('POST', '/api/sessions', s.cookies[who]!, { spaceId: s.spaceId, purpose, ...extra });
const mine = async (who: string, purpose = 'clinical') => ((await s.req('GET', '/api/me/instances', s.cookies[who]!)).json() as Inst[]).filter((i) => i.purpose === purpose && i.spaceId === s.spaceId).toSorted((a, b) => Number(b.status === 'ready') - Number(a.status === 'ready'))[0];
const stop = async (id: string) => expect((await s.req('POST', `/api/admin/instances/${id}/stop`, s.cookies.admin!)).statusCode).toBe(204);
const records = async (instanceId: string) => (await s.owner.withOwner((tx) => tx.query<{ generation: number; attempt: number; outcome: string; failure_code: string | null; rebuilt: boolean; rebuild_reason: string | null; capability_policy: string }>('select generation, attempt, outcome, failure_code, rebuilt, rebuild_reason, capability_policy from profile_preparations where instance_id = $1 order by started_at, attempt', [instanceId]))).rows;
const events = async (sessionId: string, type: string) => (await s.owner.withOwner((tx) => tx.query<{ type: string }>('select type from session_events where session_id = $1 and type = $2', [sessionId, type]))).rowCount ?? 0;
const config = async (cookie = s.cookies.admin!) => (await s.req('GET', `/api/admin/spaces/${s.spaceId}/config`, cookie)).json() as { revision: number; config: Record<string, unknown>; executablePluginMembers?: number };
const setLocalTools = async (on: boolean) => {
  const c = await config();
  const r = await s.req('PUT', `/api/admin/spaces/${s.spaceId}/config`, s.cookies.admin!, { revision: c.revision, config: { ...c.config, localTools: on } });
  expect(r.statusCode, r.body).toBe(200);
};

const publish = async () => {
  const content = { title: '出院小结助手', description: '合成描述', instructions: '你是出院小结助手（合成）。', tools: [], routes: {} };
  const d = await s.req('POST', '/api/me/preset-drafts', s.cookies.a!, { spaceId: s.spaceId, name: 'discharge', content });
  expect(d.statusCode, d.body).toBe(201);
  const { id, contentHash } = d.json() as { id: string; contentHash: string };
  expect((await s.req('POST', `/api/me/preset-drafts/${id}/submit`, s.cookies.a!, { contentHash })).statusCode).toBe(200);
  const r = await s.req('POST', `/api/spaces/${s.spaceId}/preset-reviews/${id}/approve`, s.cookies.admin!, { contentHash });
  expect(r.statusCode, r.body).toBe(200);
};
const cwdOf = async (instanceId: string, sessionId: string) => {
  const kernelSession = (await s.owner.withOwner((tx) => tx.query<{ kernel_session_id: string }>('select kernel_session_id from sessions where id = $1', [sessionId]))).rows[0]!.kernel_session_id;
  const file = join(s.hosts.root, instanceId, 'state', 'sessions.json');
  return until(async () => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, { cwd: string }>)[kernelSession]?.cwd : undefined), 5000, 'session cwd');
};

beforeAll(async () => {
  s = await capStack('pcap');
}, 120_000);
afterAll(async () => s?.close());

describe('REQ-KER-010 个人组合与准备记录（规格 040 AC1、AC5）', () => {
  it('REQ-KER-011 新个人实例先写 preparing 记录、在准备沙箱中 bootstrap、核对通过后以个人组合启动', async () => {
    const r = await create('a');
    expect(r.statusCode, r.body).toBe(201);
    const inst = (await mine('a'))!;
    expect(inst).toMatchObject({ capabilityPolicy: 'personal', profileGeneration: 1, lastPreparation: { outcome: 'ok' } });
    expect(s.hosts.calls.filter((c) => c.includes(inst.id) && /^(prepare|verify|launch)/.test(c))).toEqual([`prepare ${inst.id} g1`, `verify ${inst.id} g1`, `launch ${inst.id} clinical`]);
    expect(await records(inst.id)).toEqual([{ generation: 1, attempt: 1, outcome: 'ok', failure_code: null, rebuilt: false, rebuild_reason: null, capability_policy: 'personal' }]);
    // The launch carries the prepared generation.
    expect(s.hosts.launches.find((l) => l.instanceId === inst.id)?.profileGeneration).toBe(1);
  });

  it('REQ-KER-011 核对失败即重建并重新准备一次，仍失败即准备失败且保留成员数据', async () => {
    let first = true;
    s.prep.verifyOverride.set('*', () => (first ? ((first = false), []) : undefined));
    try {
      expect((await create('b', 'qc_audit')).statusCode).toBe(201);
      const inst = (await mine('b', 'qc_audit'))!;
      expect((await records(inst.id)).map((x) => [x.generation, x.outcome, x.failure_code ?? x.rebuild_reason])).toEqual([[1, 'failed', 'row-mismatch'], [2, 'ok', 'verify-failed']]);
      expect(s.hosts.calls).toContain(`rebuild ${inst.id}`);
      s.prep.verifyOverride.set('*', () => []);
      const bad = await create('b', 'research');
      expect(bad.statusCode).toBe(503);
      expect(bad.json().code).toBe('profile-preparation-failed');
      const failed = (await mine('b', 'research'))!;
      expect(failed.lastPreparation).toMatchObject({ outcome: 'failed' });
      expect(failed.status).toBe('stopped');
      expect(s.hosts.calls).toContain(`remove ${failed.id} keep=true`);
    } finally {
      s.prep.verifyOverride.delete('*');
    }
  });

  it('REQ-KER-011 带构建脚本的包被拒（build-not-approved）', async () => {
    s.assign([{ memberId: s.members.b!, purpose: 'clinical', fixtures: ['built'] }]);
    try {
      const r = await create('b', 'clinical');
      expect(r.statusCode).toBe(503);
      expect((await mine('b', 'clinical'))!.lastPreparation).toMatchObject({ outcome: 'refused', failureCode: 'build-not-approved' });
    } finally {
      s.assign([]);
    }
  });
});

describe('REQ-KER-010 本地工具开关（规格 040 AC2）', () => {
  it('REQ-TEN-004 空间配置的本地工具字段缺省开启且越权修改被拒', async () => {
    const c = await config();
    expect(c.config.localTools ?? true).toBe(true);
    expect((await s.req('PUT', `/api/admin/spaces/${s.spaceId}/config`, s.cookies.b!, { revision: c.revision, config: { ...c.config, localTools: false } })).statusCode).toBe(403);
    expect((await s.req('PUT', `/api/admin/spaces/${s.spaceId}/config`, s.cookies.admin!, { revision: c.revision, config: { ...c.config, localTools: 'off' } })).statusCode).toBe(400);
  });

  it('REQ-KER-010 本地工具开关计入组合并在空闲后以新组合重启', async () => {
    const before = (await mine('a'))!;
    await setLocalTools(false);
    try {
      expect((await create('a')).statusCode).toBe(201);
      // Never changed in place: the running instance is marked pending.
      expect((await mine('a'))!).toMatchObject({ id: before.id, capabilityPolicy: 'personal', pendingComposition: true });
      await stop(before.id);
      expect((await create('a')).statusCode).toBe(201);
      const after = (await mine('a'))!;
      expect(after.capabilityPolicy).toBe('personal-no-local-tools');
      // Same plugin set: verify only, same generation (next attempt number), no new prepare.
      const rec = await records(after.id);
      expect(rec.at(-1)).toMatchObject({ generation: after.profileGeneration, outcome: 'ok', capability_policy: 'personal-no-local-tools' });
      expect(rec.at(-1)!.attempt).toBeGreaterThan(1);
    } finally {
      await setLocalTools(true);
    }
  });

  it('REQ-KER-010 控制台在关闭本地工具时显示装有可执行插件的成员数', async () => {
    s.assign([{ memberId: s.members.a!, fixtures: ['tool'] }, { memberId: s.members.b!, fixtures: ['notes'] }]);
    try {
      // `notes` carries skills: executable only while local tools are on (AC13).
      expect((await config()).executablePluginMembers).toBe(2);
      await setLocalTools(false);
      expect((await config()).executablePluginMembers).toBe(1);
    } finally {
      await setLocalTools(true);
      s.assign([]);
    }
  });
});

describe('REQ-EGR-005 可执行内容（规格 040 AC13）', () => {
  it('REQ-EGR-005 夹具插件集中的可执行归档使涉及患者数据的空间只限域内', async () => {
    s.assign([{ memberId: s.members.a!, purpose: 'research', fixtures: ['tool'] }]);
    try {
      const r = await create('a', 'research');
      expect(r.statusCode, r.body).toBe(201);
      // The data plane's data-profile answer is unavailable in this stack: involvement is assumed (fail closed).
      expect((await mine('a', 'research'))!.domainOnly).toBe(true);
      expect(await events(r.json().id, 'session.domain-only')).toBe(1);
      expect(s.hosts.generations.get((await mine('a', 'research'))!.id)?.at(-1)?.installed).toEqual(['@guling-fixture/tool@1.0.0']);
    } finally {
      s.assign([{ memberId: s.members.a!, purpose: 'research', fixtures: ['tool'] }]);
    }
  });

  it('REQ-EGR-005 实例停止后会话仍标为个人实例与只限域内（规格 042 安全审查 M3）', async () => {
    const r = await create('a', 'research');
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json().id as string;
    const inst = (await mine('a', 'research'))!;
    expect(inst.domainOnly).toBe(true);
    await stop(inst.id);
    // The labels come from the persisted instance row and the session's own event, not from the (stopped) instance.
    const got = await s.req('GET', `/api/sessions/${id}`, s.cookies.a!);
    expect(got.statusCode, got.body).toBe(200);
    expect(got.json()).toMatchObject({ instanceClass: 'personal', domainOnly: true });
    const listed = ((await s.req('GET', '/api/sessions', s.cookies.a!)).json() as { id: string; instanceClass: string | null; domainOnly: boolean }[]).find((x) => x.id === id);
    expect(listed).toMatchObject({ instanceClass: 'personal', domainOnly: true });
    // Restored for the following tests: the next session starts the instance again.
    expect((await create('a', 'research')).statusCode).toBe(201);
  });

  it('REQ-EGR-005 插件集来源出错即不启动并返回 503', async () => {
    s.breakAssignments();
    try {
      const r = await create('b', 'qc_audit');
      expect(r.statusCode).toBe(503);
      expect(r.json().code).toBe('plugin-set-unavailable');
    } finally {
      s.assign([{ memberId: s.members.a!, purpose: 'research', fixtures: ['tool'] }]);
    }
  });
});

describe('REQ-PLG-007 粘滞重建与工作区隔离（规格 040 AC7、AC8）', () => {
  it('REQ-PLG-007 可执行归档离开组合即标记待重建，重启时重建、隔离工作区、中断会话并通知', async () => {
    const inst = (await mine('a', 'research'))!;
    // A session open on the instance before the change (docs review M4: it ends up interrupted).
    const earlier = (await create('a', 'research')).json() as { id: string };
    s.assign([{ memberId: s.members.a!, purpose: 'research', fixtures: ['notes'] }]);
    expect((await create('a', 'research')).statusCode).toBe(201);
    expect((await mine('a', 'research'))!).toMatchObject({ id: inst.id, pendingComposition: true, pendingRebuild: true });
    await stop(inst.id);
    const next = await create('a', 'research');
    expect(next.statusCode).toBe(201);
    const after = (await mine('a', 'research'))!;
    expect(after.lastRebuild).toMatchObject({ reason: 'executable-left', quarantineDir: '.guling-quarantine-test' });
    expect(s.hosts.calls).toContain(`rebuild ${inst.id}`);
    expect(s.prep.ops).toContain(`${inst.id} quarantine`);
    // The member is told in the session whose start rebuilt the instance.
    expect(await events(next.json().id, 'instance.rebuilt')).toBe(1);
    // The earlier session cannot continue on the rebuilt instance.
    const status = (await s.owner.withOwner((tx) => tx.query<{ status: string }>('select status from sessions where id = $1', [earlier.id]))).rows[0]!.status;
    expect(status).toBe('interrupted');
    // Rebuilt: the sticky executable judgement is cleared (notes has skills; local tools are on → still executable).
    const rec = await records(after.id);
    expect(rec.at(-1)).toMatchObject({ rebuilt: true, rebuild_reason: 'executable-left', outcome: 'ok' });
  });

  it('REQ-SES-010 成员可导出与重置本人工作区，管理员只能重置并通知成员，管理员导出被拒', async () => {
    const inst = (await mine('a', 'research'))!;
    const exp = await s.req('GET', `/api/me/instances/${inst.id}/workspace/export`, s.cookies.a!);
    expect(exp.statusCode, exp.body).toBe(200);
    expect(exp.headers['content-type']).toContain('application/x-tar');
    expect(exp.body).toBe('synthetic-tar');
    // Another member, and the administrator, cannot export it.
    expect((await s.req('GET', `/api/me/instances/${inst.id}/workspace/export`, s.cookies.b!)).statusCode).toBe(404);
    expect((await s.req('GET', `/api/me/instances/${inst.id}/workspace/export`, s.cookies.admin!)).statusCode).toBe(404);
    // There is no administrator export route.
    expect((await s.req('GET', `/api/admin/instances/${inst.id}/workspace/export`, s.cookies.admin!)).statusCode).toBeGreaterThanOrEqual(400);
    const otherReset = await s.req('POST', `/api/me/instances/${inst.id}/workspace/reset`, s.cookies.b!, { confirm: true });
    expect(otherReset.statusCode, otherReset.body).toBe(404);
    expect((await s.req('POST', `/api/admin/instances/${inst.id}/workspace/reset`, s.cookies.a!, { confirm: true })).statusCode).toBe(403);
    expect((await s.req('POST', `/api/me/instances/${inst.id}/workspace/reset`, s.cookies.a!, { confirm: true })).statusCode).toBe(204);
    expect((await s.req('POST', `/api/admin/instances/${inst.id}/workspace/reset`, s.cookies.admin!, { confirm: true })).statusCode).toBe(204);
    expect(s.prep.ops.filter((o) => o === `${inst.id} reset`)).toHaveLength(2);
    const audits = await s.owner.withOwner((tx) => tx.query<{ type: string; target: string; actor: string }>("select type, target, actor from audit_events where tenant_id = $1 and type in ('workspace.exported', 'workspace.reset', 'workspace.reset-notified') order by seq", [s.tenantId]));
    expect(audits.rows.map((r) => r.type)).toEqual(['workspace.exported', 'workspace.reset', 'workspace.reset', 'workspace.reset-notified']);
    expect(audits.rows.at(-1)!.target).toBe(s.members.a);
  });
});

describe('REQ-PLG-007 skill 清单（规格 040 AC12）', () => {
  it('REQ-PLG-007 skill 清单含插件、工作区与个人 skill，只对会话本人可见', async () => {
    const session = (await create('a', 'research')).json() as { id: string };
    const inst = (await mine('a', 'research'))!;
    s.prep.skillsOf.set(inst.id, [{ name: 'ws-skill', description: '工作区 skill', source: 'workspace' }, { name: 'my-skill', description: '个人​ skill', source: 'personal' }]);
    const r = await s.req('GET', `/api/sessions/${session.id}/skills`, s.cookies.a!);
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json() as { skills: { name: string; description: string; source: string }[]; partial: boolean };
    expect(body.skills.map((k) => `${k.source}:${k.name}`).toSorted()).toEqual(['personal:my-skill', 'plugin:note-skill', 'workspace:ws-skill']);
    // Bidi and zero-width characters are removed.
    expect(body.skills.every((k) => !/[​-‏‪-‮]/.test(k.description))).toBe(true);
    expect(s.prep.ops).toContain(`${inst.id} index-skills /data/ws/${s.tenantId}/${s.spaceId}/${s.members.a}/research`);
    for (const other of ['b', 'admin']) expect((await s.req('GET', `/api/sessions/${session.id}/skills`, s.cookies[other]!)).statusCode, other).toBe(404);
  });
});

describe('REQ-SES-010 个人实例的 preset 会话（规格 040 AC15）', () => {
  it('REQ-SES-010 preset 集合计入组合，新 preset 在空闲重启前沿用只读工作目录', async () => {
    const running = (await mine('a'))!;
    await publish();
    const fallback = await create('a', 'clinical', { preset: 'discharge' });
    expect(fallback.statusCode, fallback.body).toBe(201);
    // The running composition does not hold the new preset: pending, and the 9.1 read-only directory.
    expect((await mine('a'))!).toMatchObject({ id: running.id, pendingComposition: true });
    expect(await cwdOf(running.id, fallback.json().id)).toMatch(new RegExp(`/${s.members.a}~p[0-9a-f]{32}$`));
    expect(s.hosts.instructionPaths.some((p) => p.startsWith(running.id) && p.includes('.guling-presets'))).toBe(false);
  });

  it('REQ-SES-010 个人实例 preset 会话的工作目录可写且读到只读的 preset 说明', async () => {
    const running = (await mine('a'))!;
    await stop(running.id);
    const r = await create('a', 'clinical', { preset: 'discharge' });
    expect(r.statusCode, r.body).toBe(201);
    const inst = (await mine('a'))!;
    const launch = s.hosts.launches.filter((l) => l.instanceId === inst.id).at(-1)!;
    expect(launch.presets).toHaveLength(1);
    const h = launch.presets[0]!;
    // The preset file is delivered for the composition's preset; the session works in its writable work/.
    expect(launch.files).toContain(`${s.tenantId}/${s.spaceId}/${s.members.a}/.guling-presets/clinical-${h}/AGENTS.md`);
    expect(await cwdOf(inst.id, r.json().id)).toBe(`/data/ws/${s.tenantId}/${s.spaceId}/${s.members.a}/.guling-presets/clinical-${h}/work`);
    // The session's preset hash is the personal file's hash.
    const row = (await s.owner.withOwner((tx) => tx.query<{ preset_hash: Buffer }>('select preset_hash from sessions where id = $1', [r.json().id]))).rows[0]!;
    expect(row.preset_hash.toString('hex').slice(0, 32)).toBe(h);
  });
});

describe('REQ-SES-010 宿主数据预算（规格 040：首次准备即分配实例数据）', () => {
  it('REQ-SES-010 首次准备遇到宿主数据预算不足时驱逐本租户最久未用的保留数据后重试', async () => {
    // Retained data on every host (all instances stopped, data kept); every host is full for a first preparation until
    // some retained data of this tenant is dropped.
    const all = ((await s.req('GET', '/api/admin/instances', s.cookies.admin!)).json() as { instances: { id: string; status: string; instanceClass: string }[] }).instances;
    for (const i of all.filter((x) => x.instanceClass === 'personal' && x.status === 'ready')) await stop(i.id);
    expect([...s.hosts.data.values()].filter((d) => d.retained).length).toBeGreaterThan(1);
    for (const h of new Set([...s.hosts.data.values()].map((d) => d.host))) s.hosts.prepareBudgetFull.add(h);
    try {
      const before = s.hosts.calls.length;
      const r = await create('a', 'qc_audit');
      expect(r.statusCode, `${r.body} ${JSON.stringify(s.hosts.calls.slice(before))}`).toBe(201);
      expect(s.hosts.calls.slice(before).some((c) => /^remove .* keep=false$/.test(c))).toBe(true);
    } finally {
      s.hosts.prepareBudgetFull.clear();
    }
  });
});

describe('REQ-KER-011 夹具守卫（规格 040 AC20）', () => {
  it('REQ-KER-011 放置宿主报告生产形态时拒绝非空的夹具插件集', async () => {
    // Security review M2: the placement host's authenticated health decides (here every host says `production`).
    for (const h of new Set([...s.hosts.data.values()].map((d) => d.host))) s.hosts.forms.set(h, 'production');
    for (const h of s.hosts.hosts().map((x) => x.hostId)) s.hosts.forms.set(h, 'production');
    s.assign([{ memberId: s.members.a!, purpose: 'clinical', fixtures: ['notes'] }]);
    try {
      const inst = (await mine('a'))!;
      if (inst?.status === 'ready') await stop(inst.id);
      const r = await create('a', 'clinical');
      expect(r.statusCode, r.body).toBe(503);
      expect(r.json().code).toBe('plugin-set-unavailable');
    } finally {
      s.hosts.forms.clear();
      s.assign([]);
    }
  });

  it('REQ-KER-011 宿主拒绝夹具插件集时保留成员的实例数据（复审 N1）', async () => {
    const pool = s.deps.runtime.pool as unknown as { pluginsOnHost?: (h: string) => Promise<boolean> };
    const original = pool.pluginsOnHost;
    pool.pluginsOnHost = async () => false;
    s.assign([{ memberId: s.members.b!, purpose: 'research', fixtures: ['notes'] }]);
    const before = s.hosts.calls.length;
    try {
      const r = await create('b', 'research');
      expect(r.statusCode).toBe(503);
      expect(r.json().code).toBe('plugin-set-unavailable');
      // The instance is removed with its data kept, never wiped.
      expect(s.hosts.calls.slice(before).some((c) => /^remove .* keep=false$/.test(c))).toBe(false);
    } finally {
      pool.pluginsOnHost = original;
      s.assign([]);
    }
  });
});
