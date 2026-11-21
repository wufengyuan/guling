// Spec 038 design 8 (ADR-0043): the data plane's kernel listener serves space instances only, its kernel-np listener
// trial instances only; a mismatch is "身份校验失败", alerted and audited as tool.identity-mismatch { kind: 'listener' }.
import { testSuite } from '@guling/crypto';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CredentialService, ToolBusService, type AuditEvent, type ToolContext, type ToolDescriptor, type ToolWriteStore } from '@guling/core';
import { MemoryCredentialStore } from '../../../packages/core/test/fakes.ts';
import { listenerContexts, type ListenerClass } from '../src/listener-class.ts';
import { CREDENTIAL_HEADER, listenMcp, type Listening } from '../src/mcp.ts';

const T = '11111111-1111-4111-8111-111111111111';
const MEMBER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SPACE = '33333333-3333-4333-8333-333333333333';
const SPACE_SESSION = '44444444-4444-4444-8444-444444444444';
const TRIAL_SESSION = '55555555-5555-4555-8555-555555555555';
const SPACE_INSTANCE = 'g11111111-space001-abcdef';
const TRIAL_INSTANCE = 'g11111111-trial001-abcdef';
const TOOLS: ToolDescriptor[] = [{ name: 'synth_lab_results', connector: 'synth', tool: 'lab_results', title: '检验结果', kind: 'read', level: 'L2' }];
const noWrites: ToolWriteStore = { insert: async () => undefined, get: async () => undefined, transition: async () => false };
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const audits: AuditEvent[] = [];
const logs: Record<string, unknown>[] = [];
const connectorCalls: string[] = [];
const contexts = new Map<string, ToolContext>();
const listeners: Listening[] = [];
const urls = {} as Record<ListenerClass, string>;
const creds = {} as Record<'space' | 'trial' | 'unknown', string>;

const log = (e: Record<string, unknown>) => void logs.push(e);
const ctx = (sessionId: string, instanceId: string) => ({ tenantId: T, memberId: MEMBER, spaceId: SPACE, sessionId, instanceId, parentSessionId: null });

function busFor(listener: ListenerClass, credentials: CredentialService) {
  const audit = { record: (e: AuditEvent) => void audits.push(e) };
  return new ToolBusService({
    contexts: listenerContexts({ lookup: async (hash) => contexts.get(hash) }, listener, audit, log),
    credentials,
    tenancy: {} as never,
    sessions: { get: () => Promise.reject(new Error('unused')) },
    configs: { read: () => Promise.reject(new Error('unused')) },
    catalog: { list: () => TOOLS, get: (n) => TOOLS.find((t) => t.name === n) },
    connectors: { call: async (_c, tool) => (connectorCalls.push(tool), { structured: { value: 1 }, text: '' }) },
    approvals: { ask: async () => undefined, requestWrite: async () => undefined, withdraw: async () => undefined },
    events: { emit: async () => undefined },
    writes: noWrites,
    audit,
    log,
  });
}

beforeAll(async () => {
  const credentials = new CredentialService(new MemoryCredentialStore(), testSuite());
  const base = { purpose: 'clinical' as const, spaceRoles: ['developer', 'doctor'], config: { toolAllowlist: { doctor: ['synth_lab_results'] }, defaultScope: 'own' }, regularMember: true };
  creds.space = await credentials.issue(ctx(SPACE_SESSION, SPACE_INSTANCE));
  creds.trial = await credentials.issue(ctx(TRIAL_SESSION, TRIAL_INSTANCE));
  creds.unknown = await credentials.issue(ctx(SPACE_SESSION, SPACE_INSTANCE));
  contexts.set(sha(creds.space), { ...base, ctx: ctx(SPACE_SESSION, SPACE_INSTANCE), presetKind: null, presetTools: null, instanceTrial: false });
  contexts.set(sha(creds.trial), { ...base, ctx: ctx(TRIAL_SESSION, TRIAL_INSTANCE), presetKind: 'draft', presetTools: ['synth_lab_results'], instanceTrial: true, presetAuthor: true });
  contexts.set(sha(creds.unknown), { ...base, ctx: ctx(SPACE_SESSION, SPACE_INSTANCE), presetKind: null, presetTools: null });
  for (const listener of ['production', 'nonprod'] as const) {
    const l = await listenMcp(busFor(listener, credentials), 0, '127.0.0.1');
    listeners.push(l);
    urls[listener] = l.url;
  }
});
afterAll(async () => {
  for (const l of listeners) await l.close();
});

const rpc = async (listener: ListenerClass, instance: string, credential: string, method: 'tools/list' | 'tools/call') => {
  const res = await fetch(`${urls[listener]}/i/${instance}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [CREDENTIAL_HEADER]: credential },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(method === 'tools/call' ? { params: { name: 'synth_lab_results', arguments: {} } } : {}) }),
  });
  return ((await res.json()) as { result: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean } }).result;
};

describe('NFR-SEC-001 监听类别（规格 038 设计第 8 节）', () => {
  it('NFR-SEC-001 监听类别与实例类别不一致即拒绝', async () => {
    // Matching class: listed and called.
    expect((await rpc('production', SPACE_INSTANCE, creds.space, 'tools/list')).tools!.map((t) => t.name)).toEqual(['synth_lab_results']);
    expect((await rpc('production', SPACE_INSTANCE, creds.space, 'tools/call')).isError).toBeFalsy();
    expect((await rpc('nonprod', TRIAL_INSTANCE, creds.trial, 'tools/call')).isError).toBeFalsy();
    expect(connectorCalls).toHaveLength(2);
    expect(audits.filter((a) => a.type === 'tool.identity-mismatch')).toEqual([]);
    // Mismatch either way, or an instance whose class is unknown: 身份校验失败, nothing listed, no connector call.
    for (const [listener, instance, credential, instanceClass] of [
      ['nonprod', SPACE_INSTANCE, creds.space, 'production'],
      ['production', TRIAL_INSTANCE, creds.trial, 'nonprod'],
      ['production', SPACE_INSTANCE, creds.unknown, 'unknown'],
    ] as const) {
      const before = audits.length;
      const call = await rpc(listener, instance, credential, 'tools/call');
      expect(call).toMatchObject({ isError: true, content: [{ text: '身份校验失败' }] });
      expect((await rpc(listener, instance, credential, 'tools/list')).tools).toEqual([]);
      const mismatch = audits.slice(before).filter((a) => a.type === 'tool.identity-mismatch');
      expect(mismatch.length).toBeGreaterThanOrEqual(1);
      expect(mismatch[0]).toMatchObject({ tenantId: T, actor: MEMBER, after: { kind: 'listener', listener, instanceClass } });
    }
    expect(connectorCalls).toHaveLength(2);
    expect(logs.filter((e) => e.event === 'tool.identity-mismatch' && e.kind === 'listener').every((e) => e.level === 'alert')).toBe(true);
    expect(JSON.stringify([logs, audits])).not.toContain('gls_');
  });
});
