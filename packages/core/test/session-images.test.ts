// Spec 052: message image checks (count, declared vs sniffed type, size, canonical base64).
import { describe, expect, it } from 'vitest';
import { MAX_IMAGE_BYTES, checkImages, sniffImageType } from '../src/index.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const b64 = (b: Buffer) => b.toString('base64');
const bad = (input: { mimeType: string; data: string }[]) => expect(() => checkImages(input)).toThrow(expect.objectContaining({ status: 400, publicCode: 'image-invalid' }));

describe('规格 052 图片核对', () => {
  it('sniffs PNG, JPEG, GIF and WebP by their magic numbers only', () => {
    expect(sniffImageType(PNG)).toBe('image/png');
    expect(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0]))).toBe('image/jpeg');
    expect(sniffImageType(Buffer.from('GIF89a....'))).toBe('image/gif');
    expect(sniffImageType(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]))).toBe('image/webp');
    expect(sniffImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeUndefined();
  });

  it('accepts up to 5 images ≤ 5 MiB whose content matches the declared type, with ids and SHA-256', () => {
    const out = checkImages([{ mimeType: 'image/png', data: b64(PNG) }]);
    expect(out).toEqual([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), mimeType: 'image/png', bytes: PNG, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(checkImages(Array.from({ length: 5 }, () => ({ mimeType: 'image/png', data: b64(PNG) })))).toHaveLength(5);
  });

  it('refuses too many, too large, mismatched, unsupported and non-canonical images', () => {
    bad(Array.from({ length: 6 }, () => ({ mimeType: 'image/png', data: b64(PNG) })));
    bad([{ mimeType: 'image/png', data: b64(Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)])) }]);
    bad([{ mimeType: 'image/gif', data: b64(PNG) }]);
    bad([{ mimeType: 'image/svg+xml', data: b64(Buffer.from('<svg/>')) }]);
    bad([{ mimeType: 'image/png', data: `${b64(PNG)}\n` }]);
    bad([{ mimeType: 'image/png', data: '' }]);
  });
});

describe('规格 052 图片列', () => {
  it('the image column is sealed with the session key and matches migration 0049 (34 .. 50 + 5 MiB), outside the backfill list', async () => {
    const { readFileSync } = await import('node:fs');
    const { SESSION_IMAGE_DATA, ENCRYPTED_COLUMNS } = await import('../src/index.ts');
    const sql = readFileSync(new URL('../../db/migrations/0049_session_images.sql', import.meta.url), 'utf8');
    expect(SESSION_IMAGE_DATA).toMatchObject({ table: 'session_images', column: 'data', encoding: 'bytes', scope: 'session', maxPlaintext: MAX_IMAGE_BYTES });
    expect(sql).toContain(`octet_length(data_enc) between 34 and ${SESSION_IMAGE_DATA.ciphertextMax}`);
    expect(ENCRYPTED_COLUMNS.some((c) => c.table === 'session_images')).toBe(false);
    expect(sql).toMatch(/enable row level security/);
  });
});
