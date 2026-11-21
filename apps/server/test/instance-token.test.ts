// Spec 019 AC6 (NFR-SEC-003): the server mints glm3_ credentials through Transit, checks them with the published key,
// records the key version, and refuses to start the instance when signing fails or does not verify.
import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { INTL, SM, Sm2PrivateKey, verifyModelTokenV3, verifyModelTokenV4 } from '@guling/crypto';
import { KernelProfile } from '@guling/kernel-port';
import { instanceModelSecrets } from '../src/composition.ts';

const k1 = generateKeyPairSync('ed25519');
const k2 = generateKeyPairSync('ed25519');
const keys = new Map([
  [1, k1.publicKey],
  [2, k2.publicKey],
]);
const profile = KernelProfile.parse({ modelGateway: { baseUrl: 'http://gw/v1', apiKeyEnv: 'GULING_MODEL_KEY', models: [{ id: 'guling-default', contextWindow: 131072 }], defaultModel: 'guling-default' } });
const T = '11111111-1111-4111-8111-111111111111';
const ID = 'g11111111-abcdef01-a1b2c3';

describe('NFR-SEC-003 实例模型凭据经 Transit 签发（规格 019 AC6）', () => {
  it('writes model_key_version and hands out a credential the gateway accepts', async () => {
    const recorded: unknown[] = [];
    const secrets = await instanceModelSecrets({ sign: async (m) => ({ version: 2, signature: sign(null, m, k2.privateKey) }), publicKey: (v) => keys.get(v) }, { setModelKeyVersion: async (...a) => void recorded.push(a) }, INTL)(ID, profile, T);
    expect(recorded).toEqual([[T, ID, 2, 'ed25519']]);
    expect(verifyModelTokenV3((v) => keys.get(v), secrets.GULING_MODEL_KEY!)).toMatchObject({ ok: true, instanceId: ID, version: 2 });
  });

  it('a Transit failure refuses the start and records nothing', async () => {
    const recorded: unknown[] = [];
    const make = instanceModelSecrets({ sign: () => Promise.reject(new Error('sealed')), publicKey: (v) => keys.get(v) }, { setModelKeyVersion: async (...a) => void recorded.push(a) }, INTL);
    await expect(make(ID, profile, T)).rejects.toThrow();
    expect(recorded).toEqual([]);
  });

  it('a signature that does not verify with the published key of its version refuses the start', async () => {
    const make = instanceModelSecrets({ sign: async (m) => ({ version: 2, signature: sign(null, m, k1.privateKey) }), publicKey: (v) => keys.get(v) }, { setModelKeyVersion: async () => undefined }, INTL);
    await expect(make(ID, profile, T)).rejects.toThrow(/does not verify/);
  });
});

describe('NFR-SEC-002 sm 下实例凭据为 glm4_、实例行记录 sm2（规格 021 AC11）', () => {
  it('signs through the provider SM2 key, verifies with its published key, records (version, sm2)', async () => {
    const sm = Sm2PrivateKey.generate();
    const recorded: unknown[] = [];
    const tokens = { sign: () => Promise.reject(new Error('Transit signing is revoked under sm')), publicKey: () => undefined, sm2: { sign: async (id: Uint8Array, m: Uint8Array) => ({ version: 3, signature: sm.sign(id, m) }), publicKey: (v: number) => (v === 3 ? sm.publicKey : undefined) } };
    const secrets = await instanceModelSecrets(tokens, { setModelKeyVersion: async (...a) => void recorded.push(a) }, SM)(ID, profile, T);
    expect(recorded).toEqual([[T, ID, 3, 'sm2']]);
    expect(secrets.GULING_MODEL_KEY).toMatch(/^glm4_/);
    expect(verifyModelTokenV4((v) => (v === 3 ? sm.publicKey : undefined), secrets.GULING_MODEL_KEY!)).toMatchObject({ ok: true, version: 3 });
    await expect(instanceModelSecrets({ ...tokens, sm2: undefined }, { setModelKeyVersion: async () => undefined }, SM)(ID, profile, T)).rejects.toThrow(/SM2/);
  });
});
