// Spec 057 P0-3 (security review H1): a session opened for an activity summary calls no tool — the tool bus refuses every
// call (audited, the connector or knowledge base never reached) and the kernel permission handler rejects every request
// without asking the secretary; a failed lookup refuses too. Other sessions are unaffected. Synthetic data only.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { testSuite } from '@guling/crypto';
import type { KernelPermissionRequest } from '@guling/kernel-port';
import { CredentialService, KernelPermissionService, SUMMARY_SESSION_TEXT, ToolBusService, type ApprovalStore, type AuditEvent, type Principal, type TenancyService, type ToolDescriptor } from '../src/index.ts';
import { MemoryCredentialStore } from './fakes.ts';

const T = '11111111-1111-4111-8111-111111111111';
const SPACE = '33333333-3333-4333-8333-333333333333';
const MEMBER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUMMARY = '55555555-5555-4555-8555-555555555555';
const NORMAL = '66666666-6666-4666-8666-666666666666';
const INSTANCE = 'g1111-inst-1';
const principal: Principal = { tenantId: T, memberId: MEMBER, platformAdmin: false, tenantRoles: [], spaceRoles: new Map([[SPACE, ['member']]]) };
const KB: ToolDescriptor = { name: 'kb_search', connector: null, tool: 'kb_search', title: '检索本空间知识库', kind: 'read', level: 'L2' };

async function bus(toolFree: (t: string, s: string) => Promise<boolean>) {
  const credentials = new CredentialService(new MemoryCredentialStore(), testSuite());
  const cred = async (sessionId: string) => credentials.issue({ tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId, instanceId: INSTANCE, parentSessionId: null });
  const audits: AuditEvent[] = [];
  const reads: string[] = [];
  const b = new ToolBusService({
    credentials,
    tenancy: { principal: async () => principal, assertCanEnterSpace: async () => undefined } as unknown as TenancyService,
    sessions: { get: async (_t: string, id: string) => ({ id, tenantId: T, status: 'active', purpose: 'clinical' }) as never },
    configs: { read: async () => ({ raw: { toolAllowlist: { member: [] }, defaultScope: 'space' }, revision: 1 }) },
    catalog: { list: () => [KB], get: (n) => (n === KB.name ? KB : undefined) },
    connectors: { call: async () => ({ text: 'unused' }) },
    approvals: { ask: async () => undefined, requestWrite: async () => undefined, withdraw: async () => undefined },
    events: { emit: async () => undefined },
    writes: { insert: async () => undefined, get: async () => undefined, transition: async () => false },
    audit: { record: (e) => void audits.push(e) },
    knowledge: { candidates: async (_t, spaceId) => (reads.push(spaceId), []) },
    toolFreeSession: toolFree,
  });
  return { audits, reads, call: async (sessionId: string) => b.call(INSTANCE, await cred(sessionId), 'kb_search', { query: '随访专线' }) };
}

describe('REQ-TEN-001 活动汇总会话不调用任何工具（规格 057 P0-3）', () => {
  it('REQ-TEN-001 工具总线：汇总会话的调用被拒并审计，不读知识库；其他会话照常', async () => {
    const s = await bus(async (_t, id) => id === SUMMARY);
    const r = await s.call(SUMMARY);
    expect(r).toMatchObject({ isError: true, text: expect.stringContaining(SUMMARY_SESSION_TEXT) });
    expect(s.reads).toEqual([]);
    expect(s.audits.at(-1)).toMatchObject({ type: 'tool.denied', target: SUMMARY, after: { reason: 'summary-session' } });
    expect((await s.call(NORMAL)).isError).toBe(false);
    expect(s.reads).toEqual([SPACE]);
  });

  it('REQ-TEN-001 查询失败也拒绝（失败即拒绝）', async () => {
    const s = await bus(async () => {
      throw new Error('db down');
    });
    expect((await s.call(NORMAL)).isError).toBe(true);
    expect(s.reads).toEqual([]);
  });

  it('REQ-TEN-001 内核权限请求：汇总会话一律拒绝、不生成待办；查询失败也拒绝', async () => {
    const inserted: unknown[] = [];
    const events: string[] = [];
    const store = { insert: async (a: unknown) => (inserted.push(a), a) } as unknown as ApprovalStore;
    const hmac = { hmac: async (tenantId: string, data: Uint8Array) => ({ mac: createHmac('sha256', `k:${tenantId}`).update(data).digest(), kekVersion: 1 }) };
    const req: KernelPermissionRequest = { sessionId: 'k1', toolCallId: 'c1', toolName: 'bash', title: 'bash', input: { command: 'cat /data/x' }, inputSha256: 'a'.repeat(64), reportedBy: 'instance' };
    const target = { tenantId: T, sessionId: SUMMARY, spaceId: SPACE, memberId: MEMBER, instanceClass: 'personal' as const };
    const svc = new KernelPermissionService({ hmac, store, audit: { record: () => undefined }, appendEvent: async (_t, _s, type, payload) => void events.push(`${type}:${String(payload.by)}`), timeoutSeconds: 60, toolFreeSession: async (_t, id) => id === SUMMARY });
    expect(await svc.handle(target, req, { pluginManager: [] }, new AbortController().signal)).toBe('reject');
    expect(inserted).toEqual([]);
    expect(events).toEqual(['permission.decided:rule:activity-summary']);
    const failing = new KernelPermissionService({ hmac, store, audit: { record: () => undefined }, appendEvent: async () => undefined, timeoutSeconds: 60, toolFreeSession: async () => Promise.reject(new Error('db down')) });
    expect(await failing.handle({ ...target, sessionId: NORMAL }, req, { pluginManager: [] }, new AbortController().signal)).toBe('reject');
    expect(inserted).toEqual([]);
  });
});
