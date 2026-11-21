// Spec 013 AC2 as revised by spec 019 AC6: v3 instance-bound model credentials (Transit Ed25519), refused by prefix
// when legacy, canonical base64url only.
import { createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mintModelTokenV3, mintModelTokenV4, modelTokenMessage, modelTokenMessageV4, Sm2PrivateKey, verifyModelToken, verifyModelTokenV3, verifyModelTokenV4 } from '../src/index.ts';

const ID = 'g11111111-abcdef01-a1b2c3';
const v1 = generateKeyPairSync('ed25519');
const v2 = generateKeyPairSync('ed25519');
const keys = new Map<number, KeyObject>([
  [1, v1.publicKey],
  [2, v2.publicKey],
]);
const transit = (priv: KeyObject, version: number) => async (m: Uint8Array) => ({ version, signature: sign(null, m, priv) });
const check = (t: string) => verifyModelTokenV3((v) => keys.get(v), t);
const mint = (models: string[], version = 2, priv = v2.privateKey) => mintModelTokenV3(transit(priv, version), (v) => keys.get(v), ID, models);

describe('REQ-MOD-001 实例模型凭据 v3（规格 019 AC6）', () => {
  it('names its instance, models and key version; verifies with that version only', async () => {
    const { token, version } = await mint(['guling-default', 'cloud-a', 'cloud-a']);
    expect(version).toBe(2);
    expect(token).toMatch(/^glm3_g11111111-abcdef01-a1b2c3\.[A-Za-z0-9_-]+\.2\.[A-Za-z0-9_-]{86}$/);
    expect(token.length).toBeLessThanOrEqual(600);
    expect(verifyModelTokenV3((v) => keys.get(v), token)).toEqual({ ok: true, instanceId: ID, models: ['cloud-a', 'guling-default'], version: 2 });
    expect(verifyModelTokenV3((v) => (v === 2 ? v1.publicKey : undefined), token)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('the signed message is the documented domain-separated string', () => {
    expect(modelTokenMessage(ID, ['b', 'a', 'b']).message.toString()).toBe(`guling-model-token-v3\0${ID}\0a,b`);
  });

  it('minting refuses a signature that does not verify with the published key of its version (Transit result checked first)', async () => {
    await expect(mint(['m1'], 2, v1.privateKey)).rejects.toThrow(/does not verify/);
    await expect(mintModelTokenV3(transit(v2.privateKey, 3), (v) => keys.get(v), ID, ['m1'])).rejects.toThrow(/does not verify/);
    await expect(mintModelTokenV3(async () => ({ version: 2, signature: Buffer.alloc(63) }), (v) => keys.get(v), ID, ['m1'])).rejects.toThrow();
  });

  it('refuses tampering: other instance, other models, other version, flipped signature', async () => {
    const { token } = await mint(['local-a']);
    const [head, list, ver, sig] = token.split('.') as [string, string, string, string];
    expect(check(`glm3_g22222222-abcdef01-a1b2c3.${list}.${ver}.${sig}`)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(check(`${head}.${Buffer.from('cloud-a').toString('base64url')}.${ver}.${sig}`)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(check(`${head}.${list}.1.${sig}`)).toEqual({ ok: false, reason: 'bad-signature' });
    const flipped = Buffer.from(sig, 'base64url');
    flipped[10]! ^= 1;
    expect(check(`${head}.${list}.${ver}.${flipped.toString('base64url')}`)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('unknown and retired versions are refused (the gateway set no longer holds them)', async () => {
    const { token } = await mint(['m1'], 1, v1.privateKey);
    expect(verifyModelTokenV3((v) => (v === 2 ? v2.publicKey : undefined), token)).toEqual({ ok: false, reason: 'unknown-version' });
  });

  it('every glm_ credential is legacy-token by prefix — even one whose v2 MAC is valid', () => {
    const key = randomBytes(32);
    const list = 'local-a';
    const mac = createHmac('sha256', key).update(`guling-model-token-v2\0${ID}\0${list}`).digest('base64url');
    const legacy = `glm_${ID}.${Buffer.from(list).toString('base64url')}.${mac}`;
    expect(verifyModelTokenV3((v) => keys.get(v), legacy)).toEqual({ ok: false, reason: 'legacy-token' });
    expect(verifyModelTokenV3((v) => keys.get(v), 'glm_x')).toEqual({ ok: false, reason: 'legacy-token' });
  });

  it('non-canonical base64url (non-zero trailing bits, re-encoding differs) is malformed', async () => {
    const { token } = await mint(['m1']);
    const [head, list, ver, sig] = token.split('.') as [string, string, string, string];
    // 64 bytes → 86 chars, 4 trailing bits unused: setting them changes the text but not the bytes.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(sig.at(-1)!);
    const noisy = sig.slice(0, -1) + alphabet[(last & ~0x0f) | ((last & 0x0f) ^ 0x01)]!;
    expect(Buffer.from(noisy, 'base64url').equals(Buffer.from(sig, 'base64url'))).toBe(true);
    expect(verifyModelTokenV3((v) => keys.get(v), `${head}.${list}.${ver}.${noisy}`)).toEqual({ ok: false, reason: 'malformed' });
    // "m1" → bG0x… with trailing bits: 'bTE' is canonical, 'bTF' decodes to the same bytes.
    expect(Buffer.from('bTF', 'base64url').toString()).toBe('m1');
    expect(verifyModelTokenV3((v) => keys.get(v), `${head}.bTF.${ver}.${sig}`)).toEqual({ ok: false, reason: 'malformed' });
    void list;
  });

  it('refuses malformed input and unsorted / duplicated model lists', async () => {
    const { token } = await mint(['m1']);
    const [head, , ver, sig] = token.split('.') as [string, string, string, string];
    for (const bad of ['', 'glm3_', `glm3_${ID}`, `${head}.${ver}.${sig}`, `${token}.x`, `${head}.bTE.0.${sig}`, `${head}.bTE.01.${sig}`, `xyz_${token.slice(5)}`]) expect(verifyModelTokenV3((v) => keys.get(v), bad).ok, bad).toBe(false);
    expect(verifyModelTokenV3((v) => keys.get(v), `${head}.${Buffer.from('m2,m1').toString('base64url')}.${ver}.${sig}`)).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyModelTokenV3((v) => keys.get(v), `${head}.${Buffer.from('m1,m1').toString('base64url')}.${ver}.${sig}`)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('requires a valid instance id and 1–8 valid model ids', async () => {
    await expect(mintModelTokenV3(transit(v2.privateKey, 2), (v) => keys.get(v), 'Bad Id', ['m1'])).rejects.toThrow();
    await expect(mint([])).rejects.toThrow();
    await expect(mint(Array.from({ length: 9 }, (_, i) => `m${i}`))).rejects.toThrow();
    await expect(mint(['Bad Model'])).rejects.toThrow();
  });
});

const sm2Provider = (k: Sm2PrivateKey, version: number) => async (id: Uint8Array, m: Uint8Array) => ({ version, signature: k.sign(id, m) });

describe('NFR-SEC-002 glm4_（规格 021 AC11）', () => {
  const sm1 = Sm2PrivateKey.generate();
  const sm2k = Sm2PrivateKey.generate();
  const smKeys = new Map([
    [1, sm1.publicKey],
    [2, sm2k.publicKey],
  ]);
  const mint4 = (models: string[]) => mintModelTokenV4(sm2Provider(sm2k, 2), (v) => smKeys.get(v), ID, models);

  it('glm4_<id>.<list>.<version>.<r ‖ s> over guling-model-token-v4; verifies with SM2 of that version only', async () => {
    const { token, version } = await mint4(['m2', 'm1', 'm1']);
    expect(version).toBe(2);
    expect(token).toMatch(/^glm4_[a-z0-9-]+\.[A-Za-z0-9_-]+\.2\.[A-Za-z0-9_-]{86}$/);
    expect(verifyModelTokenV4((v) => smKeys.get(v), token)).toEqual({ ok: true, instanceId: ID, models: ['m1', 'm2'], version: 2 });
    expect(modelTokenMessageV4(ID, ['m2', 'm1']).message.toString()).toBe(`guling-model-token-v4\0${ID}\0m1,m2`);
    expect(verifyModelTokenV4((v) => (v === 2 ? sm1.publicKey : undefined), token)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyModelTokenV4(() => undefined, token)).toEqual({ ok: false, reason: 'unknown-version' });
    await expect(mintModelTokenV4(sm2Provider(sm1, 2), (v) => smKeys.get(v), ID, ['m1'])).rejects.toThrow(/does not verify/);
  });

  it('tampering: other instance, list, version, flipped or non-canonical signature', async () => {
    const { token } = await mint4(['m1']);
    const [head, list, ver, sig] = token.split('.') as [string, string, string, string];
    expect(verifyModelTokenV4((v) => smKeys.get(v), `glm4_other-instance.${list}.${ver}.${sig}`)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyModelTokenV4((v) => smKeys.get(v), `${head}.${Buffer.from('m1,m9').toString('base64url')}.${ver}.${sig}`)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyModelTokenV4((v) => smKeys.get(v), `${head}.${list}.1.${sig}`)).toEqual({ ok: false, reason: 'bad-signature' });
    const flipped = Buffer.from(sig, 'base64url');
    flipped[0]! ^= 1;
    expect(verifyModelTokenV4((v) => smKeys.get(v), `${head}.${list}.${ver}.${flipped.toString('base64url')}`)).toEqual({ ok: false, reason: 'bad-signature' });
    expect(verifyModelTokenV4((v) => smKeys.get(v), `${head}.${list}.${ver}.${sig.slice(0, -1)}B`).ok).toBe(false);
  });

  it('classification: glm_ legacy, glm3_ Ed25519, glm4_ SM2 only when SM2 keys are given, anything else malformed', async () => {
    const v3 = (await mint(['m1'])).token;
    const v4 = (await mint4(['m1'])).token;
    const keysOf = { ed25519: (v: number) => keys.get(v), sm2: (v: number) => smKeys.get(v) };
    expect(verifyModelToken(keysOf, 'glm_abc')).toEqual({ ok: false, reason: 'legacy-token' });
    expect(verifyModelToken(keysOf, v3)).toMatchObject({ ok: true, prefix: 'glm3_' });
    expect(verifyModelToken(keysOf, v4)).toMatchObject({ ok: true, prefix: 'glm4_' });
    expect(verifyModelToken({ ed25519: keysOf.ed25519 }, v4)).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyModelToken(keysOf, `glm5_${v4.slice(5)}`)).toEqual({ ok: false, reason: 'malformed' });
    // A glm4_ signature body under the glm3_ prefix is not an Ed25519 signature.
    expect(verifyModelToken(keysOf, `glm3_${v4.slice(5)}`).ok).toBe(false);
  });
});
