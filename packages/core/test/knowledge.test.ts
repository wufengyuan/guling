// Spec 056 package B: the knowledge base — paragraph chunks with provenance offsets, L3 and sensitive-content refusal, a
// new version taking the old one out of search, audit failure refusing, and space owners outside their spaces getting
// "not found". In-memory store; synthetic documents only (no real patients, identifiers below are rule probes).
import { describe, expect, it } from 'vitest';
import type { AuditEvent, Principal } from '../src/index.ts';
import { DomainError } from '../src/errors.ts';
import { KnowledgeService, chunkContent, likePattern, scoreChunk, searchTerms } from '../src/knowledge/index.ts';
import { memKnowledgeStore } from './knowledge-fakes.ts';

const T = '11111111-1111-4111-8111-111111111111';
const SPACE = '33333333-3333-4333-8333-333333333333';
const OTHER = '66666666-6666-4666-8666-666666666666';
const ADMIN = '44444444-4444-4444-8444-444444444444';
const OWNER = '55555555-5555-4555-8555-555555555555';

const admin: Principal = { tenantId: T, memberId: ADMIN, platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map(), memberships: new Set() };
const owner: Principal = { tenantId: T, memberId: OWNER, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[SPACE, ['space_owner']], [OTHER, ['doctor']]]), memberships: new Set([SPACE, OTHER]) };
const doctor: Principal = { tenantId: T, memberId: OWNER, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[SPACE, ['doctor']]]), memberships: new Set([SPACE]) };
const platformOnly: Principal = { tenantId: T, memberId: ADMIN, platformAdmin: true, tenantRoles: [], spaceRoles: new Map(), memberships: new Set() };

const GUIDE_V1 = ['# 门诊随访规范（合成）', '', '## 随访频率', '', '高血压患者每月随访一次，记录血压与用药。', '', '糖尿病患者每三个月复查糖化血红蛋白。', '', '## 随访方式', '', '优先电话随访，必要时门诊复诊。'].join('\n');
const GUIDE_V2 = GUIDE_V1.replace('每月随访一次', '每两周随访一次');

function setup(opts: { failAudit?: boolean } = {}) {
  const m = memKnowledgeStore([SPACE, OTHER]);
  const events: AuditEvent[] = [];
  const svc = new KnowledgeService({
    store: m.store,
    audit: {
      record: (e) => {
        if (opts.failAudit) throw new Error('audit down');
        events.push(e);
      },
    },
  });
  return { ...m, events, svc };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof DomainError ? `${e.status} ${e.publicCode}` : String(e);
  }
};

describe('REQ-KB-002 切段与出处（规格 056 包 B）', () => {
  it('REQ-KB-002 按空行切段，偏移指向全文中的片段，Markdown 标题成为出处路径且不单独成段', () => {
    const chunks = chunkContent(GUIDE_V1, 'markdown');
    expect(chunks.map((c) => [c.seq, c.heading])).toEqual([
      [1, '门诊随访规范（合成） › 随访频率'],
      [2, '门诊随访规范（合成） › 随访频率'],
      [3, '门诊随访规范（合成） › 随访方式'],
    ]);
    for (const c of chunks) expect(GUIDE_V1.slice(c.start, c.end)).toBe(c.text);
    expect(chunks[0]!.text).toBe('高血压患者每月随访一次，记录血压与用药。');
  });

  it('REQ-KB-002 标题行与正文同段时正文仍是片段；纯文本不解析标题；超长段落按句切开且偏移连续', () => {
    const md = '## 用药\n  首选长效制剂。\n\n尾段';
    const [a, b] = chunkContent(md, 'markdown');
    expect(a).toMatchObject({ seq: 1, heading: '用药', text: '首选长效制剂。' });
    expect(md.slice(a!.start, a!.end)).toBe(a!.text);
    expect(b).toMatchObject({ seq: 2, heading: '用药', text: '尾段' });
    expect(chunkContent('# 不是标题\n\n正文', 'text').map((c) => c.heading)).toEqual([undefined, undefined]);
    const long = '合成句子内容。'.repeat(400);
    const parts = chunkContent(long, 'text');
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.text.length <= 1200 && long.slice(p.start, p.end) === p.text)).toBe(true);
    expect(parts.map((p) => p.text).join('')).toBe(long);
  });

  it('REQ-KB-003 检索词：空白切分、中文二元切词、去重、小写；ILIKE 通配符按字面匹配；覆盖更多词得分更高', () => {
    expect(searchTerms('高血压 随访 BP')).toEqual(['高血', '血压', '随访', 'bp']);
    expect(searchTerms('糖')).toEqual(['糖']);
    expect(searchTerms('随访，随访！')).toEqual(['随访']);
    expect(likePattern('50%_a\\b')).toBe('%50\\%\\_a\\\\b%');
    expect(scoreChunk('高血压患者随访', ['高血', '随访'])).toBeGreaterThan(scoreChunk('随访随访随访', ['高血', '随访']));
  });
});

