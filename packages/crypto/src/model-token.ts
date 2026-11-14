// Instance-bound model gateway credentials (spec 013, ADR-0020): `glm_<instance id>.<models>.<HMAC>`. Minted by the
// server when it starts an instance, verified by the model gateway; the key never reaches the runtime host. The
// models part (base64url of the comma-separated model ids of the instance's profile) is covered by the MAC, so an
// instance can only use the models its space routes to (security review M2).
import { createHmac, timingSafeEqual } from 'node:crypto';

const INSTANCE_ID = /^[a-z0-9][a-z0-9-]{2,62}$/;
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOKEN = /^glm_([a-z0-9][a-z0-9-]{2,62})\.([A-Za-z0-9_-]{1,400})\.([A-Za-z0-9_-]{43})$/;

function mac(key: Uint8Array, instanceId: string, models: string): Buffer {
  if (key.length !== 32) throw new Error('model token key must be 32 bytes');
  return createHmac('sha256', key).update(`guling-model-token-v2\0${instanceId}\0${models}`).digest();
}

export function mintModelToken(key: Uint8Array, instanceId: string, models: string[]): string {
  if (!INSTANCE_ID.test(instanceId)) throw new Error('invalid instance id');
  if (models.length === 0 || models.length > 8 || !models.every((m) => MODEL_ID.test(m))) throw new Error('invalid model ids');
  const list = [...new Set(models)].toSorted().join(',');
  return `glm_${instanceId}.${Buffer.from(list).toString('base64url')}.${mac(key, instanceId, list).toString('base64url')}`;
}

/** The instance and its allowed models, or undefined (format, MAC). Constant-time comparison. */
export function verifyModelToken(key: Uint8Array, token: string): { instanceId: string; models: string[] } | undefined {
  const m = TOKEN.exec(token);
  if (m === null) return undefined;
  const list = Buffer.from(m[2]!, 'base64url').toString('utf8');
  const given = Buffer.from(m[3]!, 'base64url');
  const want = mac(key, m[1]!, list);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return undefined;
  const models = list.split(',');
  return models.every((x) => MODEL_ID.test(x)) ? { instanceId: m[1]!, models } : undefined;
}
