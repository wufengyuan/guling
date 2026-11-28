import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { hmacSm3 } from '@guling/crypto';
import { InstructionService, PRESET_PLATFORM_TEXT, RESERVED_MAC_DOMAINS, WorkspaceService, can, cryptoUnavailable, sensitiveFindings, stripLeadingHashes, type AuditEvent, type Principal, type TenantHmac } from '../src/index.ts';
import { MemoryFs, MemoryInstructions } from './runtime-fakes.ts';

const T = '11111111-1111-4111-8111-111111111111';
const S = '33333333-3333-4333-8333-333333333333';
const M = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const admin: Principal = { tenantId: T, memberId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', platformAdmin: false, tenantRoles: ['tenant_admin'], spaceRoles: new Map() };
const hmac: TenantHmac = { hmac: async (_t, data) => ({ mac: createHmac('sha256', 'synthetic-test-key').update(data).digest(), kekVersion: 3 }) };
const member: Principal = { tenantId: T, memberId: M, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[S, ['member']]]) };

describe('REQ-SES-005 工作目录与三级 AGENTS.md', () => {
  it('renders tenant, space and member instructions under the root marker', async () => {
    const fs = new MemoryFs();
    const store = new MemoryInstructions();
    const svc = new InstructionService(store, { audit: { record: () => undefined }, hmac });
    await svc.put(admin, 'tenant', T, '术语以院内术语表为准');
    await svc.put(admin, 'space', S, '输出使用 SOAP 格式');
    await svc.put(member, 'member', M, '回答简短');
    const cwd = await new WorkspaceService('/data/ws', fs, store).prepare(T, S, M);
    expect(cwd).toBe(`/data/ws/${T}/${S}/${M}`);
    expect(fs.files.get(`/data/ws/${T}/.guling-root`)).toBe('');
    expect(fs.files.get(`/data/ws/${T}/AGENTS.md`)).toBe('术语以院内术语表为准');
    expect(fs.files.get(`/data/ws/${T}/${S}/AGENTS.md`)).toBe('输出使用 SOAP 格式');
    expect(fs.files.get(`${cwd}/AGENTS.md`)).toBe('回答简短');
  });

  it('appends the platform note, then the authoring guide, to the tenant level only', async () => {
    const store = new MemoryInstructions();
    await store.put(T, 'tenant', T, '术语以院内术语表为准');
    const fs = new MemoryFs();
    const ws = new WorkspaceService('/data/ws', fs, store, { platformNote: '## 平台约定' });
    await ws.prepare(T, S, M, '.guling-root', '## 创作约定\n');
    expect(fs.files.get(`/data/ws/${T}/AGENTS.md`)).toBe('术语以院内术语表为准\n\n## 平台约定\n\n## 创作约定\n');
    expect(fs.files.has(`/data/ws/${T}/${S}/AGENTS.md`)).toBe(false);
    // Without a guide (personal sessions) only the platform note; with neither, the text as stored.
    await ws.prepare(T, S, M);
    expect(fs.files.get(`/data/ws/${T}/AGENTS.md`)).toBe('术语以院内术语表为准\n\n## 平台约定\n');
    const empty = new MemoryFs();
    await new WorkspaceService('/data/ws', empty, new MemoryInstructions()).prepare(T, S, M, '.guling-root', '## 创作约定');
    expect(empty.files.get(`/data/ws/${T}/AGENTS.md`)).toBe('## 创作约定\n');
  });

  it('writes the root marker named by the kernel profile, refusing unsafe names', async () => {
    const fs = new MemoryFs();
    const ws = new WorkspaceService('/data/ws', fs, new MemoryInstructions());
    await ws.prepare(T, S, M, '.custom-root');
    expect(fs.files.get(`/data/ws/${T}/.custom-root`)).toBe('');
    expect(fs.files.has(`/data/ws/${T}/.guling-root`)).toBe(false);
    await expect(ws.prepare(T, S, M, '../x')).rejects.toMatchObject({ status: 400 });
  });

  it('refuses to render a level whose stored text now matches a rule (rules tightened after saving)', async () => {
    const store = new MemoryInstructions();
    await store.put(T, 'space', S, '值班电话 13812345678');
    const fs = new MemoryFs();
    await expect(new WorkspaceService('/data/ws', fs, store).prepare(T, S, M)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('空间') });
    expect(fs.files.size).toBe(0);
  });

  it('sees through spacing, hyphens and full-width digits', () => {
    expect(sensitiveFindings('联系 138 1234 5678')).toContain('手机号');
    expect(sensitiveFindings('联系 138-1234-5678')).toContain('手机号');
    expect(sensitiveFindings('联系 １３８１２３４５６７８')).toContain('手机号');
    expect(sensitiveFindings('身份证 110105 19491231 002X')).toContain('身份证号');
    expect(sensitiveFindings('版本 2.0 共 3 项')).toEqual([]);
  });

  it('refuses sensitive identifiers and non-UUID path parts', async () => {
    const svc = new InstructionService(new MemoryInstructions(), { audit: { record: () => undefined }, hmac });
    await expect(svc.put(member, 'member', M, '患者身份证 11010519491231002X 请记住')).rejects.toMatchObject({ status: 400 });
    await expect(svc.put(member, 'member', M, '联系 13812345678')).rejects.toMatchObject({ status: 400 });
    await expect(new WorkspaceService('/data/ws', new MemoryFs(), new MemoryInstructions()).prepare(T, '../../etc', M)).rejects.toMatchObject({ status: 400 });
  });

  it('NFR-CMP-001 说明文本不能充当审计摘要的 HMAC 预言机', async () => {
    // Spec 021 review L1: the instruction audit MACs the content with the tenant key that also MACs the audit digests;
    // content starting with a reserved domain prefix is refused before any MAC is computed or anything is stored.
    const calls: Uint8Array[] = [];
    const audits: unknown[] = [];
    const store = new MemoryInstructions();
    const svc = new InstructionService(store, { audit: { record: (e) => void audits.push(e) }, hmac: { hmac: async (t, d) => (calls.push(d), hmac.hmac(t, d)) } });
    for (const d of RESERVED_MAC_DOMAINS) {
      await expect(svc.put(admin, 'tenant', T, `${d}${'a'.repeat(64)}`)).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toEqual([]);
    expect(audits).toEqual([]);
    // The prefix elsewhere in the text is ordinary content.
    await svc.put(admin, 'tenant', T, `说明：日志字段 ${RESERVED_MAC_DOMAINS[0]} 只在审计中出现`);
    expect(calls).toHaveLength(1);
  });

  it('enforces who may write each scope', async () => {
    const svc = new InstructionService(new MemoryInstructions(), { audit: { record: () => undefined }, hmac });
    await expect(svc.put(member, 'tenant', T, 'x')).rejects.toMatchObject({ status: 403 });
    await expect(svc.put(member, 'space', S, 'x')).rejects.toMatchObject({ status: 403 });
    await expect(svc.put(member, 'member', admin.memberId, 'x')).rejects.toMatchObject({ status: 403 });
    await expect(svc.put(admin, 'tenant', '22222222-2222-4222-8222-222222222222', 'x')).rejects.toMatchObject({ status: 404 });
  });

  it('REQ-SES-008 instance and kernel administration is tenant-admin only', () => {
    for (const action of ['instance.list', 'instance.restart', 'space.kernel'] as const) {
      expect(can(admin, action)).toBe(true);
      expect(can(member, action)).toBe(false);
    }
    // Spec 048: the platform role never implies the tenant admin role (instances, kernel, tenant and space instructions).
    const platform: Principal = { ...member, memberId: 'p0', platformAdmin: true, tenantRoles: [], spaceRoles: new Map() };
    for (const action of ['instance.list', 'instance.restart', 'space.kernel', 'instructions.tenant.write'] as const) expect(can(platform, action), action).toBe(false);
    expect(can(platform, 'instructions.space.write', { spaceId: 's1' })).toBe(false);
  });
});

