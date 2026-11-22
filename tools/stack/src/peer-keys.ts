// Spec 022 (T003): `pnpm secrets:peer-keys model-gateway` — writes the model gateway's copy of its peers' service-token
// public keys (platform/model-gateway/peer-public-keys): `ed25519` (data plane, review tokens), `serverEd25519` (server,
// doc-review tokens), and under the sm keys also `sm2` / `serverSm2`. Run after rotating a data-plane or server
// service-token key; the gateway re-reads the entry every 60 s. Derived from the private keys in OpenBao — never prints a
// key, only field names.
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { Sm2PrivateKey } from '@guling/crypto';
import { BaoError } from './openbao.ts';
import type { KvData, OpsKv } from './sm-secrets.ts';

export const GATEWAY_PEER_KEYS_PATH = 'model-gateway/peer-public-keys';

const edPublic = (privatePem: string) => createPublicKey(createPrivateKey(privatePem)).export({ type: 'spki', format: 'pem' }).toString();

/** The peer-public-keys fields from the current service-token private keys; writes a new version when they changed. */
export function writeGatewayPeerKeys(kv: OpsKv): { fields: string[]; changed: boolean } {
  const dp = kv.get('data-plane/service-token')?.privateKeyPem;
  const server = kv.get('server/service-token')?.privateKeyPem;
  if (dp === undefined || server === undefined) throw new BaoError('data-plane/service-token 或 server/service-token 不存在');
  const fields: KvData = { ed25519: edPublic(dp), serverEd25519: edPublic(server) };
  const dpSm = kv.get('data-plane/service-token-sm2')?.privateKeyPem;
  const serverSm = kv.get('server/service-token-sm2')?.privateKeyPem;
  if (dpSm !== undefined) fields.sm2 = Sm2PrivateKey.fromPem(dpSm).publicKey.pem();
  if (serverSm !== undefined) fields.serverSm2 = Sm2PrivateKey.fromPem(serverSm).publicKey.pem();
  const cur = kv.get(GATEWAY_PEER_KEYS_PATH);
  const changed = cur === null || Object.keys(fields).some((k) => cur[k] !== fields[k]);
  if (changed) kv.put(GATEWAY_PEER_KEYS_PATH, { ...(cur ?? {}), ...fields });
  return { fields: Object.keys(fields), changed };
}
