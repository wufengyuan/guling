// Spec 013 AC2 (+ security review M2): instance-bound model credentials naming the instance and its allowed models.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mintModelToken, verifyModelToken } from '../src/index.ts';

const KEY = randomBytes(32);
const ID = 'g11111111-abcdef01-a1b2c3';

describe('REQ-MOD-001 实例绑定的模型凭据（规格 013 AC2）', () => {
  it('names its instance and models and verifies with the same key only', () => {
    const t = mintModelToken(KEY, ID, ['guling-default', 'cloud-a']);
    expect(t).toMatch(/^glm_g11111111-abcdef01-a1b2c3\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(t.length).toBeLessThanOrEqual(512);
    expect(verifyModelToken(KEY, t)).toEqual({ instanceId: ID, models: ['cloud-a', 'guling-default'] });
    expect(verifyModelToken(randomBytes(32), t)).toBeUndefined();
  });

  it('refuses another instance id, other models, a tampered MAC and malformed input', () => {
    const t = mintModelToken(KEY, ID, ['local-a']);
    const [, models, mac] = t.split('.');
    expect(verifyModelToken(KEY, `glm_g22222222-abcdef01-a1b2c3.${models}.${mac}`)).toBeUndefined();
    expect(verifyModelToken(KEY, `glm_${ID}.${Buffer.from('cloud-a').toString('base64url')}.${mac}`)).toBeUndefined();
    expect(verifyModelToken(KEY, `${t.slice(0, -1)}${t.endsWith('A') ? 'B' : 'A'}`)).toBeUndefined();
    for (const bad of ['', 'glm_', `glm_${ID}`, `glm_${ID}.${mac}`, `xyz_${ID}.${models}.${mac}`, `glm_${ID}.${models}.${mac}.x`]) expect(verifyModelToken(KEY, bad)).toBeUndefined();
  });

  it('requires a 32-byte key, a valid instance id and 1–8 valid model ids', () => {
    expect(() => mintModelToken(randomBytes(16), ID, ['m1'])).toThrow();
    expect(() => mintModelToken(KEY, 'Bad Id', ['m1'])).toThrow();
    expect(() => mintModelToken(KEY, ID, [])).toThrow();
    expect(() => mintModelToken(KEY, ID, ['Bad,Model'])).toThrow();
  });
});
