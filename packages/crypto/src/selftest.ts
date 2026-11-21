// Start-up known-answer self-test (spec 021 AC1): every process that uses the sm suite runs it before serving; any
// failure refuses the start. Vectors: SM3 (GB/T 32905 ex. 1), SM4 (GB/T 32907 ex. 1), HMAC-SM3 / HKDF-SM3 / aead2
// (OpenSSL cross vectors, see the unit tests), SM2 on the example curve (GB/T 32918.2 Annex A verification) and one
// sign–verify round trip on the recommended curve. Error messages name the failed item only. Budget ≤ 50 ms.
import { aead2Open } from './aead2.ts';
import { hkdfSm3, hmacSm3, pbkdf2Sm3, sm3Hex, sm4EncryptBlocks } from './sm-primitives.ts';
import { Sm2PrivateKey } from './sm2.ts';
import { digestE, EXAMPLE_CURVE, verifyRaw } from './sm2-internal.ts';
import { CryptoSuiteError, type CryptoSuite } from './suite.ts';

const K = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
export const SELFTEST_VECTORS = {
  sm3: '66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0',
  sm4: '681edf34d206965e86b3e94f536e4246',
  hmacSm3: 'b8ff70b8a82d4fdeffebf50f0f038d3b399ad2daab0e949a3088272e22c5139d',
  hkdfSm3: 'c1c25bfbf0518e596abe2ec872cba4e52688c2992f0244164650420f00c9d1bd4b51505ea2806f9cc1d94eb7c610d48d',
  aead2: '000102030405060708090a0bdbff228f0e61952d25c302005bd83c52b861693d6816285a7e8ce4cf23a780fff57c273fbff00d69495b688e2ba6e49ea98580',
  sm2ExampleS: '6FC6DAC32C5D5CF10C77DFB20F7C2EB667A457872FB09EC56327A67EC7DEEBE7',
  /** PBKDF2-HMAC-SM3('synthetic password', 'guling-selftest-salt', 1000, 32): OpenSSL `kdf … PBKDF2` cross vector. */
  pbkdf2Sm3: '2ea6b959d66a629d7e82fc99de3e3aeefeb667018a642df297ab52a9816534c8',
};

/** Throws CryptoSuiteError('crypto-selftest-failed') naming the first failed item; the intl suite has nothing to test. */
export function runSelfTest(suite: CryptoSuite, v: typeof SELFTEST_VECTORS = SELFTEST_VECTORS): void {
  if (!suite.selfTest) return;
  const items: [string, () => boolean][] = [
    ['sm3', () => sm3Hex('abc') === v.sm3],
    ['sm4', () => sm4EncryptBlocks(Buffer.from('0123456789abcdeffedcba9876543210', 'hex'), Buffer.from('0123456789abcdeffedcba9876543210', 'hex')).toString('hex') === v.sm4],
    ['hmac-sm3', () => hmacSm3(K, 'synthetic message for hmac-sm3').toString('hex') === v.hmacSm3],
    ['pbkdf2-sm3', () => pbkdf2Sm3('synthetic password', 'guling-selftest-salt', 1000, 32).toString('hex') === v.pbkdf2Sm3],
    ['hkdf-sm3', () => hkdfSm3(K, Buffer.alloc(32), 'guling-sm4ctr-hmacsm3-v1', 48).toString('hex') === v.hkdfSm3],
    ['sm4-ctr-hmac-sm3', () => aead2Open(K, Buffer.from('guling-aad'), Buffer.from(v.aead2, 'hex')).toString() === 'synthetic plaintext'],
    [
      'sm2-example-curve',
      () => {
        const c = EXAMPLE_CURVE;
        const P = c.Point.BASE.multiply(BigInt('0x128B2FA8BD433C6C068C8D803DFF79792A519A55171B1B650C23661D15897263'));
        const e = digestE(c, Buffer.from('ALICE123@YAHOO.COM'), P, Buffer.from('message digest'));
        return verifyRaw(c, P, e, BigInt('0x40F1EC59F793D9F49E09DCEF49130D4194F79FB1EED2CAA55BACDB49C4E755D1'), BigInt(`0x${v.sm2ExampleS}`));
      },
    ],
    [
      'sm2-round-trip',
      () => {
        const key = Sm2PrivateKey.generate();
        const id = Buffer.from('1234567812345678');
        return key.publicKey.verify(id, Buffer.from('guling self-test'), key.sign(id, Buffer.from('guling self-test')));
      },
    ],
    [
      // Negative item (security review): a tampered signature must not verify.
      'sm2-rejects-tampered',
      () => {
        const key = Sm2PrivateKey.generate();
        const id = Buffer.from('1234567812345678');
        const sig = key.sign(id, Buffer.from('guling self-test'));
        sig[63] = sig[63]! ^ 1;
        return !key.publicKey.verify(id, Buffer.from('guling self-test'), sig);
      },
    ],
  ];
  for (const [name, check] of items) {
    let ok = false;
    try {
      ok = check();
    } catch {
      ok = false;
    }
    if (!ok) throw new CryptoSuiteError('crypto-selftest-failed', `crypto self-test failed: ${name}`);
  }
}
