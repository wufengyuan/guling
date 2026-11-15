// The pre-4.3b handle-mapping cipher (spec 012 scheme 1: AES-256-GCM under an HKDF key from the handle master key).
// Spec 020 M2 / docs 5: decryption only, referenced ONLY by the one-off data-plane backfill subcommand
// (apps/data-plane/src/backfill-handles.ts; a dependency-cruiser rule forbids every other importer). Removed by the
// first task of step 4.3c.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

const FORMAT = 1;
const SCHEME = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class LegacyHandleOpener {
  private readonly master: Buffer;
  constructor(masterKey: Uint8Array) {
    if (masterKey.length !== 32) throw new Error('handle master key must be 32 bytes');
    this.master = Buffer.from(masterKey);
  }

  private key(tenantId: string): Buffer {
    if (!UUID.test(tenantId)) throw new Error('invalid tenant id');
    return Buffer.from(hkdfSync('sha256', this.master, Buffer.from(tenantId), `guling-handle-enc-v1:${tenantId}`, 32));
  }

  private aad(tenantId: string, handle: string, namespace: string): Buffer {
    return Buffer.concat([Buffer.from([FORMAT, SCHEME]), Buffer.from(`${tenantId}\0${handle}\0${namespace}`)]);
  }

  /** format(1) ‖ nonce(12) ‖ tag(16) ‖ ciphertext; throws on any mismatch. */
  open(tenantId: string, handle: string, namespace: string, sealed: Uint8Array): string {
    const buf = Buffer.from(sealed);
    if (buf.length < 29 || buf[0] !== FORMAT) throw new Error('sealed handle: bad format');
    const key = this.key(tenantId);
    try {
      const d = createDecipheriv('aes-256-gcm', key, buf.subarray(1, 13));
      d.setAAD(this.aad(tenantId, handle, namespace));
      d.setAuthTag(buf.subarray(13, 29));
      return Buffer.concat([d.update(buf.subarray(29)), d.final()]).toString('utf8');
    } finally {
      key.fill(0);
    }
  }

  /** Test fixtures only: produces an old-format row (synthetic data) to exercise the backfill. */
  sealForTest(tenantId: string, handle: string, namespace: string, id: string): Buffer {
    const key = this.key(tenantId);
    const nonce = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, nonce);
    c.setAAD(this.aad(tenantId, handle, namespace));
    const body = Buffer.concat([c.update(id, 'utf8'), c.final()]);
    key.fill(0);
    return Buffer.concat([Buffer.from([FORMAT]), nonce, c.getAuthTag(), body]);
  }
}
