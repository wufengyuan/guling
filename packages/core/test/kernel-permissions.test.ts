// Spec 040 AC10 (core): automatic rules through the adapter's permissionTools, card text cleaning and truncation marks,
// and the blocking wait with decision / timeout / abort racing on conditional updates.
import { describe, expect, it } from 'vitest';
import type { KernelPermissionRequest } from '@guling/kernel-port';
import { KernelPermissionService, permissionRule, summarize, TRUNCATED, type ApprovalRecord, type ApprovalStore } from '../src/index.ts';

const tools = { pluginManager: ['plugin_manager'] };
const req = (o: Partial<KernelPermissionRequest> = {}): KernelPermissionRequest => ({ sessionId: 'k1', toolCallId: 'call_1', toolName: 'bash', title: 'bash', input: { command: 'touch /x' }, inputSha256: 'a'.repeat(64), reportedBy: 'instance', ...o });

describe('REQ-APR-005 内核权限请求（core，规格 040 AC10）', () => {
  it('REQ-APR-005 plugin_manager 与无法解析的请求被自动拒绝', () => {
    expect(permissionRule('personal', req(), tools)).toEqual({ decision: 'ask' });
    expect(permissionRule('personal', req({ toolName: 'plugin_manager' }), tools)).toEqual({ decision: 'reject', rule: 'plugin-manager' });
    expect(permissionRule('space', req(), tools)).toEqual({ decision: 'reject', rule: 'not-personal' });
    expect(permissionRule('trial', req(), tools)).toEqual({ decision: 'reject', rule: 'not-personal' });
    for (const bad of [req({ toolName: '' }), req({ input: 'string' }), req({ input: null }), req({ input: [1, 2] })]) expect(permissionRule('personal', bad, tools)).toMatchObject({ decision: 'reject', rule: 'unparseable' });
  });

  it('REQ-APR-005 卡片去掉双向与零宽字符并标注截断', () => {
    const s = summarize({ command: 'rm‮ -rf​ /\u0007x', note: 'n'.repeat(500) })!;
    expect(s).not.toMatch(/[\u202e\u200b]/);
    expect(s.includes(String.fromCharCode(7))).toBe(false);
    expect(s).toContain('command: rm -rf /x');
    expect(s).toContain(`${'n'.repeat(400)}${TRUNCATED}`);
    const long = summarize(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, 'v'.repeat(300)])))!;
    expect(long.length).toBeLessThanOrEqual(2000 + TRUNCATED.length);
    expect(long.endsWith(TRUNCATED)).toBe(true);
    expect(summarize('x')).toBeUndefined();
  });

  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  function memoryStore(): ApprovalStore & { rows: Map<string, ApprovalRecord> } {
    const rows = new Map<string, ApprovalRecord>();
    return {
      rows,
      insert: async (a) => {
        const r: ApprovalRecord = { ...a, status: 'pending', answer: null, decidedBy: null, createdAt: new Date(), decidedAt: null };
        rows.set(a.id, r);
        return r;
      },
      get: async (_t, id) => rows.get(id),
      listByMember: async () => [],
      resolve: async (_t, id, status, by, answer, beforeDeadline) => {
        const r = rows.get(id);
        if (!r || r.status !== 'pending' || (beforeDeadline && r.expiresAt <= new Date())) return undefined;
        const next = { ...r, status, decidedBy: by, answer, decidedAt: new Date() };
        rows.set(id, next);
        return next;
      },
      cancelForSession: async () => [],
    };
  }
  const target = { tenantId: 't', sessionId: 's', spaceId: 'sp', memberId: 'm', instanceClass: 'personal' as const };

  it('REQ-APR-005 允许、拒绝、超时与中止都只生效一次', async () => {
    const store = memoryStore();
    const events: string[] = [];
    const audits: string[] = [];
    const svc = new KernelPermissionService({ store, audit: { record: (e) => void audits.push(`${e.type}:${String((e.after as { result?: string })?.result ?? '')}`) }, appendEvent: async (_t, _s, type) => void events.push(type), timeoutSeconds: 60 });
    // allow
    const p1 = svc.handle(target, req(), tools, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 10));
    const rec = [...store.rows.values()][0]!;
    expect(rec).toMatchObject({ kind: 'kernel-permission', title: 'bash', kernelToolCallId: 'call_1', options: ['允许一次', '拒绝'] });
    await expect(svc.decide(rec, 'someone-else', 'allow-once')).rejects.toMatchObject({ code: 'not-found' });
    await expect(svc.decide(rec, 'm', 'answer')).rejects.toMatchObject({ code: 'invalid' });
    await svc.decide(rec, 'm', 'allow-once');
    expect(await p1).toBe('allow-once');
    await expect(svc.decide(rec, 'm', 'reject')).rejects.toMatchObject({ code: 'conflict' });
    // abort (session closed / turn cancelled / instance stopped)
    const ac = new AbortController();
    const p2 = svc.handle(target, req({ toolCallId: 'call_2' }), tools, ac.signal);
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    expect(await p2).toBe('reject');
    expect([...store.rows.values()].find((r) => r.kernelToolCallId === 'call_2')!.status).toBe('cancelled');
    // timeout: bounded by the turn deadline
    const p3 = svc.handle({ ...target, turnDeadline: new Date(Date.now() + 50) }, req({ toolCallId: 'call_3' }), tools, new AbortController().signal);
    expect(await p3).toBe('reject');
    expect([...store.rows.values()].find((r) => r.kernelToolCallId === 'call_3')!.status).toBe('expired');
    expect(svc.pendingCount()).toBe(0);
    expect(audits.filter((a) => a.startsWith('kernel.permission-requested'))).toHaveLength(3);
    expect(events.filter((e) => e === 'permission.decided')).toHaveLength(3);
  });

  it('REQ-APR-005 审计写入失败即拒绝', async () => {
    const store = memoryStore();
    let failRequested = true;
    const svc = new KernelPermissionService({ store, audit: { record: (e) => { if (e.type === 'kernel.permission-requested' && failRequested) throw new Error('audit down'); if (e.type === 'kernel.permission-decided' && !failRequested) throw new Error('audit down'); } }, appendEvent: async () => undefined, timeoutSeconds: 60 });
    expect(await svc.handle(target, req(), tools, new AbortController().signal)).toBe('reject');
    failRequested = false;
    const p = svc.handle(target, req({ toolCallId: 'c2' }), tools, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 10));
    const rec = [...store.rows.values()].find((r) => r.kernelToolCallId === 'c2')!;
    await expect(svc.decide(rec, 'm', 'allow-once')).rejects.toMatchObject({ publicCode: 'audit-unavailable' });
    expect(await p).toBe('reject');
  });

  it('REQ-APR-005 清扫使超过期限的待办过期并审计：没有等待者时不发会话事件，有等待者时按拒绝应答', async () => {
    const store = memoryStore();
    const events: string[] = [];
    const audits: { type: string; by: unknown }[] = [];
    const overdue: { tenantId: string; id: string }[] = [];
    const svc = new KernelPermissionService({ store, audit: { record: (e) => void audits.push({ type: e.type, by: (e.after as { by?: unknown }).by }) }, appendEvent: async (_t, _s, type) => void events.push(type), timeoutSeconds: 60, overdueSource: { overdue: async () => overdue.splice(0) } });
    // Orphan: a row with no waiter in this process.
    await store.insert({ id: 'orphan', tenantId: 't', sessionId: 's', spaceId: 'sp', memberId: 'm', kind: 'kernel-permission', title: 'bash', question: 'q', options: ['允许一次', '拒绝'], expiresAt: new Date(Date.now() - 1000) }, 20);
    overdue.push({ tenantId: 't', id: 'orphan' });
    expect(await svc.sweepOverdue()).toBe(1);
    expect(store.rows.get('orphan')?.status).toBe('expired');
    expect(audits).toEqual([{ type: 'kernel.permission-decided', by: 'sweep' }]);
    expect(events).toEqual([]);
    // A live waiter whose timer was lost: the sweep answers it with a rejection.
    const ctl = new AbortController();
    const pending = svc.handle(target, req(), tools, ctl.signal);
    await expect.poll(() => [...store.rows.values()].find((r) => r.id !== 'orphan')).toBeDefined();
    const live = [...store.rows.values()].find((r) => r.id !== 'orphan')!;
    overdue.push({ tenantId: 't', id: live.id });
    await svc.sweepOverdue();
    expect(await pending).toBe('reject');
    expect(store.rows.get(live.id)?.status).toBe('expired');
    expect(svc.pendingCount()).toBe(0);
  });
});
