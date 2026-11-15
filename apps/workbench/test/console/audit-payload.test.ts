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