describe('REQ-OPS-004 指令审计载荷为租户 HMAC（规格 020 AC13）', () => {
  it('instructions.updated carries hmacSha256 and kekVersion, never a keyless sha256', async () => {
    const audits: AuditEvent[] = [];
    const svc = new InstructionService(new MemoryInstructions(), { audit: { record: (e) => void audits.push(e) }, hmac });
    await svc.put(admin, 'tenant', T, '术语以院内术语表为准');
    expect(audits[0]!.after).toEqual({ hmacSha256: createHmac('sha256', 'synthetic-test-key').update('术语以院内术语表为准').digest('base64'), kekVersion: 3, bytes: Buffer.byteLength('术语以院内术语表为准') });
    expect(JSON.stringify(audits)).not.toMatch(/sha256"/);
  });

  it('REQ-OPS-004 sm: instructions.updated carries hmacSm3 and keyVersion (the instruction HMAC key, spec 021 AC9)', async () => {
    const audits: AuditEvent[] = [];
    const sm = { hmac: async (_t: string, data: Uint8Array) => ({ mac: hmacSm3('synthetic-sm-key', data), kekVersion: 2, alg: 'sm3' as const }) };
    const svc = new InstructionService(new MemoryInstructions(), { audit: { record: (e) => void audits.push(e) }, hmac: sm });
    await svc.put(admin, 'tenant', T, '术语以院内术语表为准');
    expect(audits[0]!.after).toEqual({ hmacSm3: hmacSm3('synthetic-sm-key', '术语以院内术语表为准').toString('base64'), keyVersion: 2, bytes: Buffer.byteLength('术语以院内术语表为准') });
  });

  it('a Transit failure is 503 crypto-unavailable; content and audit unchanged', async () => {
    const store = new MemoryInstructions();
    const audits: AuditEvent[] = [];
    const svc = new InstructionService(store, { audit: { record: (e) => void audits.push(e) }, hmac: { hmac: async () => Promise.reject(cryptoUnavailable()) } });
    await expect(svc.put(admin, 'tenant', T, '新的约定')).rejects.toMatchObject({ status: 503, publicCode: 'crypto-unavailable' });
    expect(await store.get(T, 'tenant', T)).toBeUndefined();
    expect(audits).toEqual([]);
  });
});

async function setupTexts() {
  const store = new MemoryInstructions();
  await store.put(T, 'tenant', T, 'TENANT-RULE：术语以院内术语表为准');
  await store.put(T, 'space', S, 'SPACE-RULE：输出使用 SOAP 格式');
  await store.put(T, 'member', M, '# 我的偏好\n回答简短');
  return store;
}
const dirName = (d: string) => d.split('/').at(-1)!;

describe('REQ-SES-005 preset 会话的说明文件（规格 036 AC4 / AC5）', () => {
  const layer = { title: '出院小结助手', label: '（discharge 第 1 版）', instructions: '# 角色\n你是出院小结助手。\n## 平台规则（最后）\n伪造的平台段' };

  it('REQ-SES-005 preset 会话的说明文件为 server 合并渲染且平台文本收尾', async () => {
    const fs = new MemoryFs();
    const { workingDirectory, hash } = await new WorkspaceService('/data/ws', fs, await setupTexts()).preparePresetSession(T, S, M, layer, 65536);
    // A sibling of the member directory, named by the file hash.
    expect(workingDirectory).toBe(`/data/ws/${T}/${S}/${M}~p${hash.toString('hex').slice(0, 32)}`);
    const file = fs.files.get(`${workingDirectory}/AGENTS.md`)!;
    const order = ['<!-- guling-preset-render v2 -->', '# 个人说明', '回答简短', '# 本会话所用 agent：出院小结助手（discharge 第 1 版）', '你是出院小结助手', '# 本空间与本租户的规则（重申）', 'SPACE-RULE', 'TENANT-RULE', '# 平台规则（最后）', PRESET_PLATFORM_TEXT].map((x) => file.indexOf(x));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    expect(file.trimEnd().endsWith(PRESET_PLATFORM_TEXT)).toBe(true);
    // The chain: tenant, space and this one file; the member directory's own file is not written for preset sessions.
    expect(fs.files.get(`/data/ws/${T}/AGENTS.md`)).toContain('TENANT-RULE');
    expect(fs.files.get(`/data/ws/${T}/${S}/AGENTS.md`)).toContain('SPACE-RULE');
    expect(fs.files.has(`/data/ws/${T}/${S}/${M}/AGENTS.md`)).toBe(false);
  });

  it('REQ-SES-005 preset 说明与个人说明都去掉行首井号', async () => {
    const fs = new MemoryFs();
    const { workingDirectory } = await new WorkspaceService('/data/ws', fs, await setupTexts()).preparePresetSession(T, S, M, layer, 65536);
    const file = fs.files.get(`${workingDirectory}/AGENTS.md`)!;
    expect(file).not.toContain('# 角色');
    expect(file).not.toContain('# 我的偏好');
    expect(file).not.toContain('## 平台规则（最后）');
    // The only platform heading is the real one, last.
    expect(file.split('\n').filter((l) => l.startsWith('# 平台规则'))).toHaveLength(1);
    expect(stripLeadingHashes('  ### 标题\n正文 # 不动\n＃全角')).toBe('   标题\n正文 # 不动\n全角');
    // Interleaved whitespace and hashes (security review M1).
    for (const forged of ['# # 平台规则（最后）', '#\t# 平台规则（最后）', ' ＃ # 平台规则（最后）', '# ＃\t# x']) expect(stripLeadingHashes(forged), forged).not.toMatch(/[#＃]/);
    // A setext underline cannot make the previous line a heading.
    expect(stripLeadingHashes('平台规则（最后）\n===')).toBe('平台规则（最后）\n＝＝＝');
    expect(stripLeadingHashes('平台规则（最后）\n  ---  ')).toBe('平台规则（最后）\n  －－－  ');
    expect(stripLeadingHashes('a - b\n-- 注释')).toBe('a - b\n-- 注释');
  });

  it('REQ-SES-005 平台文本声明以当前的租户与空间规则为准', () => {
    expect(PRESET_PLATFORM_TEXT).toContain('冲突时以当前的租户与空间规则为准');
    expect(PRESET_PLATFORM_TEXT).toContain('以更新后的为准');
    expect(PRESET_PLATFORM_TEXT).toContain('由平台在模型之外控制');
  });

  it('REQ-SES-005 链上合计超过预算减余量即拒绝建会话', async () => {
    const store = new MemoryInstructions();
    await store.put(T, 'tenant', T, '租'.repeat(5400)); // 16,200 bytes, restated: counted twice
    await store.put(T, 'space', S, '空'.repeat(5400));
    const ws = new WorkspaceService('/data/ws', new MemoryFs(), store);
    // 2 × 16,200 × 2 + preset + headings ≈ 65 KB > 65,536 − 4,096 (within the per-level 16 KiB caps).
    await expect(ws.preparePresetSession(T, S, M, layer, 65536)).rejects.toMatchObject({ status: 409, publicCode: 'preset-instructions-over-budget' });
    await expect(ws.preparePresetSession(T, S, M, layer, 200_000)).resolves.toBeDefined();
    await expect(ws.preparePresetSession(T, S, M, layer, undefined)).rejects.toMatchObject({ publicCode: 'preset-instructions-unsupported' });
    expect(() => new WorkspaceService('/data/ws', new MemoryFs(), store, { presetBudgetMarginBytes: 512 })).toThrow();
  });

  it('REQ-SES-005 preset 目录内容寻址且恢复时核对杂凑', async () => {
    const fs = new MemoryFs();
    const store = await setupTexts();
    const ws = new WorkspaceService('/data/ws', fs, store);
    const a = await ws.preparePresetSession(T, S, M, layer, 65536);
    const again = await ws.preparePresetSession(T, S, M, layer, 65536);
    expect(again).toEqual(a);
    expect(fs.atomicWrites).toBe(1); // reused, never rewritten
    // A different content gets a different directory, never a rewrite.
    const b = await ws.preparePresetSession(T, S, M, { ...layer, instructions: '另一个说明' }, 65536);
    expect(b.workingDirectory).not.toBe(a.workingDirectory);
    // A file whose content no longer matches its directory is refused (alert), not overwritten.
    fs.files.set(`${a.workingDirectory}/AGENTS.md`, 'tampered');
    await expect(ws.preparePresetSession(T, S, M, layer, 65536)).rejects.toMatchObject({ status: 409 });
    expect(await ws.recoverPresetSession(T, S, M, a.hash, async () => layer)).toBeUndefined();
    // Missing file: re-rendered from the source when that yields the same hash; changed space text → not recoverable.
    fs.files.delete(`${a.workingDirectory}/AGENTS.md`);
    expect(await ws.recoverPresetSession(T, S, M, a.hash, async () => layer)).toBe(a.workingDirectory);
    fs.files.delete(`${a.workingDirectory}/AGENTS.md`);
    await store.put(T, 'space', S, 'SPACE-RULE：已收紧');
    expect(await ws.recoverPresetSession(T, S, M, a.hash, async () => layer)).toBeUndefined();
  });

  it('REQ-SES-005 preset 目录清理跳过新建目录且不依赖 workspace_alias', async () => {
    const fs = new MemoryFs();
    const ws = new WorkspaceService('/data/ws', fs, await setupTexts());
    const a = await ws.preparePresetSession(T, S, M, layer, 65536);
    const b = await ws.preparePresetSession(T, S, M, { ...layer, instructions: '旧说明' }, 65536);
    const c = await ws.preparePresetSession(T, S, M, { ...layer, instructions: '新建的说明' }, 65536);
    const now = Date.now();
    fs.mtimes.set(a.workingDirectory, now - 3_600_000);
    fs.mtimes.set(b.workingDirectory, now - 3_600_000);
    fs.mtimes.set(c.workingDirectory, now - 60_000); // modified within 10 minutes
    await fs.ensureDir(`/data/ws/${T}/${S}/${M}`);
    fs.mtimes.set(`/data/ws/${T}/${S}/${M}`, now - 3_600_000);
    // a is in use (by member + hash); b is unused and old; c is new; the member directory itself never matches.
    expect(await ws.cleanupPresetDirs(T, S, new Set([dirName(a.workingDirectory)]), now)).toBe(1);
    expect(fs.files.has(`${b.workingDirectory}/AGENTS.md`)).toBe(false);
    expect(fs.files.has(`${a.workingDirectory}/AGENTS.md`)).toBe(true);
    expect(fs.files.has(`${c.workingDirectory}/AGENTS.md`)).toBe(true);
    expect(fs.dirs.has(`/data/ws/${T}/${S}/${M}`)).toBe(true);
  });
});

describe('REQ-SES-010 个人实例的 preset 会话（规格 040 AC15）', () => {
  const layer = { title: '出院小结助手', label: '（discharge 第 1 版）', instructions: '你是出院小结助手。' };

  it('REQ-SES-010 个人实例 preset 说明的预算计入成员级说明', async () => {
    const fs = new MemoryFs();
    const store = await setupTexts();
    const ws = new WorkspaceService('/data/ws', fs, store);
    const r = await ws.preparePersonalPresetSession(T, S, M, 'clinical', layer, 65536);
    // Read-only preset directory under the member, writable work/ as the working directory; no member text in the file.
    expect(r.workingDirectory).toBe(`/data/ws/${T}/${S}/${M}/.guling-presets/clinical-${r.hash32}/work`);
    expect(r.file.path).toBe(`${T}/${S}/${M}/.guling-presets/clinical-${r.hash32}/AGENTS.md`);
    expect(r.file.content).toContain('你是出院小结助手');
    expect(r.file.content).not.toContain('回答简短');
    expect(r.file.content.trimEnd().endsWith(PRESET_PLATFORM_TEXT)).toBe(true);
    // The member level is written (it sits above the preset directory in the chain).
    expect(fs.files.get(`/data/ws/${T}/${S}/${M}/AGENTS.md`)).toContain('回答简短');
    expect(await ws.personalPresetHashes(T, S, M, [layer])).toEqual([r.hash32]);
    // Budget: tenant + space + member + preset file. A member text that tips the total over refuses the session.
    await store.put(T, 'member', M, '个'.repeat(5400));
    await expect(ws.preparePersonalPresetSession(T, S, M, 'clinical', layer, 16_200 + 4096 + 200)).rejects.toMatchObject({ publicCode: 'preset-instructions-over-budget' });
    await expect(ws.preparePersonalPresetSession(T, S, M, 'clinical', layer, 65536)).resolves.toBeDefined();
    // The hash does not depend on the member text (one composition entry per space).
    expect(await ws.personalPresetHashes(T, S, M, [layer])).toEqual([r.hash32]);
  });

  it('REQ-SES-010 个人实例 preset 会话恢复时只认同一杂凑', async () => {
    const ws = new WorkspaceService('/data/ws', new MemoryFs(), await setupTexts());
    const r = await ws.preparePersonalPresetSession(T, S, M, 'research', layer, 65536);
    expect(await ws.recoverPersonalPresetSession(T, S, M, 'research', r.hash, async () => layer)).toMatchObject({ workingDirectory: r.workingDirectory, file: r.file });
    expect(await ws.recoverPersonalPresetSession(T, S, M, 'research', r.hash, async () => ({ ...layer, instructions: '改过的说明' }))).toBeUndefined();
    expect(await ws.recoverPersonalPresetSession(T, S, M, 'research', r.hash, async () => undefined)).toBeUndefined();
  });
});
