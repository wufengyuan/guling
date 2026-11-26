// Spec 052: images in the composer — paste, limits, chips with ×, sending, and images in sent messages.
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/components/Conversation.tsx';
import { Landing } from '../src/shell/Landing.tsx';
import { MAX_IMAGE_BYTES, acceptImages, base64Of, imageFilesOf } from '../src/components/ComposerImages.tsx';
import type { SessionEvent } from '../src/events/types.ts';
import { SPACE, me, mockApi, renderWith, session } from './helpers.tsx';

const S = '55555555-5555-4555-8555-555555555555';
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
const png = (name = 'shot.png') => new File([PNG], name, { type: 'image/png' });
/** A clipboard / drop payload the way browsers expose it (items with getAsFile). */
const transfer = (files: File[]) => ({ items: files.map((f) => ({ kind: 'file', type: f.type, getAsFile: () => f })), files, types: ['Files'], getData: () => '' });
const view = (events: SessionEvent[] = []) => renderWith(<Conversation session={session({}) as never} events={events} selectedTool={undefined} onSelectTool={() => undefined} />);

beforeEach(() => {
  let n = 0;
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => `blob:test-${++n}`), revokeObjectURL: vi.fn() }));
});
afterEach(() => vi.unstubAllGlobals());

describe('规格 052 输入框图片：限制', () => {
  it('accepts PNG / JPEG / WebP / GIF up to 5 MB and 5 per message, and says why others were refused', () => {
    expect(acceptImages(0, [{ type: 'image/png', size: 10 }, { type: 'image/webp', size: MAX_IMAGE_BYTES }])).toEqual({ accepted: [0, 1], problems: [] });
    expect(acceptImages(0, [{ type: 'image/svg+xml', size: 10 }]).problems).toEqual(['只支持 PNG、JPEG、WebP、GIF 图片']);
    expect(acceptImages(0, [{ type: 'image/jpeg', size: MAX_IMAGE_BYTES + 1 }]).problems).toEqual(['每张图片不能超过 5 MB']);
    expect(acceptImages(4, [{ type: 'image/gif', size: 1 }, { type: 'image/gif', size: 1 }])).toEqual({ accepted: [0], problems: ['每条消息最多 5 张图片'] });
  });

  it('takes only image files from a clipboard or drop, and encodes canonical base64', async () => {
    const text = new File(['x'], 'a.txt', { type: 'text/plain' });
    expect(imageFilesOf(transfer([png(), text]) as unknown as DataTransfer)).toHaveLength(1);
    expect(imageFilesOf(null)).toEqual([]);
    expect(await base64Of(png())).toBe(btoa(String.fromCharCode(...PNG)));
  });
});

describe('规格 052 输入框图片：粘贴与发送', () => {
  it('pasting a screenshot shows a chip with ×; the message is sent with the image and the chips clear', async () => {
    const calls = mockApi({ [`POST /api/sessions/${S}/messages`]: { status: 202, body: { queued: 1 } } });
    view();
    const box = screen.getByRole('textbox');
    fireEvent.paste(box, { clipboardData: transfer([png()]) });
    expect(await screen.findAllByTestId('composer-image')).toHaveLength(1);
    await userEvent.type(box, '这张截图里是什么{Enter}');
    await waitFor(() => expect(calls.find((c) => c.key === `POST /api/sessions/${S}/messages`)?.body).toEqual({ text: '这张截图里是什么', images: [{ mimeType: 'image/png', data: btoa(String.fromCharCode(...PNG)) }] }));
    await waitFor(() => expect(screen.queryAllByTestId('composer-image')).toHaveLength(0));
  });

  it('× removes a chip; more than 5 images keeps 5; text paste is left alone; images alone send on Enter', async () => {
    const calls = mockApi({ [`POST /api/sessions/${S}/messages`]: { status: 202, body: { queued: 1 } } });
    view();
    const box = screen.getByRole('textbox');
    fireEvent.paste(box, { clipboardData: transfer(Array.from({ length: 6 }, (_, i) => png(`s${i}.png`))) });
    expect(await screen.findAllByTestId('composer-image')).toHaveLength(5);
    await userEvent.click(screen.getAllByTestId('composer-image-remove')[0]!);
    expect(screen.getAllByTestId('composer-image')).toHaveLength(4);
    fireEvent.paste(box, { clipboardData: { items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }], files: [], types: ['text/plain'], getData: () => 'plain text' } });
    expect(screen.getAllByTestId('composer-image')).toHaveLength(4);
    box.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect((calls.find((c) => c.key === `POST /api/sessions/${S}/messages`)?.body as { images?: unknown[] } | undefined)?.images).toHaveLength(4));
  });

  it('"+" → 添加图片 opens the file picker; dropped images become chips', async () => {
    mockApi({});
    view();
    const input = screen.getByTestId('composer-image-input') as HTMLInputElement;
    const click = vi.spyOn(input, 'click');
    await userEvent.click(screen.getByTestId('composer-plus'));
    await userEvent.click(await screen.findByText('添加图片'));
    expect(click).toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [png()] } });
    expect(await screen.findAllByTestId('composer-image')).toHaveLength(1);
    fireEvent.drop(screen.getByRole('textbox'), { dataTransfer: transfer([png('drop.png')]) });
    expect(await screen.findAllByTestId('composer-image')).toHaveLength(2);
  });

  it('sent messages show their images from the session image address (history after reload too)', () => {
    mockApi({});
    view([{ seq: 1, at: '2026-11-26T00:00:00Z', type: 'user.message', text: '看图', images: [{ id: '66666666-6666-4666-8666-666666666666', mimeType: 'image/png', bytes: 70, sha256: 'a'.repeat(64) }] } as SessionEvent]);
    const img = screen.getByTestId('prompt-images').querySelector('img')!;
    expect(img.getAttribute('src')).toBe(`/api/sessions/${S}/images/66666666-6666-4666-8666-666666666666`);
  });
});

describe('规格 052 新会话页的图片', () => {
  it('a screenshot pasted on the landing composer goes with the first message of the new session', async () => {
    const calls = mockApi({ 'GET /api/me/instances': { body: [] }, 'POST /api/sessions': { status: 201, body: session({}) }, [`POST /api/sessions/${S}/messages`]: { status: 202, body: { queued: 1 } } });
    const created: string[] = [];
    renderWith(<Landing me={me as never} spaceId={SPACE} now={Date.now()} onSpace={() => undefined} onCreated={(x) => void created.push(x.id)} onOptions={() => undefined} />);
    const box = screen.getByRole('textbox');
    fireEvent.paste(box, { clipboardData: transfer([png()]) });
    expect(await screen.findAllByTestId('composer-image')).toHaveLength(1);
    await userEvent.type(box, '按这个截图做一个插件{Enter}');
    await waitFor(() => expect(created).toEqual([S]));
    expect(calls.find((c) => c.key === `POST /api/sessions/${S}/messages`)?.body).toEqual({ text: '按这个截图做一个插件', images: [{ mimeType: 'image/png', data: btoa(String.fromCharCode(...PNG)) }] });
  });
});
