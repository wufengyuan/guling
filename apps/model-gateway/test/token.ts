// v3 test credentials (spec 019 AC6): a local Ed25519 key standing in for Transit `guling-model-token` version 1.
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { modelTokenMessage } from '@guling/crypto';

export interface TestTokenKey {
  priv: KeyObject;
  keyFor: (version: number) => KeyObject | undefined;
}
export function testTokenKey(): TestTokenKey {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { priv: privateKey, keyFor: (v) => (v === 1 ? publicKey : undefined) };
}
export function mintTestToken(key: TestTokenKey, instanceId: string, models: string[]): string {
  const { list, message } = modelTokenMessage(instanceId, models);
  return `glm3_${instanceId}.${Buffer.from(list).toString('base64url')}.1.${sign(null, message, key.priv).toString('base64url')}`;
}
