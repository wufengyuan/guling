// Spec 021 AC11 / AC12 (NFR-SEC-002): the gateway's credential classification under the sm suite — glm4_ verified with
// the SM2 key set, glm3_ only while the database says so (legacy_ok) and the instance row is ed25519, a prefix that does
// not match the instance row's algorithm is malformed, glm4_ without SM2 keys (intl) is malformed.
import { describe, expect, it } from 'vitest';
import { ModelGatewayService, compileFormats } from '@guling/core';
import { mintModelTokenV4, Sm2PrivateKey } from '@guling/crypto';
import { mintTestToken, testTokenKey } from './token.ts';
import { testSupervisor } from './supervisor-fixture.ts';

const T = '11111111-1111-4111-8111-111111111111';
const ID = 'g11111111-abcdef01-a1b2c3';
const ED = testTokenKey();
const SM = Sm2PrivateKey.generate();
const sm2Keys = (v: number) => (v === 1 ? SM.publicKey : undefined);

function gateway(row: { modelKeyAlg: 'ed25519' | 'sm2' | null; legacyOk: boolean }, sm = true) {
  const logs: Record<string, unknown>[] = [];
  const svc = new ModelGatewayService({
    tokenKeys: ED.keyFor,
    ...(sm ? { sm2TokenKeys: sm2Keys } : {}),
    instances: { lookup: async (id) => (id === ID ? { tenantId: T, egressAllowed: false, ...row } : undefined) },
    routes: { get: async () => undefined, list: async () => [] },
    usage: { add: async () => undefined },
    audit: { record: () => undefined },
    formats: compileFormats([]),
    backends: new Map([['sim', { egress: false }]]),
    defaultLocal: { backend: 'sim', model: 'sim-orchestrator' },
    supervisor: testSupervisor(),
    log: (e) => void logs.push(e),
  });
  return { svc, logs };
}
const glm4 = async () => (await mintModelTokenV4(async (id, m) => ({ version: 1, signature: SM.sign(id, m) }), sm2Keys, ID, ['m1'])).token;
const outcome = async (svc: ModelGatewayService, token: string) =>
  svc.authorize(`Bearer ${token}`).then(
    () => 'ok',
    (e: { status?: number; reason?: string }) => `${e.status}:${e.reason ?? ''}`,
  );

describe('NFR-SEC-002 glm3_ 过渡与实例行算法', () => {
  it('glm4_ with an sm2 instance row is accepted; with an ed25519 row it is malformed (no reason)', async () => {
    expect(await outcome(gateway({ modelKeyAlg: 'sm2', legacyOk: false }).svc, await glm4())).toBe('ok');
    expect(await outcome(gateway({ modelKeyAlg: 'ed25519', legacyOk: true }).svc, await glm4())).toBe('401:');
    expect(await outcome(gateway({ modelKeyAlg: null, legacyOk: true }).svc, await glm4())).toBe('401:');
  });

  it('glm3_ inside the window (legacy_ok, ed25519 row) is accepted; outside it is legacy-token; with an sm2 row malformed', async () => {
    const v3 = mintTestToken(ED, ID, ['m1']);
    expect(await outcome(gateway({ modelKeyAlg: 'ed25519', legacyOk: true }).svc, v3)).toBe('ok');
    expect(await outcome(gateway({ modelKeyAlg: 'ed25519', legacyOk: false }).svc, v3)).toBe('401:legacy-token');
    expect(await outcome(gateway({ modelKeyAlg: 'sm2', legacyOk: false }).svc, v3)).toBe('401:');
  });

  it('intl (no SM2 key set): glm4_ is malformed; glm_ is legacy-token; a tampered glm4_ is refused', async () => {
    expect(await outcome(gateway({ modelKeyAlg: 'sm2', legacyOk: true }, false).svc, await glm4())).toBe('401:');
    expect(await outcome(gateway({ modelKeyAlg: 'ed25519', legacyOk: true }).svc, 'glm_abc.def')).toBe('401:legacy-token');
    const t = await glm4();
    // Flip one signature character well inside the last segment (never a no-op: the replacement always differs, and
    // it is not the final character, whose low bits may be padding).
    const at = t.length - 10;
    const tampered = `${t.slice(0, at)}${t[at] === 'A' ? 'B' : 'A'}${t.slice(at + 1)}`;
    expect(tampered).not.toBe(t);
    expect(await outcome(gateway({ modelKeyAlg: 'sm2', legacyOk: false }).svc, tampered)).toBe('401:');
  });
});
