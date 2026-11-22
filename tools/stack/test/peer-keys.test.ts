// Spec 022 T003: the model gateway's peer public keys in OpenBao, written and refreshed after rotation. Synthetic keys.
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Sm2PrivateKey } from '@guling/crypto';
import { GATEWAY_PEER_KEYS_PATH, writeGatewayPeerKeys } from '../src/peer-keys.ts';
import type { KvData, OpsKv } from '../src/sm-secrets.ts';

class MemKv implements OpsKv {
  readonly m = new Map<string, KvData>();
  puts = 0;
  get(p: string) {
    const v = this.m.get(p);
    return v === undefined ? null : { ...v };
  }
  create(p: string, d: KvData) {
    if (this.m.has(p)) return false;
    this.m.set(p, d);
    return true;
  }
  put(p: string, d: KvData) {
    this.puts++;
    this.m.set(p, { ...d });
  }
  destroyAll() {}
}
const edPem = () => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const pubOf = (pem: string) => createPublicKey(pem).export({ type: 'spki', format: 'pem' }).toString();

describe('REQ-MOD-002 网关对端公钥（规格 022 T003）', () => {
  it('REQ-MOD-002 peer-public-keys 写入与轮换', () => {
    const kv = new MemKv();
    const dp = edPem();
    const server = edPem();
    kv.put('data-plane/service-token', { privateKeyPem: dp });
    kv.put('server/service-token', { privateKeyPem: server });
    kv.puts = 0;
    expect(writeGatewayPeerKeys(kv)).toEqual({ fields: ['ed25519', 'serverEd25519'], changed: true });
    expect(kv.get(GATEWAY_PEER_KEYS_PATH)).toEqual({ ed25519: pubOf(dp), serverEd25519: pubOf(server) });
    // Unchanged keys: no new version.
    expect(writeGatewayPeerKeys(kv).changed).toBe(false);
    expect(kv.puts).toBe(1);
    // Rotation of the data plane's key: the entry follows; never the private key.
    const rotated = edPem();
    kv.put('data-plane/service-token', { privateKeyPem: rotated });
    expect(writeGatewayPeerKeys(kv).changed).toBe(true);
    expect(kv.get(GATEWAY_PEER_KEYS_PATH)!.ed25519).toBe(pubOf(rotated));
    expect(JSON.stringify(kv.get(GATEWAY_PEER_KEYS_PATH))).not.toContain('PRIVATE KEY');
    // sm keys present: the sm2 fields are added.
    kv.put('data-plane/service-token-sm2', { privateKeyPem: Sm2PrivateKey.generate().pem() });
    kv.put('server/service-token-sm2', { privateKeyPem: Sm2PrivateKey.generate().pem() });
    expect(writeGatewayPeerKeys(kv).fields).toEqual(['ed25519', 'serverEd25519', 'sm2', 'serverSm2']);
    // Missing service-token keys: refused.
    expect(() => writeGatewayPeerKeys(new MemKv())).toThrow();
  });
});
