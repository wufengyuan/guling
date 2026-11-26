// Spec 052: images in the composer (paste, drop, "+" → 添加图片) and in sent messages. Limits mirror the server:
// PNG / JPEG / WebP / GIF, ≤ 5 MB each, ≤ 5 per message.
import { Image } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client.ts';

export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const MAX_IMAGES = 5;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export interface PendingImage {
  key: string;
  name: string;
  mimeType: string;
  size: number;
  /** Object URL of the thumbnail (revoked on removal). */
  url: string;
  file: Blob;
}

/** Which of `files` may be added to `current` (type, size, count) and why the others were not (Chinese, for a notice). */
export function acceptImages(current: number, files: readonly { type: string; size: number; name?: string }[]): { accepted: number[]; problems: string[] } {
  const accepted: number[] = [];
  const problems = new Set<string>();
  files.forEach((f, i) => {
    if (!(IMAGE_TYPES as readonly string[]).includes(f.type)) problems.add('只支持 PNG、JPEG、WebP、GIF 图片');
    else if (f.size > MAX_IMAGE_BYTES) problems.add('每张图片不能超过 5 MB');
    else if (current + accepted.length >= MAX_IMAGES) problems.add(`每条消息最多 ${MAX_IMAGES} 张图片`);
    else accepted.push(i);
  });
  return { accepted, problems: [...problems] };
}

/** Image files of a clipboard or drop (`DataTransfer`), in order. */
export function imageFilesOf(data: DataTransfer | null): File[] {
  if (data === null) return [];
  const fromItems = [...(data.items ?? [])].filter((i) => i.kind === 'file' && i.type.startsWith('image/')).map((i) => i.getAsFile()).filter((f): f is File => f !== null);
  return fromItems.length > 0 ? fromItems : [...(data.files ?? [])].filter((f) => f.type.startsWith('image/'));
}

/** Canonical base64 of a blob (no data URI prefix). */
export async function base64Of(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

let counter = 0;
/** Pending images of one composer; `add` returns the problems of rejected files. */
export function usePendingImages() {
  const [images, setImages] = useState<PendingImage[]>([]);
  // The current list for event handlers (updated together with the state, never read during render).
  const live = useRef<PendingImage[]>([]);
  useEffect(() => () => live.current.forEach((i) => URL.revokeObjectURL(i.url)), []);
  const add = (files: readonly File[]): string[] => {
    const { accepted, problems } = acceptImages(live.current.length, files);
    const next = accepted.map((i): PendingImage => {
      const f = files[i]!;
      return { key: `img${++counter}`, name: f.name || '粘贴的图片', mimeType: f.type, size: f.size, url: URL.createObjectURL(f), file: f };
    });
    if (next.length > 0) {
      live.current = [...live.current, ...next];
      setImages(live.current);
    }
    return problems;
  };
  const remove = (key: string) => {
    const gone = live.current.find((i) => i.key === key);
    if (gone !== undefined) URL.revokeObjectURL(gone.url);
    live.current = live.current.filter((i) => i.key !== key);
    setImages(live.current);
  };
  const clear = () => {
    live.current.forEach((i) => URL.revokeObjectURL(i.url));
    live.current = [];
    setImages([]);
  };
  const payload = async () => Promise.all(live.current.map(async (i) => ({ mimeType: i.mimeType, data: await base64Of(i.file) })));
  return { images, add, remove, clear, payload };
}

const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** Thumbnails above the input, each with a × (DSH's pasted-image chip). */
export function ImageChips(props: { images: readonly PendingImage[]; onRemove(key: string): void; disabled?: boolean }) {
  if (props.images.length === 0) return null;
  return (
    <div className="gl-image-chips" data-testid="composer-images">
      {props.images.map((i) => (
        <div key={i.key} className="gl-image-chip" data-testid="composer-image" title={`${i.name} · ${size(i.size)}`}>
          <img src={i.url} alt={i.name} />
          <button type="button" className="gl-image-chip-x" aria-label="移除图片" data-testid="composer-image-remove" disabled={props.disabled} onClick={() => props.onRemove(i.key)}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

/** Images of a sent message (history); click to enlarge. */
export function PromptImages(props: { sessionId: string; images: readonly { id: string; mimeType: string; bytes: number }[] }) {
  return (
    <div className="gl-prompt-images" data-testid="prompt-images">
      <Image.PreviewGroup>
        {props.images.map((i) => (
          <Image key={i.id} src={api.imageUrl(props.sessionId, i.id)} alt="消息图片" width={120} height={90} style={{ objectFit: 'cover', borderRadius: 8 }} data-testid="prompt-image" />
        ))}
      </Image.PreviewGroup>
    </div>
  );
}
