// Spec 056 package C (REQ-MEM-001..003): memory items — scope and role matrix, candidates and confirmation (never by the
// proposer), hard delete, L1-only content (identifier rules on write and again at render time), audit-or-refuse, and
// the "## 记忆" section of AGENTS.md. Synthetic data only.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AuditEvent } from '../src/audit.ts';
import type { Principal } from '../src/authz.ts';
import type { TenantHmac } from '../src/envelope/ports.ts';
import { MemoryService, type MemoryRecord, type MemoryScope, type MemoryStore, type NewMemoryRecord } from '../src/memory/memory.ts';
import { MAX_CONFIRMED_PER_SCOPE, renderMemorySection } from '../src/memory/render.ts';
import { WorkspaceService } from '../src/workspace.ts';
import { MemoryFs, MemoryInstructions } from './runtime-fakes.ts';

const T = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const S = '33333333-3333-4333-8333-333333333333';
const S2 = '44444444-4444-4444-8444-444444444444';
const ADMIN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DOC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NURSE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OUTSIDER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const admin: Principal = { tenantId: T, memberId: ADMIN, platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map(), memberships: new Set() };
const owner: Principal = { tenantId: T, memberId: OWNER, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[S, ['member', 'space_owner']]]), memberships: new Set([S]) };
const doctor: Principal = { tenantId: T, memberId: DOC, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[S, ['member', 'doctor']]]), memberships: new Set([S]) };
const nurse: Principal = { tenantId: T, memberId: NURSE, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[S, ['member']]]), memberships: new Set([S]) };
const outsider: Principal = { tenantId: T, memberId: OUTSIDER, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[S2, ['member']]]), memberships: new Set([S2]) };
const platformOnly: Principal = { tenantId: T, memberId: OUTSIDER, platformAdmin: true, tenantRoles: [], spaceRoles: new Map(), memberships: new Set() };

class FakeStore implements MemoryStore {
  rows: (MemoryRecord & { tenantId: string })[] = [];
  private seq = 0;
  private scopeId(r: MemoryRecord, tenantId: string) {
    return r.scope === 'tenant' ? tenantId : r.scope === 'space' ? r.spaceId : r.ownerMemberId;
  }
  async list(tenantId: string, scope: MemoryScope, scopeId: string) {
    return this.rows.filter((r) => r.tenantId === tenantId && r.scope === scope && this.scopeId(r, tenantId) === scopeId);
  }
  async get(tenantId: string, id: string) {
    return this.rows.find((r) => r.tenantId === tenantId && r.id === id);
  }
  async confirmedContents(tenantId: string, scope: MemoryScope, scopeId: string) {
    return (await this.list(tenantId, scope, scopeId)).filter((r) => r.status === 'confirmed').map((r) => r.content);
  }
  async insert(tenantId: string, r: NewMemoryRecord) {
    const now = new Date(Date.UTC(2026, 10, 28, 0, 0, this.seq++));
    this.rows.push({ ...r, tenantId, proposedByName: null, createdAt: now, updatedAt: now, confirmedAt: r.status === 'confirmed' ? now : null, revision: 1 });
  }
  locks: string[] = [];
  async lockScope(tenantId: string, scope: MemoryScope, scopeId: string) {
    this.locks.push(`${tenantId}:${scope}:${scopeId}`);
  }
  async updateContent(tenantId: string, id: string, content: string, expected: { status: string; revision: number }) {
    const r = await this.get(tenantId, id);
    if (r === undefined || r.status !== expected.status || r.revision !== expected.revision) return false;
    Object.assign(r, { content, revision: r.revision + 1 });
    return true;
  }
  async confirm(tenantId: string, id: string, by: string, revision: number) {
    const r = await this.get(tenantId, id);
    if (r?.status !== 'candidate' || r.revision !== revision) return false;
    Object.assign(r, { status: 'confirmed', confirmedBy: by, confirmedAt: new Date() });
    return true;
  }
  async remove(tenantId: string, id: string) {
    const n = this.rows.length;
    this.rows = this.rows.filter((r) => !(r.tenantId === tenantId && r.id === id));
    return this.rows.length < n;
  }
  async summary(tenantId: string) {
    const mine = this.rows.filter((r) => r.tenantId === tenantId);
    const spaces = new Map<string, number>();
    for (const r of mine) if (r.scope === 'space' && r.status === 'candidate') spaces.set(r.spaceId!, (spaces.get(r.spaceId!) ?? 0) + 1);
    const members = new Map<string, number>();
    for (const r of mine) if (r.scope === 'member') members.set(r.ownerMemberId!, (members.get(r.ownerMemberId!) ?? 0) + 1);
    return {
      tenantCandidates: mine.filter((r) => r.scope === 'tenant' && r.status === 'candidate').length,
      spaceCandidates: [...spaces].map(([spaceId, count]) => ({ spaceId, count })),
      members: [...members].map(([memberId, count]) => ({ memberId, count })),
    };
  }
}

