// Spec 020 AC1 (REQ-OPS-004): column ciphertext format, AAD with length prefixes and canonical forms, the four HKDF
// derivations, tamper matrix, alg 2 (HKDF-SM3 + aead2, spec 021), and the frozen known-answer vectors. Synthetic values only.
import { createHash, createSecretKey, hkdfSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ColumnCipherError, columnAad, deriveKey, HANDLES_INFO, KCV_INFO, keyCheckValue, openColumn, parseColumnHeader, sealColumn, sealColumnWithNonce, sessionColumnInfo, TENANT_COLUMN_INFO, type ColumnBinding } from '../src/column-cipher.ts';
import { COLUMN_CIPHER_KAT } from './column-cipher-kat.ts';
import { COLUMN_CIPHER_KAT_SM } from './column-cipher-kat-sm.ts';

const T = '00000000-0000-4000-8000-000000000001';
const S = '00000000-0000-4000-8000-0000000000aa';
const dek = createSecretKey(randomBytes(32));
const key = deriveKey(dek, sessionColumnInfo(S));
const bind: ColumnBinding = { alg: 1, dekVersion: 3, tenantId: T, table: 'sessions', column: 'title', rowKey: S };
const lengthPrefixed = (v: string) => {
  const b = Buffer.from(v, 'utf8');
  const l = Buffer.alloc(2);
  l.writeUInt16BE(b.length);
  return Buffer.concat([l, b]);
};
const code = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as ColumnCipherError).code;
  }
  return 'ok';
};

describe('REQ-OPS-004 列密文格式与附加数据', () => {
  it('ver ‖ alg ‖ dekVersion(u32 BE) ‖ nonce(12) ‖ ct ‖ tag(16); 34 bytes overhead; fresh nonce each time', () => {
    const pt = Buffer.from('合成标题 synthetic');
    const a = sealColumn(key, bind, pt);
    const b = sealColumn(key, bind, pt);
    expect(a.length).toBe(pt.length + 34);
    expect(a[0]).toBe(1);
    expect(a[1]).toBe(1);
    expect(a.readUInt32BE(2)).toBe(3);
    expect(a.subarray(6, 18).equals(b.subarray(6, 18))).toBe(false);
    expect(parseColumnHeader(a)).toMatchObject({ ver: 1, alg: 1, dekVersion: 3 });
    expect(openColumn(key, bind, a).toString()).toBe(pt.toString());
    expect(openColumn(key, bind, sealColumn(key, bind, Buffer.alloc(0))).length).toBe(0);
  });

  it('AAD = header ‖ F("guling-col-v1") ‖ F(tenant) ‖ F(table) ‖ F(column) ‖ F(rowKey), u16 BE byte-length prefixes', () => {
    const aad = columnAad({ ...bind, rowKey: `${S}:12` });
    const header = Buffer.from([1, 1, 0, 0, 0, 3]);
    expect(aad.equals(Buffer.concat([header, lengthPrefixed('guling-col-v1'), lengthPrefixed(T), lengthPrefixed('sessions'), lengthPrefixed('title'), lengthPrefixed(`${S}:12`)]))).toBe(true);
  });

  it('refuses non-canonical binding fields (uppercase uuid, leading-zero seq, physical _enc column names)', () => {
    expect(code(() => sealColumn(key, { ...bind, tenantId: '00000000-0000-4000-8000-00000000000A' }, Buffer.from('x')))).toBe('binding');
    expect(code(() => sealColumn(key, { ...bind, rowKey: S.toUpperCase() }, Buffer.from('x')))).toBe('binding');
    expect(code(() => sealColumn(key, { ...bind, table: 'session_events', column: 'payload', rowKey: `${S}:012` }, Buffer.from('x')))).toBe('binding');
    expect(code(() => sealColumn(key, { ...bind, column: 'title_enc' }, Buffer.from('x')))).toBe('binding');
    expect(code(() => sealColumn(key, { ...bind, dekVersion: 0 }, Buffer.from('x')))).toBe('binding');
    expect(code(() => sealColumn(key, { ...bind, dekVersion: 2 ** 32 }, Buffer.from('x')))).toBe('binding');
  });

  it('any changed bit or binding fails authentication; truncated input is malformed', () => {
    const ct = sealColumn(key, bind, Buffer.from('synthetic payload'));
    for (const i of [2, 5, 6, 17, 18, ct.length - 17, ct.length - 1]) {
      const bad = Buffer.from(ct);
      bad[i]! ^= 1;
      expect(code(() => openColumn(key, { ...bind, dekVersion: bad.readUInt32BE(2) }, bad))).toBe('auth-failed');
    }
    expect(code(() => openColumn(key, { ...bind, tenantId: '00000000-0000-4000-8000-000000000002' }, ct))).toBe('auth-failed');
    expect(code(() => openColumn(key, { ...bind, table: 'approvals' }, ct))).toBe('auth-failed');
    expect(code(() => openColumn(key, { ...bind, column: 'answer' }, ct))).toBe('auth-failed');
    expect(code(() => openColumn(key, { ...bind, rowKey: '00000000-0000-4000-8000-0000000000ab' }, ct))).toBe('auth-failed');
    expect(code(() => openColumn(deriveKey(dek, TENANT_COLUMN_INFO), bind, ct))).toBe('auth-failed');
    expect(code(() => openColumn(key, bind, ct.subarray(0, 33)))).toBe('malformed');
    expect(code(() => openColumn(key, { ...bind, dekVersion: 4 }, ct))).toBe('binding');
    const v2 = Buffer.from(ct);
    v2[0] = 2;
    expect(code(() => openColumn(key, bind, v2))).toBe('unsupported-version');
  });

  it('alg 2 headers parse with the 50-byte overhead; a header alg different from the DEK row is a binding failure', () => {
    const ct = Buffer.concat([Buffer.from([1, 2, 0, 0, 0, 3]), randomBytes(12), randomBytes(40)]);
    expect(parseColumnHeader(ct)).toMatchObject({ ver: 1, alg: 2, dekVersion: 3 });
    expect(code(() => openColumn(key, bind, ct))).toBe('binding'); // header alg ≠ the DEK row's alg
    expect(code(() => parseColumnHeader(Buffer.concat([Buffer.from([1, 2, 0, 0, 0, 3]), randomBytes(12), randomBytes(30)])))).toBe('malformed');
    const v3 = Buffer.from(ct);
    v3[1] = 3;
    expect(code(() => parseColumnHeader(v3))).toBe('unsupported-alg');
  });
});

