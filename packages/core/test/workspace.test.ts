import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { InstructionService, WorkspaceService, can, cryptoUnavailable, sensitiveFindings, type AuditEvent, type Principal, type TenantHmac } from '../src/index.ts';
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

  it('a Transit failure is 503 crypto-unavailable; content and audit unchanged', async () => {
    const store = new MemoryInstructions();
    const audits: AuditEvent[] = [];
    const svc = new InstructionService(store, { audit: { record: (e) => void audits.push(e) }, hmac: { hmac: async () => Promise.reject(cryptoUnavailable()) } });
    await expect(svc.put(admin, 'tenant', T, '新的约定')).rejects.toMatchObject({ status: 503, publicCode: 'crypto-unavailable' });
    expect(await store.get(T, 'tenant', T)).toBeUndefined();
    expect(audits).toEqual([]);
  });
});