const reader = (items: string[]) => ({ confirmedContents: async (_t: string, scope: MemoryScope) => (scope === 'space' ? items : []) });
const hmac: TenantHmac = { hmac: async (_t, data) => ({ mac: createHmac('sha256', 'synthetic-test-key').update(data).digest(), kekVersion: 3 }) };

function setup(options: { audit?: (e: AuditEvent) => void; hmac?: TenantHmac } = {}) {
  const store = new FakeStore();
  const audits: AuditEvent[] = [];
  let n = 0;
  const svc = new MemoryService({
    store,
    audit: { record: (e) => (options.audit ?? ((x) => void audits.push(x)))(e) },
    hmac: options.hmac ?? hmac,
    spaceInTenant: async (tenantId, spaceId) => tenantId === T && (spaceId === S || spaceId === S2),
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  });
  return { store, audits, svc };
}

describe('REQ-MEM-001 记忆条目：范围与角色', () => {
  it('REQ-MEM-001 管理者直接添加即确认；成员提出候选；审计只记 HMAC 不记内容', async () => {
    const { svc, audits } = setup();
    const t = await svc.create(admin, { scope: 'tenant', content: '  回复使用简体中文，  药品写通用名（合成）  ' });
    expect(t).toMatchObject({ scope: 'tenant', spaceId: null, status: 'confirmed', source: 'manual', content: '回复使用简体中文， 药品写通用名（合成）', confirmedBy: ADMIN, mine: true, canEdit: true, canConfirm: false });
    const s = await svc.create(owner, { scope: 'space', spaceId: S, content: '病程记录按 SOAP 格式（合成）' });
    expect(s).toMatchObject({ status: 'confirmed', source: 'manual' });
    const c = await svc.create(doctor, { scope: 'space', spaceId: S, content: '本科室随访电话统一称"随访专线"（合成）' });
    expect(c).toMatchObject({ status: 'candidate', source: 'suggested', confirmedBy: null, canConfirm: false, canEdit: true });
    const tc = await svc.create(doctor, { scope: 'tenant', content: '院内简称"总院"指本院区（合成）' });
    expect(tc.status).toBe('candidate');
    expect(audits.map((a) => a.type)).toEqual(['memory.created', 'memory.created', 'memory.created', 'memory.created']);
    expect(audits[2]).toMatchObject({ actor: DOC, target: `memory:${c.id}`, after: { scope: 'space', spaceId: S, status: 'candidate', source: 'suggested', kekVersion: 3 } });
    expect(JSON.stringify(audits)).not.toContain('随访专线');
    expect((audits[2]!.after as { hmacSha256: string }).hmacSha256).toBe(createHmac('sha256', 'synthetic-test-key').update('本科室随访电话统一称"随访专线"（合成）').digest('base64'));
  });

  it('REQ-MEM-001 可见性：管理者看全部；其他成员只看已确认与自己的候选；非空间成员 403；他租户空间 404', async () => {
    const { svc } = setup();
    await svc.create(owner, { scope: 'space', spaceId: S, content: '已确认条目（合成）' });
    const c = await svc.create(doctor, { scope: 'space', spaceId: S, content: '医生的候选（合成）' });
    expect((await svc.list(owner, 'space', S)).map((i) => i.content)).toEqual(['已确认条目（合成）', '医生的候选（合成）']);
    expect((await svc.list(admin, 'space', S)).length).toBe(2);
    expect((await svc.list(doctor, 'space', S)).length).toBe(2);
    expect((await svc.list(nurse, 'space', S)).map((i) => i.content)).toEqual(['已确认条目（合成）']);
    await expect(svc.list(outsider, 'space', S)).rejects.toMatchObject({ status: 403 });
    await expect(svc.create(outsider, { scope: 'space', spaceId: S, content: '越权（合成）' })).rejects.toMatchObject({ status: 403 });
    await expect(svc.list(admin, 'space', '99999999-9999-4999-8999-999999999999')).rejects.toMatchObject({ status: 404 });
    await expect(svc.list({ ...admin, tenantId: T2 }, 'space', S)).rejects.toMatchObject({ status: 404 });
    await expect(svc.create(admin, { scope: 'space', content: '缺空间' })).rejects.toMatchObject({ status: 400 });
    // Another member's candidate is "not found" to a nurse (no edit, no delete, no confirm).
    await expect(svc.update(nurse, c.id, '改写（合成）', 1)).rejects.toMatchObject({ status: 404 });
    await expect(svc.remove(nurse, c.id)).rejects.toMatchObject({ status: 404 });
    // Another tenant never sees the row.
    await expect(svc.confirm({ ...owner, tenantId: T2 }, c.id, 1)).rejects.toMatchObject({ status: 404 });
  });

  it('REQ-MEM-003 成员范围只属于本人：管理员看不到内容，只有计数', async () => {
    const { svc } = setup();
    const mine = await svc.create(doctor, { scope: 'member', content: '我习惯先看检验再看影像（合成）' });
    expect(mine).toMatchObject({ scope: 'member', status: 'confirmed', source: 'manual' });
    expect(await svc.list(admin, 'member', null)).toEqual([]);
    await expect(svc.update(admin, mine.id, 'x', 1)).rejects.toMatchObject({ status: 404 });
    await expect(svc.remove(admin, mine.id)).rejects.toMatchObject({ status: 404 });
    expect((await svc.list(doctor, 'member', S)).map((i) => i.id)).toEqual([mine.id]);
    expect(await svc.summary(admin)).toEqual({ tenantCandidates: 0, spaceCandidates: [], members: [{ memberId: DOC, count: 1 }] });
  });
});

