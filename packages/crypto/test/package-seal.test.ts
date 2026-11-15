import { describe, expect, it } from 'vitest';
import { openPackage, sealPackage } from '../src/index.ts';

const PASSWORD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

describe('REQ-AUD-003 取证包加密（规格 018 AC9）', () => {
  it('writes the fixed plaintext header and round-trips; the header is authenticated', () => {
    const plain = Buffer.from('{"t":"manifest"}\n{"t":"end","records":1}\n');
    const file = sealPackage(plain, PASSWORD);
    const header = JSON.parse(file.subarray(0, file.indexOf(0x0a)).toString()) as Record<string, unknown>;
    expect(Object.keys(header)).toEqual(['format', 'kdf', 'N', 'r', 'p', 'salt', 'cipher', 'iv']);
    expect(header).toMatchObject({ format: 'guling-forensic-package-v1', kdf: 'scrypt', N: 32768, r: 8, p: 1, cipher: 'aes-256-gcm' });
    expect(openPackage(file, PASSWORD).equals(plain)).toBe(true);
    // The plaintext never appears in the file.
    expect(file.includes(Buffer.from('manifest'))).toBe(false);
    expect(() => openPackage(file, 'BBCDEFGHIJKLMNOPQRSTUVWXYZ')).toThrow();
    const tampered = Buffer.from(file);
    tampered[5] = tampered[5]! ^ 1; // inside the header (AAD)
    expect(() => openPackage(tampered, PASSWORD)).toThrow();
    expect(() => openPackage(file.subarray(0, file.length - 1), PASSWORD)).toThrow();
  });

  it('refuses a password that is not 26 base32 characters', () => {
    for (const bad of ['short', 'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXY1']) expect(() => sealPackage(Buffer.from('x'), bad)).toThrow(/26 base32/);
  });
});
