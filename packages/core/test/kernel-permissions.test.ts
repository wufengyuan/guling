// Spec 040 AC10 (core): automatic rules through the adapter's permissionTools, card text cleaning and truncation marks,
// and the blocking wait with decision / timeout / abort racing on conditional updates.
import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { KernelPermissionRequest } from '@guling/kernel-port';
import { AUDIT_NAME_MAC_DOMAIN, AUDIT_PATH_MAC_DOMAIN, KERNEL_INPUT_MAC_DOMAIN, KernelPermissionService, permissionRule, resolveWorkspacePath, summarize, TRUNCATED, type ApprovalRecord, type ApprovalStore } from '../src/index.ts';

const tools = { pluginManager: ['plugin_manager'] };
/** A synthetic tenant HMAC (spec 021 T024): HMAC-SHA256 under a per-tenant test key. */
const fakeHmac = { hmac: async (tenantId: string, data: Uint8Array) => ({ mac: createHmac('sha256', `test-key:${tenantId}`).update(data).digest(), kekVersion: 1 }) };
const req = (o: Partial<KernelPermissionRequest> = {}): KernelPermissionRequest => ({ sessionId: 'k1', toolCallId: 'call_1', toolName: 'bash', title: 'bash', input: { command: 'touch /x' }, inputSha256: 'a'.repeat(64), reportedBy: 'instance', ...o });