describe('REQ-MEM-002 候选确认', () => {
  it('REQ-MEM-002 空间负责人确认空间候选、租户管理员确认租户候选；普通成员与空间负责人不能确认租户候选', async () => {
    const { svc, audits } = setup();
    const c = await svc.create(doctor, { scope: 'space', spaceId: S, content: '随访专线（合成）' });
    await expect(svc.confirm(nurse, c.id, 1)).rejects.toMatchObject({ status: 404 });
    const asOwner = (await svc.list(owner, 'space', S))[0]!;
    expect(asOwner.canConfirm).toBe(true);
    const done = await svc.confirm(owner, c.id, 1);
    expect(done).toMatchObject({ status: 'confirmed', confirmedBy: OWNER, canConfirm: false });
    await expect(svc.confirm(owner, c.id, 1)).rejects.toMatchObject({ status: 409 });
    const t = await svc.create(doctor, { scope: 'tenant', content: '租户候选（合成）' });
    // An owner manages the space only: the tenant candidate is not theirs to see.
    await expect(svc.confirm(owner, t.id, 1)).rejects.toMatchObject({ status: 404 });
    expect((await svc.confirm(admin, t.id, 1)).status).toBe('confirmed');
    expect(audits.filter((a) => a.type === 'memory.confirmed').map((a) => a.after)).toMatchObject([{ scope: 'space', spaceId: S, proposedBy: DOC }, { scope: 'tenant', proposedBy: DOC }]);
  });

  it('REQ-MEM-002 提出人不能确认自己的候选（即使后来成了负责人）；拒绝即删除', async () => {
    const { svc, store, audits } = setup();
    const c = await svc.create(doctor, { scope: 'space', spaceId: S, content: '医生提出（合成）' });
    const promoted: Principal = { ...doctor, spaceRoles: new Map([[S, ['member', 'space_owner']]]) };
    expect((await svc.list(promoted, 'space', S))[0]!.canConfirm).toBe(false);
    await expect(svc.confirm(promoted, c.id, 1)).rejects.toMatchObject({ status: 403, publicCode: 'self-review' });
    await expect(svc.reject(doctor, c.id)).rejects.toMatchObject({ status: 403 });
    await svc.reject(owner, c.id);
    expect(store.rows).toEqual([]);
    expect(audits.at(-1)).toMatchObject({ type: 'memory.rejected', target: `memory:${c.id}` });
    const confirmed = await svc.create(owner, { scope: 'space', spaceId: S, content: '已确认（合成）' });
    await expect(svc.reject(owner, confirmed.id)).rejects.toMatchObject({ status: 409 });
  });

  it('REQ-MEM-003 提出人可改 / 删自己未确认的候选，确认后只能由管理者改删', async () => {
    const { svc } = setup();
    const c = await svc.create(doctor, { scope: 'space', spaceId: S, content: '初稿（合成）' });
    expect((await svc.update(doctor, c.id, '改稿（合成）', 1)).content).toBe('改稿（合成）');
    await svc.confirm(owner, c.id, 2);
    await expect(svc.update(doctor, c.id, '再改（合成）', 2)).rejects.toMatchObject({ status: 403 });
    await expect(svc.remove(doctor, c.id)).rejects.toMatchObject({ status: 403 });
    expect((await svc.update(owner, c.id, '负责人改（合成）', 2)).content).toBe('负责人改（合成）');
    await svc.remove(owner, c.id);
    expect(await svc.list(owner, 'space', S)).toEqual([]);
  });

  it('NFR-SEC-001 确认的总是确认人看到的文字：之后被提出人改过即 409；提出人的修改不会落到已确认的条目上（安全审查 M2）', async () => {
    const { svc, store } = setup();
    const c = await svc.create(doctor, { scope: 'space', spaceId: S, content: '看到的文字（合成）' });
    const seen = (await svc.list(owner, 'space', S))[0]!;
    expect(seen.revision).toBe(1);
    await svc.update(doctor, c.id, '偷换后的文字（合成）', 1);
    await expect(svc.confirm(owner, c.id, seen.revision)).rejects.toMatchObject({ status: 409 });
    expect(store.rows[0]!.status).toBe('candidate');
    // A proposer's edit racing the confirmation: it was loaded as a candidate, the row is confirmed by then.
    await svc.confirm(owner, c.id, 2);
    // The proposer's request read the row while it was still a candidate (a stale snapshot), then the confirm landed.
    const get = store.get.bind(store);
    store.get = async (t, id) => {
      store.get = get;
      const row = await get(t, id);
      return row === undefined ? undefined : { ...row, status: 'candidate' };
    };
    await expect(svc.update(doctor, c.id, '确认后再改（合成）', 2)).rejects.toMatchObject({ status: 409 });
    expect(store.rows[0]!.content).toBe('偷换后的文字（合成）');
    expect(store.locks.length).toBeGreaterThan(0);
  });

  it('REQ-MEM-002 概况：管理员看租户与全部空间、负责人只看自己的空间、其他人与只有平台角色者 403', async () => {
    const { svc } = setup();
    await svc.create(doctor, { scope: 'space', spaceId: S, content: '候选一（合成）' });
    await svc.create(outsider, { scope: 'space', spaceId: S2, content: '候选二（合成）' });
    await svc.create(doctor, { scope: 'tenant', content: '候选三（合成）' });
    expect(await svc.summary(admin)).toEqual({ tenantCandidates: 1, spaceCandidates: [{ spaceId: S, count: 1 }, { spaceId: S2, count: 1 }], members: [] });
    expect(await svc.summary(owner)).toEqual({ spaceCandidates: [{ spaceId: S, count: 1 }], members: [] });
    await expect(svc.summary(doctor)).rejects.toMatchObject({ status: 403 });
    await expect(svc.summary(platformOnly)).rejects.toMatchObject({ status: 403 });
  });
});

