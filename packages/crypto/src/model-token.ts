// Instance-bound model gateway credentials v3 (spec 013 as revised by spec 019, ADR-0020 / ADR-0024):
// `glm3_<instance id>.<b64url(models)>.<key version>.<b64url(Ed25519 signature)>` over
// `guling-model-token-v3\0<instance id>\0<sorted, de-duplicated, comma-joined models>`. The server signs through Transit
// (`guling-model-token`, not exportable) and checks the result before using it; the gateway holds public keys only.
// v2 (`glm_`, HMAC with MODEL_TOKEN_KEY) is retired: any `glm_` credential is refused by its prefix alone.
import { verify, type KeyObject } from 'node:crypto';

const INSTANCE_ID = /^[a-z0-9][a-z0-9-]{2,62}$/;
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOKEN = /^glm3_([a-z0-9][a-z0-9-]{2,62})\.([A-Za-z0-9_-]{1,400})\.([1-9][0-9]{0,5})\.([A-Za-z0-9_-]{86})$/;
export const MODEL_TOKEN_DOMAIN = 'guling-model-token-v3';

export type ModelTokenFailure = 'legacy-token' | 'malformed' | 'unknown-version' | 'bad-signature';
export type ModelTokenCheck = { ok: true; instanceId: string; models: string[]; version: number } | { ok: false; reason: ModelTokenFailure };

/** The exact bytes Transit signs, and the canonical model list. */
export function modelTokenMessage(instanceId: string, models: string[]): { list: string; message: Buffer } {
  if (!INSTANCE_ID.test(instanceId)) throw new Error('invalid instance id');
  if (models.length === 0 || models.length > 8 || !models.every((m) => MODEL_ID.test(m))) throw new Error('invalid model ids');
  const list = [...new Set(models)].toSorted().join(',');
  return { list, message: Buffer.from(`${MODEL_TOKEN_DOMAIN}\0${instanceId}\0${list}`, 'utf8') };
}

/**
 * Mints a v3 credential: signs through `sign` (Transit), then verifies the returned signature with the public key of
 * the returned version before handing the credential out (spec 019 AC6). Any mismatch throws: the instance does not start.
 */
export async function mintModelTokenV3(
  sign: (message: Uint8Array) => Promise<{ version: number; signature: Uint8Array }>,
  publicKey: (version: number) => KeyObject | undefined | Promise<KeyObject | undefined>,
  instanceId: string,
  models: string[],
): Promise<{ token: string; version: number }> {
  const { list, message } = modelTokenMessage(instanceId, models);
  const { version, signature } = await sign(message);
  if (!Number.isInteger(version) || version < 1 || version > 999_999) throw new Error('model token: invalid key version');
  const key = await publicKey(version);
  if (key === undefined || signature.length !== 64 || !verify(null, message, key, signature)) throw new Error('model token: the signature does not verify with the published key');
  return { token: `glm3_${instanceId}.${Buffer.from(list).toString('base64url')}.${version}.${Buffer.from(signature).toString('base64url')}`, version };
}

/** base64url that decodes and re-encodes to the same text (no non-zero trailing bits, no alternate spellings). */
function canonical(text: string): Buffer | undefined {
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : undefined;
}

/** Verifies a v3 credential against the gateway's current key set (algorithm fixed: Ed25519). */
export function verifyModelTokenV3(keyFor: (version: number) => KeyObject | undefined, token: string): ModelTokenCheck {
  if (token.startsWith('glm_')) return { ok: false, reason: 'legacy-token' };
  const m = TOKEN.exec(token);
  if (m === null) return { ok: false, reason: 'malformed' };
  const listBytes = canonical(m[2]!);
  const sig = canonical(m[4]!);
  if (listBytes === undefined || sig === undefined || sig.length !== 64) return { ok: false, reason: 'malformed' };
  const list = listBytes.toString('utf8');
  const models = list.split(',');
  if (models.length === 0 || models.length > 8 || !models.every((x) => MODEL_ID.test(x)) || [...new Set(models)].toSorted().join(',') !== list) return { ok: false, reason: 'malformed' };
  const version = Number(m[3]);
  const key = keyFor(version);
  if (key === undefined || key.asymmetricKeyType !== 'ed25519') return { ok: false, reason: 'unknown-version' };
  if (!verify(null, Buffer.from(`${MODEL_TOKEN_DOMAIN}\0${m[1]!}\0${list}`, 'utf8'), key, sig)) return { ok: false, reason: 'bad-signature' };
  return { ok: true, instanceId: m[1]!, models, version };
}