describe('REQ-APR-005 内核权限请求（core，规格 040 AC10）', () => {
  it('REQ-APR-005 plugin_manager 与无法解析的请求被自动拒绝', () => {
    expect(permissionRule('personal', req(), tools)).toEqual({ decision: 'ask' });
    expect(permissionRule('personal', req({ toolName: 'plugin_manager' }), tools)).toEqual({ decision: 'reject', rule: 'plugin-manager' });
    expect(permissionRule('space', req(), tools)).toEqual({ decision: 'reject', rule: 'not-personal' });
    expect(permissionRule('trial', req(), tools)).toEqual({ decision: 'reject', rule: 'not-personal' });
    for (const bad of [req({ toolName: '' }), req({ input: 'string' }), req({ input: null }), req({ input: [1, 2] })]) expect(permissionRule('personal', bad, tools)).toMatchObject({ decision: 'reject', rule: 'unparseable' });
  });

  it('REQ-APR-005 创作实例：只读的 plugin_manager 列表（本实例 profile 的加载状态）自动允许；个人实例仍拒绝', () => {
    const authoringTools = { pluginManager: ['plugin_manager'], parseInstallTarget: (i: unknown) => ((i as { action?: string }).action === 'list_plugins' ? { kind: 'read-only' as const } : { kind: 'other' as const, reason: 'not-local-dir' as const }) };
    const list = req({ toolName: 'plugin_manager', input: { action: 'list_plugins' } });
    expect(permissionRule('authoring', list, authoringTools, { workspaceRoot: '/ws' })).toEqual({ decision: 'allow', rule: 'plugin-manager-list' });
    expect(permissionRule('personal', list, authoringTools)).toEqual({ decision: 'reject', rule: 'plugin-manager' });
    expect(permissionRule('authoring', req({ toolName: 'plugin_manager', input: { action: 'set_plugin' } }), authoringTools, { workspaceRoot: '/ws' })).toEqual({ decision: 'reject', rule: 'plugin-manager-not-local-dir' });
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
    const svc = new KernelPermissionService({ hmac: fakeHmac, store, audit: { record: (e) => void audits.push(`${e.type}:${String((e.after as { result?: string })?.result ?? '')}`) }, appendEvent: async (_t, _s, type) => void events.push(type), timeoutSeconds: 60 });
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
    const svc = new KernelPermissionService({ hmac: fakeHmac, store, audit: { record: (e) => { if (e.type === 'kernel.permission-requested' && failRequested) throw new Error('audit down'); if (e.type === 'kernel.permission-decided' && !failRequested) throw new Error('audit down'); } }, appendEvent: async () => undefined, timeoutSeconds: 60 });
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
    const svc = new KernelPermissionService({ hmac: fakeHmac, store, audit: { record: (e) => void audits.push({ type: e.type, by: (e.after as { by?: unknown }).by }) }, appendEvent: async (_t, _s, type) => void events.push(type), timeoutSeconds: 60, overdueSource: { overdue: async () => overdue.splice(0) } });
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

describe('规格 043 AC6 创作实例中的 plugin_manager（core）', () => {
  const root = '/data/ws/t/s/m/authoring';
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  const parse = (input: unknown) => {
    const o = input as { action?: string; target?: string };
    if (o?.action !== 'install_bundle' || typeof o.target !== 'string') return { kind: 'other' as const, reason: 'not-local-dir' as const };
    if (o.target.startsWith('/')) return { kind: 'local-dir' as const, path: o.target, base: '/' as const };
    if (o.target.startsWith('./')) return { kind: 'local-dir' as const, path: o.target, base: 'process-cwd' as const };
    return { kind: 'other' as const, reason: 'not-local-dir' as const };
  };
  const atools = { pluginManager: ['plugin_manager'], parseInstallTarget: parse };
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  const install = (target: string) => req({ toolName: 'plugin_manager', input: { action: 'install_bundle', target } });

  it('REQ-PLG-005 创作实例中 plugin_manager 安装工作区目录变为试用卡片且对 DSH 答拒绝', () => {
    expect(permissionRule('authoring', install(`${root}/plugins/echo`), atools, { workspaceRoot: root })).toEqual({ decision: 'reject', rule: 'plugin-manager-trial', trialPath: 'plugins/echo' });
    expect(permissionRule('authoring', install(`${root}/plugins/echo/`), atools, { workspaceRoot: root })).toMatchObject({ trialPath: 'plugins/echo' });
    // other tools behave as in a personal instance
    expect(permissionRule('authoring', req(), atools, { workspaceRoot: root })).toEqual({ decision: 'ask' });
  });

  it('REQ-PLG-005 plugin_manager 的 npm、Git、tarball 与工作区外路径一律拒绝并以中性原因审计', () => {
    expect(permissionRule('authoring', install('@guling-e2e/x@1.0.0'), atools, { workspaceRoot: root })).toEqual({ decision: 'reject', rule: 'plugin-manager-not-local-dir' });
    expect(permissionRule('authoring', install('git+https://example.invalid/x.git'), atools, { workspaceRoot: root })).toEqual({ decision: 'reject', rule: 'plugin-manager-not-local-dir' });
    expect(permissionRule('authoring', install('/etc/passwd'), atools, { workspaceRoot: root })).toEqual({ decision: 'reject', rule: 'plugin-manager-outside-workspace' });
    expect(permissionRule('authoring', install('/data/ws/t/s/m/authoring-other/x'), atools, { workspaceRoot: root })).toEqual({ decision: 'reject', rule: 'plugin-manager-outside-workspace' });
    expect(permissionRule('authoring', install('./echo'), atools, { workspaceRoot: root })).toEqual({ decision: 'reject', rule: 'plugin-manager-outside-workspace' });
    expect(permissionRule('authoring', install(`${root}/a/../../b`), atools, { workspaceRoot: root })).toEqual({ decision: 'reject', rule: 'plugin-manager-path-invalid' });
    expect(permissionRule('authoring', req({ toolName: 'plugin_manager', input: { action: 'list_plugins' } }), atools, { workspaceRoot: root })).toEqual({ decision: 'reject', rule: 'plugin-manager-not-local-dir' });
    // without a parser (kernel version without the capability) or a workspace root: refused
    expect(permissionRule('authoring', install(`${root}/x`), { pluginManager: ['plugin_manager'] }, { workspaceRoot: root })).toEqual({ decision: 'reject', rule: 'plugin-manager-unparseable' });
    expect(permissionRule('authoring', install(`${root}/x`), atools)).toEqual({ decision: 'reject', rule: 'plugin-manager-outside-workspace' });
    // the rule name never carries the input
    for (const t of ['/etc/13800138000', '13800138000']) expect(JSON.stringify(permissionRule('authoring', install(t), atools, { workspaceRoot: root }))).not.toContain('13800138000');
  });

  it('REQ-APR-005 创作实例的只读列表请求：自动允许并审计；审计失败即拒绝', async () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping
    const lparse = (i: unknown) => ((i as { action?: string }).action === 'list_plugins' ? { kind: 'read-only' as const } : parse(i));
    const ltools = { pluginManager: ['plugin_manager'], parseInstallTarget: lparse };
    const list = req({ toolName: 'plugin_manager', input: { action: 'list_plugins' } });
    const audits: string[] = [];
    let down = false;
    const svc = new KernelPermissionService({ hmac: fakeHmac, store: {} as ApprovalStore, audit: { record: (e) => { if (down) throw new Error('audit down'); audits.push(`${e.type}:${String((e.after as { by?: string; result?: string }).result)}:${String((e.after as { by?: string }).by)}`); } }, appendEvent: async () => undefined, timeoutSeconds: 60 });
    const t = { tenantId: 't', sessionId: 's', spaceId: 'sp', memberId: 'm', instanceClass: 'authoring' as const, workspaceRoot: root };
    expect(await svc.handle(t, list, ltools, new AbortController().signal)).toBe('allow-once');
    expect(audits).toEqual(['kernel.permission-decided:allow-once:rule:plugin-manager-list']);
    down = true;
    expect(await svc.handle(t, list, ltools, new AbortController().signal)).toBe('reject');
    expect(await svc.handle({ ...t, instanceClass: 'personal' as const }, list, ltools, new AbortController().signal)).toBe('reject');
  });

  it('REQ-APR-005 个人实例中 plugin_manager 仍一律拒绝', () => {
    expect(permissionRule('personal', install(`${root}/plugins/echo`), atools, { workspaceRoot: root })).toEqual({ decision: 'reject', rule: 'plugin-manager' });
  });

  it('REQ-PLG-005 路径中的双向控制与零宽字符被拒（resolveWorkspacePath 的全部拒绝格）', () => {
    const bad = [`${root}/a‮b`, `${root}/a​b`, `${root}/a⁦b`, `${root}/a﻿b`, `${root}/a\u0000b`, `${root}/a\u0085b`, `${root}/a\u0007b`, `${root}//a`, `${root}/./a`, `${root}/${'x'.repeat(256)}`, `${root}/${Array.from({ length: 33 }, () => 'd').join('/')}`, root, 'relative/x'];
    for (const p of bad) expect(resolveWorkspacePath('/', p, root), JSON.stringify(p).slice(0, 40)).toEqual({ ok: false, reason: 'path-invalid' });
    expect(resolveWorkspacePath('/', `${root}x/a`, root)).toEqual({ ok: false, reason: 'outside-workspace' });
    expect(resolveWorkspacePath('process-cwd', './a', root)).toEqual({ ok: false, reason: 'outside-workspace' });
    expect(resolveWorkspacePath('workspace', 'plugins/echo', root)).toEqual({ ok: true, path: 'plugins/echo' });
    for (const p of ['../x', 'a/../b', '/abs', '', 'a‮', `${'é'.repeat(128)}/x`]) expect(resolveWorkspacePath('workspace', p, root).ok, p).toBe(false);
    expect(resolveWorkspacePath('workspace', `${Array.from({ length: 32 }, () => 'd').join('/')}`, root).ok).toBe(true);
  });

  it('REQ-PLG-005 试用请求：对内核答拒绝、会话事件带冻结路径，只能由本会话在有效期内以同一路径使用一次；审计失败不出卡片', async () => {
    const events: { type: string; payload: Record<string, unknown> }[] = [];
    const audits: string[] = [];
    let auditDown = false;
    let now = Date.parse('2026-11-19T00:00:00Z');
    const svc = new KernelPermissionService({ hmac: fakeHmac, store: {} as ApprovalStore, audit: { record: (e) => { if (auditDown) throw new Error('audit down'); audits.push(`${e.type}:${String((e.after as { by?: string }).by ?? '')}`); } }, clock: { now: () => new Date(now) }, appendEvent: async (_t, _s, type, payload) => void events.push({ type, payload }), timeoutSeconds: 60, sensitive: (x) => x.includes('13800138000') });
    const t = { tenantId: 't', sessionId: 's', spaceId: 'sp', memberId: 'm', instanceClass: 'authoring' as const, workspaceRoot: root };
    expect(await svc.handle(t, install(`${root}/plugins/echo`), atools, new AbortController().signal)).toBe('reject');
    const card = events.find((e) => e.type === 'authoring.trial-requested')!;
    expect(card.payload).toMatchObject({ path: 'plugins/echo', reportedBy: 'instance' });
    expect(audits).toEqual(['kernel.permission-decided:rule:plugin-manager-trial', 'authoring.trial-requested:']);
    const id = card.payload.requestId as string;
    expect(svc.consumeTrialRequest('t', 'other-session', id, 'plugins/echo')).toBe(false);
    expect(svc.consumeTrialRequest('t', 's', id, 'plugins/other')).toBe(false);
    now += 11 * 60_000;
    expect(svc.consumeTrialRequest('t', 's', id, 'plugins/echo')).toBe(false);
    now -= 11 * 60_000;
    // a fresh one: usable once
    await svc.handle(t, install(`${root}/plugins/echo`), atools, new AbortController().signal);
    const id2 = events.filter((e) => e.type === 'authoring.trial-requested').at(-1)!.payload.requestId as string;
    expect(svc.consumeTrialRequest('t', 's', id2, 'plugins/echo')).toBe(true);
    expect(svc.consumeTrialRequest('t', 's', id2, 'plugins/echo')).toBe(false);
    // audit down: no card
    auditDown = true;
    const before = events.filter((e) => e.type === 'authoring.trial-requested').length;
    expect(await svc.handle(t, install(`${root}/plugins/echo`), atools, new AbortController().signal)).toBe('reject');
    expect(events.filter((e) => e.type === 'authoring.trial-requested')).toHaveLength(before);
    // the path is audited only as a hash
    expect(JSON.stringify(audits)).not.toContain('plugins/echo');
    // security review L5: an instance-reported path with a sensitive hit is stored as a placeholder
    auditDown = false;
    await svc.handle(t, install(`${root}/plugins/p-13800138000`), atools, new AbortController().signal);
    const hit = events.filter((e) => e.type === 'authoring.trial-requested').at(-1)!;
    expect(hit.payload.path).toBe('<redacted-path>');
    expect(JSON.stringify(events)).not.toContain('13800138000');
  });
});

describe('规格 021 T024 不带密钥的摘要改为租户 HMAC（协调者决定 1、4）', () => {
  const root = '/data/ws/t/s/m/authoring';
  const RAW = 'b'.repeat(64);
  // eslint-disable-next-line unicorn/consistent-function-scoping -- local to this block
  const parse = (input: unknown) => {
    const o = input as { action?: string; target?: string };
    return typeof o?.target === 'string' && o.target.startsWith('/') ? { kind: 'local-dir' as const, path: o.target, base: '/' as const } : { kind: 'other' as const, reason: 'not-local-dir' as const };
  };
  const atools = { pluginManager: ['plugin_manager'], parseInstallTarget: parse };
  const rows: ApprovalRecord[] = [];
  const store: ApprovalStore = {
    insert: async (a) => {
      const r: ApprovalRecord = { ...a, status: 'pending', answer: null, decidedBy: null, createdAt: new Date(), decidedAt: null };
      rows.push(r);
      return r;
    },
    get: async (_t, id) => rows.find((r) => r.id === id),
    listByMember: async () => [],
    resolve: async (_t, id, status, by) => {
      const r = rows.find((x) => x.id === id && x.status === 'pending');
      if (r === undefined) return undefined;
      Object.assign(r, { status, decidedBy: by, decidedAt: new Date() });
      return r;
    },
    cancelForSession: async () => [],
  };
  const target = { tenantId: 't', sessionId: 's', spaceId: 'sp', memberId: 'm', instanceClass: 'personal' as const };

  it('NFR-CMP-001 内核参数杂凑在持久化与审计边界改为租户 HMAC', async () => {
    const audits: { type: string; after: Record<string, unknown> }[] = [];
    const svc = new KernelPermissionService({ hmac: fakeHmac, store, audit: { record: (e) => void audits.push({ type: e.type, after: e.after as Record<string, unknown> }) }, appendEvent: async () => undefined, timeoutSeconds: 60 });
    const pending = svc.handle(target, req({ toolCallId: 'call_h1', inputSha256: RAW }), tools, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 10));
    const row = rows.find((r) => r.kernelToolCallId === 'call_h1')!;
    const expected = createHmac('sha256', 'test-key:t').update(`kernel-input:${RAW}`).digest();
    // The column keeps its name and length (32 bytes) but holds the tenant HMAC, never the kernel's SHA-256.
    expect(row.kernelInputSha256).toEqual(expected);
    expect(row.kernelInputSha256!.toString('hex')).not.toBe(RAW);
    await svc.decide(row, 'm', 'allow-once');
    expect(await pending).toBe('allow-once');
    const requested = audits.find((a) => a.type === 'kernel.permission-requested')!.after;
    expect(requested).toMatchObject({ inputMac: expected.toString('hex'), macVersion: 1 });
    expect(requested).not.toHaveProperty('inputSha256');
    expect(audits.find((a) => a.type === 'kernel.permission-decided')!.after).toMatchObject({ inputMac: expected.toString('hex'), result: 'allow-once' });
    expect(JSON.stringify(audits)).not.toContain(RAW);
    // Another tenant: another MAC for the same input (not linkable across tenants).
    expect(createHmac('sha256', 'test-key:u').update(`kernel-input:${RAW}`).digest()).not.toEqual(expected);
  });

  it('NFR-CMP-001 技能名与路径摘要改为租户 HMAC', async () => {
    const audits: { type: string; after: Record<string, unknown> }[] = [];
    const svc = new KernelPermissionService({ hmac: fakeHmac, store, audit: { record: (e) => void audits.push({ type: e.type, after: e.after as Record<string, unknown> }) }, appendEvent: async () => undefined, timeoutSeconds: 60 });
    const t = { ...target, instanceClass: 'authoring' as const, workspaceRoot: root };
    expect(await svc.handle(t, req({ toolName: 'plugin_manager', input: { action: 'install_bundle', target: `${root}/plugins/echo` }, inputSha256: RAW }), atools, new AbortController().signal)).toBe('reject');
    const trial = audits.find((a) => a.type === 'authoring.trial-requested')!.after;
    expect(trial).toMatchObject({ pathMac: createHmac('sha256', 'test-key:t').update('audit-path:plugins/echo').digest('hex'), macVersion: 1 });
    expect(trial).not.toHaveProperty('pathSha256');
    expect(JSON.stringify(audits)).not.toContain(createHash('sha256').update('plugins/echo').digest('hex'));
    // The skill-read audit uses the same mechanism with its own domain (sessions.ts; isolation test workbench-skills).
    expect(AUDIT_NAME_MAC_DOMAIN).toBe('audit-name:');
    expect(KERNEL_INPUT_MAC_DOMAIN).not.toBe(AUDIT_PATH_MAC_DOMAIN);
  });

  it('NFR-CMP-001 HMAC 不可用即拒绝且不回退', async () => {
    const audits: { type: string; after: Record<string, unknown> }[] = [];
    const events: string[] = [];
    const down = { hmac: async () => Promise.reject(new Error('transit unavailable')) };
    const svc = new KernelPermissionService({ hmac: down, store, audit: { record: (e) => void audits.push({ type: e.type, after: e.after as Record<string, unknown> }) }, appendEvent: async (_t, _s, type) => void events.push(type), timeoutSeconds: 60 });
    const before = rows.length;
    // A kernel permission request: rejected at once, no to-do row, no audit, no keyless digest anywhere.
    expect(await svc.handle(target, req({ toolCallId: 'call_down', inputSha256: RAW }), tools, new AbortController().signal)).toBe('reject');
    expect(rows).toHaveLength(before);
    // A trial request: no card, no audit.
    expect(await svc.handle({ ...target, instanceClass: 'authoring', workspaceRoot: root }, req({ toolName: 'plugin_manager', input: { action: 'install_bundle', target: `${root}/plugins/echo` }, inputSha256: RAW }), atools, new AbortController().signal)).toBe('reject');
    expect(events).not.toContain('authoring.trial-requested');
    expect(audits).toEqual([]);
    expect(JSON.stringify(audits)).not.toContain(RAW);
    // A malformed kernel digest is refused the same way (never MACed or stored as-is).
    expect(await new KernelPermissionService({ hmac: fakeHmac, store, audit: { record: () => undefined }, appendEvent: async () => undefined, timeoutSeconds: 60 }).handle(target, req({ toolCallId: 'call_bad', inputSha256: 'xyz' }), tools, new AbortController().signal)).toBe('reject');
    expect(rows.find((r) => r.kernelToolCallId === 'call_bad')).toBeUndefined();
  });
});