describe('REQ-MEM-001 内容只允许 L1（会进入可能出域的上下文）', () => {
  it('NFR-SEC-001 敏感标识、换行、不可见字符、超长、保留前缀都拒绝，且什么都不写', async () => {
    const { svc, store, audits } = setup();
    for (const content of ['患者身份证 110101199003071234', '回访 138 0013 8000', '病历号: AB12345', '住院号：Z9988776']) {
      await expect(svc.create(admin, { scope: 'tenant', content })).rejects.toMatchObject({ status: 400, publicCode: 'sensitive-content' });
    }
    for (const content of ['第一行\n第二行', '隐藏\u200b文字', '方向\u202e覆盖', 'x'.repeat(501), '   ']) {
      await expect(svc.create(admin, { scope: 'tenant', content })).rejects.toMatchObject({ status: 400, publicCode: 'invalid' });
    }
    const ok = await svc.create(doctor, { scope: 'space', spaceId: S, content: '合成候选' });
    await expect(svc.update(doctor, ok.id, '手机 13800138000', 1)).rejects.toMatchObject({ publicCode: 'sensitive-content' });
    expect(store.rows.map((r) => r.content)).toEqual(['合成候选']);
    expect(audits.length).toBe(1);
  });

  it('NFR-SEC-001 拆成两条的号码合起来也拒绝：写入、确认与渲染都检测整个小节（安全审查 M1）', async () => {
    const { svc, store } = setup();
    await svc.create(owner, { scope: 'space', spaceId: S, content: '随访专线 138 1234' });
    await expect(svc.create(owner, { scope: 'space', spaceId: S, content: '5678 为备用' })).rejects.toMatchObject({ status: 400, publicCode: 'sensitive-content' });
    const c = await svc.create(doctor, { scope: 'space', spaceId: S, content: '5678 为备用' });
    await expect(svc.confirm(owner, c.id, 1)).rejects.toMatchObject({ publicCode: 'sensitive-content' });
    const m = await svc.create(doctor, { scope: 'member', content: '我的分机 138 1234' });
    await expect(svc.create(doctor, { scope: 'member', content: '5678 结尾' })).rejects.toMatchObject({ publicCode: 'sensitive-content' });
    expect(m.status).toBe('confirmed');
    // Render time: split items that bypassed the write path still refuse the session.
    const split = reader(['随访专线 138 1234', '5678 为备用']);
    await expect(new WorkspaceService('/data/ws', new MemoryFs(), new MemoryInstructions(), { memory: split }).prepare(T, S, DOC)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('手机号') });
    expect(store.rows.filter((r) => r.status === 'confirmed').length).toBe(2);
  });

  it('NFR-SEC-001 确认前再次检测：规则收紧后已存的候选不能确认', async () => {
    const { svc, store } = setup();
    const c = await svc.create(doctor, { scope: 'space', spaceId: S, content: '合成候选' });
    store.rows[0]!.content = '病历号 MRN12345';
    await expect(svc.confirm(owner, c.id, 1)).rejects.toMatchObject({ publicCode: 'sensitive-content' });
    expect(store.rows[0]!.status).toBe('candidate');
  });

  it('REQ-MEM-001 每个范围已确认条目有上限（409 memory-full）', async () => {
    const { svc } = setup();
    for (let i = 0; i < MAX_CONFIRMED_PER_SCOPE; i++) await svc.create(owner, { scope: 'space', spaceId: S, content: `约定 ${i}（合成）` });
    await expect(svc.create(owner, { scope: 'space', spaceId: S, content: '多一条（合成）' })).rejects.toMatchObject({ status: 409, publicCode: 'memory-full' });
    const c = await svc.create(doctor, { scope: 'space', spaceId: S, content: '候选仍可提出（合成）' });
    await expect(svc.confirm(owner, c.id, 1)).rejects.toMatchObject({ publicCode: 'memory-full' });
  });
});

