// Spec 021 AC3: SM3 / SM4 national-standard examples and OpenSSL command-line cross vectors (commands in comments).
import { describe, expect, it } from 'vitest';
import { hkdfSm3, hmacSm3, pbkdf2Sm3, sm3Hex, sm4Ctr, sm4EncryptBlocks } from '../src/sm-primitives.ts';

const K = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');

describe('NFR-CMP-001 SM3 / SM4 国标向量与 OpenSSL 交叉向量', () => {
  it('SM3: GB/T 32905-2016 examples 1 and 2', () => {
    expect(sm3Hex('abc')).toBe('66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0');
    expect(sm3Hex('abcd'.repeat(16))).toBe('debe9ff92275b8a138604889c18e5a4d6fdb70e5387e5765293dcba39c0c5732');
  });

  it('SM4: GB/T 32907-2016 example 1 and the 1,000,000-iteration example 2', () => {
    const key = Buffer.from('0123456789abcdeffedcba9876543210', 'hex');
    expect(sm4EncryptBlocks(key, key).toString('hex')).toBe('681edf34d206965e86b3e94f536e4246');
    expect(sm4EncryptBlocks(key, key, 1_000_000).toString('hex')).toBe('595298c7c6fd271f0402f804c33d3f66');
  });

  it('HMAC-SM3, HKDF-SM3, PBKDF2-SM3, SM4-CTR: OpenSSL 3.5 cross vectors', () => {
    // printf 'synthetic message for hmac-sm3' | openssl mac -digest SM3 -macopt hexkey:<K> HMAC
    expect(hmacSm3(K, 'synthetic message for hmac-sm3').toString('hex')).toBe('b8ff70b8a82d4fdeffebf50f0f038d3b399ad2daab0e949a3088272e22c5139d');
    // openssl kdf -keylen 48 -kdfopt digest:SM3 -kdfopt hexkey:<K> -kdfopt hexsalt:<32 zero bytes> -kdfopt info:guling-sm4ctr-hmacsm3-v1 HKDF
    expect(hkdfSm3(K, Buffer.alloc(32), 'guling-sm4ctr-hmacsm3-v1', 48).toString('hex')).toBe(
      'c1c25bfbf0518e596abe2ec872cba4e52688c2992f0244164650420f00c9d1bd4b51505ea2806f9cc1d94eb7c610d48d',
    );
    // openssl kdf -keylen 32 -kdfopt digest:SM3 -kdfopt pass:synthetic-password -kdfopt salt:synthetic-salt -kdfopt iter:1000 PBKDF2
    expect(pbkdf2Sm3('synthetic-password', 'synthetic-salt', 1000, 32).toString('hex')).toBe('1cfd7e07cdc230470013a85a46c4304bb05b0806f69abcb05867998b0faa64c2');
    // printf 'synthetic plaintext for sm4-ctr, 41 bytes' | openssl enc -sm4-ctr -K 0123456789abcdeffedcba9876543210 -iv 000102030405060708090a0b00000001
    const ct = sm4Ctr(Buffer.from('0123456789abcdeffedcba9876543210', 'hex'), Buffer.from('000102030405060708090a0b00000001', 'hex'), Buffer.from('synthetic plaintext for sm4-ctr, 41 bytes'));
    expect(ct.toString('hex')).toBe('d2d6478710d19c993f0a95fad8fe3d8230596cb1d7dedb3f17edb786b8281479a8cd188d2228cada35');
  });
});