describe('REQ-OPS-004 alg 2 列密文：HKDF-SM3 派生、aead2、篡改矩阵、alg 与 DEK 行不符即拒、向量冻结', () => {
  const key2 = deriveKey(dek, sessionColumnInfo(S), 2);
  const bind2: ColumnBinding = { ...bind, alg: 2 };

  it('alg 2 derivations use HKDF-SM3 (same info strings, different keys from alg 1)', () => {
    for (const info of [KCV_INFO, TENANT_COLUMN_INFO, sessionColumnInfo(S), HANDLES_INFO]) {
      const a = deriveKey(dek, info, 1).export();
      const b = deriveKey(dek, info, 2).export();
      expect(b.equals(Buffer.from(hkdfSync('sm3', dek, Buffer.alloc(32), Buffer.from(info), 32)))).toBe(true);
      expect(a.equals(b)).toBe(false);
    }
    expect(keyCheckValue(dek, 2).equals(deriveKey(dek, KCV_INFO, 2).export())).toBe(true);
  });

  it('ver ‖ alg 2 ‖ dekVersion ‖ nonce(12) ‖ ct ‖ tag(32): 50 bytes overhead; round trip; fresh nonce', () => {
    const pt = Buffer.from('合成摘要 synthetic');
    const a = sealColumn(key2, bind2, pt);
    const b = sealColumn(key2, bind2, pt);
    expect(a.length).toBe(pt.length + 50);
    expect(a[1]).toBe(2);
    expect(a.subarray(6, 18).equals(b.subarray(6, 18))).toBe(false);
    expect(openColumn(key2, bind2, a).toString()).toBe(pt.toString());
    expect(openColumn(key2, bind2, sealColumn(key2, bind2, Buffer.alloc(0))).length).toBe(0);
  });

  it('any changed bit or binding fails; alg 1 row against an alg 2 header is a binding failure', () => {
    const ct = sealColumn(key2, bind2, Buffer.from('synthetic payload'));
    for (const i of [2, 5, 6, 17, 18, ct.length - 33, ct.length - 1]) {
      const bad = Buffer.from(ct);
      bad[i]! ^= 1;
      expect(code(() => openColumn(key2, { ...bind2, dekVersion: bad.readUInt32BE(2) }, bad))).toBe('auth-failed');
    }
    expect(code(() => openColumn(key2, { ...bind2, tenantId: '00000000-0000-4000-8000-000000000002' }, ct))).toBe('auth-failed');
    expect(code(() => openColumn(key2, { ...bind2, rowKey: '00000000-0000-4000-8000-0000000000ab' }, ct))).toBe('auth-failed');
    expect(code(() => openColumn(deriveKey(dek, sessionColumnInfo(S), 1), bind2, ct))).toBe('auth-failed');
    expect(code(() => openColumn(key2, bind, ct))).toBe('binding');
    const as1 = Buffer.from(ct);
    as1[1] = 1;
    expect(code(() => openColumn(key2, bind, as1))).toBe('auth-failed');
    expect(code(() => openColumn(key2, bind2, ct.subarray(0, 49)))).toBe('malformed');
  });

  it('frozen alg 2 vectors (KCV, derivations, ciphertexts) and their digest', () => {
    const v = COLUMN_CIPHER_KAT_SM;
    const k = createSecretKey(Buffer.from(v.dek, 'hex'));
    expect(keyCheckValue(k, 2).toString('hex')).toBe(v.kcv);
    expect(deriveKey(k, TENANT_COLUMN_INFO, 2).export().toString('hex')).toBe(v.derived.tenant);
    expect(deriveKey(k, sessionColumnInfo(v.sessionId), 2).export().toString('hex')).toBe(v.derived.session);
    expect(deriveKey(k, HANDLES_INFO, 2).export().toString('hex')).toBe(v.derived.handles);
    for (const c of v.ciphertexts) {
      const ck = deriveKey(k, c.info, 2);
      const b: ColumnBinding = { alg: 2, dekVersion: c.dekVersion, tenantId: v.tenantId, table: c.table, column: c.column, rowKey: c.rowKey };
      expect(sealColumnWithNonce(ck, b, Buffer.from(c.plaintextHex, 'hex'), Buffer.from(c.nonce, 'hex')).toString('hex')).toBe(c.ciphertext);
      expect(openColumn(ck, b, Buffer.from(c.ciphertext, 'hex')).toString('hex')).toBe(c.plaintextHex);
    }
    expect(createHash('sha256').update(JSON.stringify(COLUMN_CIPHER_KAT_SM)).digest('hex')).toBe(COLUMN_CIPHER_KAT_SM_DIGEST);
  });
});