describe('REQ-MEM-001 审计失败即拒绝', () => {
  it('NFR-SEC-001 审计写入失败：503 audit-unavailable，条目不变', async () => {
    let fail = false;
    const { svc, store } = setup({ audit: () => { if (fail) throw new Error('audit down'); } });
    const c = await svc.create(doctor, { scope: 'space', spaceId: S, content: '合成候选' });
    fail = true;
    await expect(svc.create(admin, { scope: 'tenant', content: '合成' })).rejects.toMatchObject({ status: 503, publicCode: 'audit-unavailable' });
    await expect(svc.confirm(owner, c.id, 1)).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    await expect(svc.reject(owner, c.id)).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    await expect(svc.remove(doctor, c.id)).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(store.rows.map((r) => [r.content, r.status])).toEqual([['合成候选', 'candidate']]);
  });

  it('NFR-SEC-001 HMAC 不可用：503 crypto-unavailable，什么都不写', async () => {
    const { svc, store, audits } = setup({ hmac: { hmac: async () => { throw new Error('transit down'); } } });
    await expect(svc.create(admin, { scope: 'tenant', content: '合成' })).rejects.toMatchObject({ status: 503, publicCode: 'crypto-unavailable' });
    expect(store.rows).toEqual([]);
    expect(audits).toEqual([]);
  });
});

