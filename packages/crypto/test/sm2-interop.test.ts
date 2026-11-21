// Spec 021 AC2: SM2 interoperability with the OpenSSL ≥ 3.0 command line, both directions, 20 random keys and messages
// each, default user id (`-pkeyopt distid:1234567812345678`). OpenSSL missing: skipped locally, a failure in CI.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Sm2PrivateKey, Sm2PublicKey, SM2_ID, sm2SignatureFromDer, sm2SignatureToDer } from '../src/sm2.ts';

const version = spawnSync('openssl', ['version'], { encoding: 'utf8' });
const available = version.status === 0 && /OpenSSL (\d+)/.exec(version.stdout) !== null && Number(/OpenSSL (\d+)/.exec(version.stdout)![1]) >= 3;
if (!available && process.env.CI) throw new Error('OpenSSL ≥ 3.0 command line is required in CI (spec 021 AC2)');
const root = resolve(import.meta.dirname, '../../../.tmp');
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, 'sm2-interop-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ID = `distid:${SM2_ID.serviceToken.toString('latin1')}`;
const ossl = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });

describe.skipIf(!available)('NFR-CMP-001 SM2 与 OpenSSL 双向互操作', () => {
  it('our signatures verify in OpenSSL (20 random keys and messages)', () => {
    for (let i = 0; i < 20; i++) {
      const key = Sm2PrivateKey.generate();
      const msg = randomBytes(1 + (i * 37) % 300);
      writeFileSync(join(dir, 'pub.pem'), key.publicKey.pem());
      writeFileSync(join(dir, 'msg.bin'), msg);
      writeFileSync(join(dir, 'sig.der'), sm2SignatureToDer(key.sign(SM2_ID.serviceToken, msg)));
      const out = spawnSync('openssl', ['pkeyutl', '-verify', '-pubin', '-inkey', 'pub.pem', '-rawin', '-in', 'msg.bin', '-sigfile', 'sig.der', '-digest', 'sm3', '-pkeyopt', ID], { cwd: dir, encoding: 'utf8' });
      expect(out.stdout + out.stderr, `round ${i}`).toMatch(/Signature Verified Successfully/);
      // OpenSSL also reads our PKCS#8.
      writeFileSync(join(dir, 'key.pem'), key.pem());
      expect(ossl(['pkey', '-in', 'key.pem', '-pubout']).toString()).toBe(key.publicKey.pem());
    }
  });

  it('OpenSSL signatures (and OpenSSL-generated keys) verify here; a flipped bit does not', () => {
    for (let i = 0; i < 20; i++) {
      ossl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:SM2', '-out', 'k.pem']);
      const msg = randomBytes(1 + (i * 53) % 400);
      writeFileSync(join(dir, 'm.bin'), msg);
      ossl(['pkeyutl', '-sign', '-inkey', 'k.pem', '-rawin', '-in', 'm.bin', '-digest', 'sm3', '-pkeyopt', ID, '-out', 's.der']);
      const key = Sm2PrivateKey.fromPem(readFileSync(join(dir, 'k.pem'), 'utf8'));
      const pub = Sm2PublicKey.fromPem(ossl(['pkey', '-in', 'k.pem', '-pubout']).toString());
      expect(pub.fingerprint()).toBe(key.publicKey.fingerprint());
      const sig = sm2SignatureFromDer(readFileSync(join(dir, 's.der')));
      expect(pub.verify(SM2_ID.serviceToken, msg, sig), `round ${i}`).toBe(true);
      const bad = Buffer.from(msg);
      bad[0]! ^= 1;
      expect(pub.verify(SM2_ID.serviceToken, bad, sig)).toBe(false);
    }
  });
});