describe('REQ-OPS-004 HKDF 派生与 KCV', () => {
  it('four distinct derivations; the DEK is never the cipher key; the KCV is 32 bytes', () => {
    const raw = randomBytes(32);
    const k = createSecretKey(raw);
    const outs = [KCV_INFO, TENANT_COLUMN_INFO, sessionColumnInfo(S), HANDLES_INFO].map((i) => deriveKey(k, i).export().toString('hex'));
    expect(new Set([...outs, raw.toString('hex')]).size).toBe(5);
    expect(keyCheckValue(k).length).toBe(32);
    expect(keyCheckValue(k).toString('hex')).toBe(outs[0]);
    expect(() => sessionColumnInfo(S.toUpperCase())).toThrow();
    expect(() => deriveKey(createSecretKey(randomBytes(16)), KCV_INFO)).toThrow();
  });
});

describe('REQ-OPS-004 已知答案向量冻结', () => {
  it('derivations, KCV and ciphertexts match the frozen vectors', () => {
    const v = COLUMN_CIPHER_KAT;
    const k = createSecretKey(Buffer.from(v.dek, 'hex'));
    expect(keyCheckValue(k).toString('hex')).toBe(v.kcv);
    expect(deriveKey(k, TENANT_COLUMN_INFO).export().toString('hex')).toBe(v.derived.tenant);
    expect(deriveKey(k, sessionColumnInfo(v.sessionId)).export().toString('hex')).toBe(v.derived.session);
    expect(deriveKey(k, HANDLES_INFO).export().toString('hex')).toBe(v.derived.handles);
    for (const c of v.ciphertexts) {
      const ck = deriveKey(k, c.info);
      const b: ColumnBinding = { alg: 1, dekVersion: c.dekVersion, tenantId: v.tenantId, table: c.table, column: c.column, rowKey: c.rowKey };
      expect(sealColumnWithNonce(ck, b, Buffer.from(c.plaintextHex, 'hex'), Buffer.from(c.nonce, 'hex')).toString('hex')).toBe(c.ciphertext);
      expect(openColumn(ck, b, Buffer.from(c.ciphertext, 'hex')).toString('hex')).toBe(c.plaintextHex);
    }
  });

  it('the vector file itself is frozen (any edit changes this digest)', () => {
    expect(createHash('sha256').update(JSON.stringify(COLUMN_CIPHER_KAT)).digest('hex')).toBe(COLUMN_CIPHER_KAT_DIGEST);
  });
});

const COLUMN_CIPHER_KAT_DIGEST = 'e1229cfbf1983dc9e4a9843a7b6f7f7f0603be2f96e4e2d98725388380eb413f';
const COLUMN_CIPHER_KAT_SM_DIGEST = '7193f77daea9207aedcdc9536e35df8aa56faab45702eae38c97a1a288e821d7';