describe('REQ-MEM-001 已确认记忆渲染进 AGENTS.md', () => {
  it('REQ-MEM-001 各范围的偏好文本后追加"## 记忆"小节；候选不渲染；删除后新会话不再出现', async () => {
    const { svc, store } = setup();
    const instructions = new MemoryInstructions();
    await instructions.put(T, 'space', S, '输出使用 SOAP 格式（合成）');
    const fs = new MemoryFs();
    const ws = new WorkspaceService('/data/ws', fs, instructions, { memory: store });
    await svc.create(admin, { scope: 'tenant', content: '回复使用简体中文（合成）' });
    const s = await svc.create(owner, { scope: 'space', spaceId: S, content: '本科室随访电话统一称"随访专线"（合成）' });
    await svc.create(doctor, { scope: 'space', spaceId: S, content: '未确认的候选（合成）' });
    await svc.create(doctor, { scope: 'member', content: '回答尽量简短（合成）' });
    const cwd = await ws.prepare(T, S, DOC);
    expect(fs.files.get(`/data/ws/${T}/AGENTS.md`)).toBe('## 记忆\n\n- 回复使用简体中文（合成）\n');
    expect(fs.files.get(`/data/ws/${T}/${S}/AGENTS.md`)).toBe('输出使用 SOAP 格式（合成）\n\n## 记忆\n\n- 本科室随访电话统一称"随访专线"（合成）\n');
    expect(fs.files.get(`${cwd}/AGENTS.md`)).toBe('## 记忆\n\n- 回答尽量简短（合成）\n');
    // Another member's personal memory never reaches this member's chain.
    await ws.prepare(T, S, NURSE);
    expect(fs.files.get(`/data/ws/${T}/${S}/${NURSE}/AGENTS.md`)).toBeUndefined();
    await svc.remove(owner, s.id);
    await ws.prepare(T, S, DOC);
    expect(fs.files.get(`/data/ws/${T}/${S}/AGENTS.md`)).toBe('输出使用 SOAP 格式（合成）');
  });

  it('REQ-MEM-001 没有记忆时 AGENTS.md 与原来完全相同；preset 会话的复述也带记忆', async () => {
    const { svc, store } = setup();
    const instructions = new MemoryInstructions();
    await instructions.put(T, 'tenant', T, '术语以院内术语表为准');
    const fs = new MemoryFs();
    const ws = new WorkspaceService('/data/ws', fs, instructions, { memory: store });
    await ws.prepare(T, S, DOC);
    expect(fs.files.get(`/data/ws/${T}/AGENTS.md`)).toBe('术语以院内术语表为准');
    await svc.create(owner, { scope: 'space', spaceId: S, content: '随访专线（合成）' });
    const { workingDirectory } = await ws.preparePresetSession(T, S, DOC, { title: '随访助手', label: '随访', instructions: '协助随访（合成）' }, 65536);
    expect(fs.files.get(`${workingDirectory}/AGENTS.md`)).toContain('- 随访专线（合成）');
  });

  it('NFR-SEC-001 渲染时再次检测：命中规则、不合格内容或读取失败都拒绝新建会话', async () => {
    const instructions = new MemoryInstructions();
    const fs = new MemoryFs();
    await expect(new WorkspaceService('/data/ws', fs, instructions, { memory: reader(['随访电话 13800138000']) }).prepare(T, S, DOC)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('空间的记忆疑似包含敏感信息（手机号）') });
    await expect(new WorkspaceService('/data/ws', fs, instructions, { memory: reader(['两行\n内容']) }).prepare(T, S, DOC)).rejects.toMatchObject({ status: 400 });
    await expect(new WorkspaceService('/data/ws', fs, instructions, { memory: reader(Array.from({ length: MAX_CONFIRMED_PER_SCOPE + 1 }, (_, i) => `条目${i}`)) }).prepare(T, S, DOC)).rejects.toMatchObject({ status: 400 });
    const broken = { confirmedContents: async () => { throw new Error('db down'); } };
    await expect(new WorkspaceService('/data/ws', fs, instructions, { memory: broken }).prepare(T, S, DOC)).rejects.toMatchObject({ status: 503, publicCode: 'memory-unavailable' });
    expect(fs.files.size).toBe(0);
  });

  it('renderMemorySection 逐条一行', () => {
    expect(renderMemorySection([])).toBe('');
    expect(renderMemorySection(['甲', '乙'])).toBe('## 记忆\n\n- 甲\n- 乙\n');
  });
});
