// Spec 052: images a member sends with a message — limits, content sniffing and the storage port. Image bytes are L3
// (a screenshot may show patient data): stored only encrypted (session column key), never logged or audited.
import { INTL } from '@guling/crypto';
import type { PromptImageType } from '@guling/kernel-port';
import { DomainError } from './errors.ts';

export const MAX_MESSAGE_IMAGES = 5;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_TYPES: readonly PromptImageType[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

/** An image as received (base64 from the API). */
export interface ImageInput {
  mimeType: string;
  data: string;
}
/** A checked image: its id, type, decoded bytes and SHA-256 (hex). */
export interface CheckedImage {
  id: string;
  mimeType: PromptImageType;
  bytes: Buffer;
  sha256: string;
}
/** What `user.message` events carry for each image (never the bytes). */
export interface ImageRef {
  id: string;
  mimeType: PromptImageType;
  bytes: number;
  sha256: string;
}

/** Storage of message images (tenant RLS, encrypted bytes). */
export interface SessionImageStore {
  put(tenantId: string, sessionId: string, images: readonly CheckedImage[]): Promise<void>;
  get(tenantId: string, sessionId: string, imageId: string): Promise<{ mimeType: PromptImageType; bytes: Buffer } | undefined>;
}

/** The type the bytes really are (magic numbers), or undefined. */
export function sniffImageType(b: Buffer): PromptImageType | undefined {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && (b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a')) return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return undefined;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Checks count, type (declared and sniffed must agree), size and canonical base64. Throws 400 `invalid` otherwise. */
export function checkImages(input: readonly ImageInput[]): CheckedImage[] {
  if (input.length > MAX_MESSAGE_IMAGES) throw new DomainError('invalid', `每条消息最多 ${MAX_MESSAGE_IMAGES} 张图片`, { publicCode: 'image-invalid' });
  return input.map((img, i) => {
    const n = i + 1;
    if (!(IMAGE_TYPES as readonly string[]).includes(img.mimeType)) throw new DomainError('invalid', `第 ${n} 张图片的格式不受支持（只支持 PNG、JPEG、WebP、GIF）`, { publicCode: 'image-invalid' });
    if (img.data.length === 0 || img.data.length % 4 !== 0 || !BASE64.test(img.data)) throw new DomainError('invalid', `第 ${n} 张图片的数据无效`, { publicCode: 'image-invalid' });
    if ((img.data.length / 4) * 3 > MAX_IMAGE_BYTES + 2) throw new DomainError('invalid', `第 ${n} 张图片超过 5 MB`, { publicCode: 'image-invalid' });
    const bytes = Buffer.from(img.data, 'base64');
    // Canonical base64 only (DSH refuses anything else too).
    if (bytes.toString('base64') !== img.data) throw new DomainError('invalid', `第 ${n} 张图片的数据无效`, { publicCode: 'image-invalid' });
    if (bytes.length > MAX_IMAGE_BYTES) throw new DomainError('invalid', `第 ${n} 张图片超过 5 MB`, { publicCode: 'image-invalid' });
    if (sniffImageType(bytes) !== img.mimeType) throw new DomainError('invalid', `第 ${n} 张图片的内容与格式不符`, { publicCode: 'image-invalid' });
    // SHA-256 (the intl suite's hash) whatever the deployment suite: an integrity value DSH and tools can recompute.
    return { id: globalThis.crypto.randomUUID(), mimeType: img.mimeType as PromptImageType, bytes, sha256: INTL.hash.hex(bytes) };
  });
}

export const imageRef = (i: CheckedImage): ImageRef => ({ id: i.id, mimeType: i.mimeType, bytes: i.bytes.length, sha256: i.sha256 });