describe('REQ-KB-002 / REQ-KB-003 知识库服务（规格 056 包 B）', () => {
  it('REQ-KB-002 管理员入库：返回版本与片段数，审计只记 id、标题杂凑、级别、片段数', async () => {
    const s = setup();
    const d = await s.svc.create(admin, SPACE, { title: '门诊随访规范（合成）', level: 'L1', content: GUIDE_V1 });
    expect(d.document).toMatchObject({ spaceId: SPACE, level: 'L1', currentVersion: 1, chunkCount: 3, status: 'active' });
    expect(d.versions).toMatchObject([{ version: 1, format: 'markdown', current: true }]);
    expect(s.events).toHaveLength(1);
    expect(s.events[0]).toMatchObject({ type: 'kb.document-created', actor: ADMIN, target: d.document.id, after: { spaceId: SPACE, level: 'L1', version: 1, chunks: 3 } });
    expect(JSON.stringify(s.events)).not.toContain('门诊随访规范');
    expect(JSON.stringify(s.events)).not.toContain('高血压');
  });

  it('REQ-KB-002 拒绝 L3 与命中敏感标识规则的内容（含标题），什么都不写入', async () => {
    const s = setup();
    expect(await code(s.svc.create(admin, SPACE, { title: '合成', level: 'L3', content: '正文' }))).toBe('400 level-too-high');
    expect(await code(s.svc.create(admin, SPACE, { title: '合成', level: 'L9', content: '正文' }))).toBe('400 invalid');
    // Rule probes (not real people): an 18-digit ID-number shape, a mobile-number shape, a record-number label.
    expect(await code(s.svc.create(admin, SPACE, { title: '合成', level: 'L1', content: '患者身份证 110101199003071234 随访' }))).toBe('400 sensitive-content');
    expect(await code(s.svc.create(admin, SPACE, { title: '联系 13800138000', level: 'L1', content: '正文' }))).toBe('400 sensitive-content');
    expect(await code(s.svc.create(admin, SPACE, { title: '合成', level: 'L1', content: '\n\n  \n' }))).toBe('400 invalid');
    expect(await code(s.svc.create(admin, SPACE, { title: '合成', level: 'L1', content: 'a\u0000b' }))).toBe('400 kb-not-text');
    expect(await code(s.svc.create(admin, SPACE, { title: '合成', level: 'L1', content: '字'.repeat(400_000) }))).toBe('413 kb-too-large');
    expect(s.docs.size).toBe(0);
    expect(s.events).toEqual([]);
  });

  it('REQ-KB-002 上传新版本后检索只命中新版本，旧版本仍可查看；内容不变的新版本被拒', async () => {
    const s = setup();
    const d = await s.svc.create(admin, SPACE, { title: '门诊随访规范（合成）', level: 'L1', content: GUIDE_V1 });
    const v1 = d.versions[0]!.id;
    const before = await s.svc.search(admin, SPACE, '每月随访');
    expect(before.hits[0]).toMatchObject({ version: 1, seq: 1 });
    expect(before.hits.every((h) => h.version === 1)).toBe(true);
    expect(await code(s.svc.addVersion(owner, d.document.id, { content: GUIDE_V1 }))).toBe('409 kb-unchanged');
    const d2 = await s.svc.addVersion(owner, d.document.id, { content: GUIDE_V2 });
    expect(d2.document.currentVersion).toBe(2);
    expect(d2.versions.map((v) => [v.version, v.current])).toEqual([[2, true], [1, false]]);
    expect((await s.svc.search(admin, SPACE, '每月随访')).hits.filter((h) => h.text.includes('每月'))).toEqual([]);
    const r = await s.svc.search(admin, SPACE, '两周 随访');
    expect(r.hits[0]).toMatchObject({ version: 2, seq: 1, heading: '门诊随访规范（合成） › 随访频率', title: '门诊随访规范（合成）' });
    expect(r.hits.length).toBeLessThanOrEqual(10);
    const old = await s.svc.chunks(admin, v1);
    expect(old.version).toMatchObject({ version: 1, current: false });
    expect(old.chunks[0]!.text).toContain('每月随访一次');
    expect(s.events.map((e) => e.type)).toEqual(['kb.document-created', 'kb.version-added']);
  });

  it('REQ-KB-002 停用的文档退出检索、不能再上传版本；重复停用不再审计', async () => {
    const s = setup();
    const d = await s.svc.create(admin, SPACE, { title: '合成规范', level: 'L0', content: '随访电话统一称随访专线。' });
    await s.svc.retire(owner, d.document.id);
    await s.svc.retire(owner, d.document.id);
    expect((await s.svc.search(admin, SPACE, '随访专线')).hits).toEqual([]);
    expect(await code(s.svc.addVersion(admin, d.document.id, { content: '新内容' }))).toBe('409 kb-retired');
    expect((await s.svc.get(admin, d.document.id)).versions[0]!.current).toBe(false);
    expect(s.events.map((e) => e.type)).toEqual(['kb.document-created', 'kb.document-retired']);
  });

  it('REQ-KB-002 审计写入失败则拒绝该次写操作（503 audit-unavailable）', async () => {
    const s = setup({ failAudit: true });
    expect(await code(s.svc.create(admin, SPACE, { title: '合成', level: 'L1', content: '正文' }))).toBe('503 audit-unavailable');
  });

  it('REQ-TEN-002 空间负责人只管自己负责的空间（越权 404）；普通成员与只有平台角色者 403；管理员对不存在的空间 404', async () => {
    const s = setup();
    const inOther = await s.svc.create(admin, OTHER, { title: '另一空间的合成文档', level: 'L1', content: '正文' });
    expect(await code(s.svc.list(owner, SPACE))).toBe('ok');
    expect(await code(s.svc.list(owner, OTHER))).toBe('404 not-found');
    expect(await code(s.svc.create(owner, OTHER, { title: '合成', level: 'L1', content: '正文' }))).toBe('404 not-found');
    expect(await code(s.svc.get(owner, inOther.document.id))).toBe('404 not-found');
    expect(await code(s.svc.retire(owner, inOther.document.id))).toBe('404 not-found');
    expect(await code(s.svc.chunks(owner, inOther.versions[0]!.id))).toBe('404 not-found');
    expect(await code(s.svc.search(owner, OTHER, '正文'))).toBe('404 not-found');
    expect(await code(s.svc.list(doctor, SPACE))).toBe('403 forbidden');
    expect(await code(s.svc.search(doctor, SPACE, '正文'))).toBe('403 forbidden');
    expect(await code(s.svc.list(platformOnly, SPACE))).toBe('403 forbidden');
    expect(await code(s.svc.list(admin, '77777777-7777-4777-8777-777777777777'))).toBe('404 not-found');
    // A temporary grant never carries space_owner; without regular membership the space is not "owned".
    const granted: Principal = { ...owner, memberships: new Set([OTHER]) };
    expect(await code(s.svc.list(granted, SPACE))).toBe('403 forbidden');
  });
});
