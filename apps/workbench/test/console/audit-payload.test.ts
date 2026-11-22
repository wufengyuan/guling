// Spec 020 AC13: the console audit page shows instruction changes as "content changed (bytes)" for both payload forms.
import { describe, expect, it } from 'vitest';
import { payloadText } from '../../src/console/AuditPage.tsx';

describe('REQ-OPS-004 指令审计显示', () => {
  it('shows only the size for the old sha256 and the new hmacSha256 payloads', () => {
    expect(payloadText('instructions.updated', JSON.stringify({ after: { bytes: 12, sha256: 'ab'.repeat(32) }, before: null }))).toBe('内容已变更（12 字节）');
    expect(payloadText('instructions.updated', JSON.stringify({ after: { bytes: 7, hmacSha256: 'c2ludGhldGlj', kekVersion: 1 }, before: null }))).toBe('内容已变更（7 字节）');
    expect(payloadText('member.created', '{"after":{"login":"doc"}}')).toBe('{"after":{"login":"doc"}}');
  });
});

describe('REQ-AUD-001 审计页显示执行者事件与 l3 / l3Args', () => {
  it('REQ-AUD-001 审计页显示执行者事件与 l3 / l3Args', () => {
    const x = '00000000-0000-4000-8000-0000000000e1';
    const p = '55555555-5555-4555-8555-555555555555';
    expect(payloadText('executor.ended', JSON.stringify({ after: { executorId: x, parentSessionId: p, status: 'completed', reason: 'sealed' } }))).toBe('执行者 00000000 · 父会话 55555555 · completed · sealed');
    expect(payloadText('tool.called', JSON.stringify({ after: { tool: 'synth_patient_search', decision: 'allow', executorId: x, parentSessionId: p, l3: true, l3Args: true } }))).toBe('synth_patient_search：allow · 执行者 00000000 · 父会话 55555555 · 交出 L3 · 参数含 L3');
    expect(payloadText('tool.called', '{"after":{"tool":"x"}}')).toBe('{"after":{"tool":"x"}}');
  });
});
