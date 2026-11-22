// Spec 022 AC15: the bench host registration SQL — only bench- hosts, validated inputs, the ops function only.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { benchHostPinSql } from '../src/bench-egress.ts';

const pem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
const T = '11111111-1111-4111-8111-111111111111';

describe('REQ-EGR-003 基准宿主登记（规格 022 AC15）', () => {
  it('REQ-EGR-003 只经 ops_bench_host_pin 写固定行', () => {
    expect(benchHostPinSql('bench-egress', T, pem, 'benchkey01')).toMatch(/^select ops_bench_host_pin\('bench-egress', '11111111-1111-4111-8111-111111111111'::uuid, '-----BEGIN PUBLIC KEY-----/);
    expect(() => benchHostPinSql('runtime-dsh-p1', T, pem, 'benchkey01')).toThrow();
    expect(() => benchHostPinSql("bench-x'; drop table x; --", T, pem, 'benchkey01')).toThrow();
    expect(() => benchHostPinSql('bench-egress', 'not-a-uuid', pem, 'benchkey01')).toThrow();
    expect(() => benchHostPinSql('bench-egress', T, "x'", 'benchkey01')).toThrow();
  });
});
