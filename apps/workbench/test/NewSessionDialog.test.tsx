import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewSessionDialog } from '../src/components/NewSessionDialog.tsx';
import { SPACE, mockApi, session } from './helpers.tsx';

afterEach(() => vi.unstubAllGlobals());

describe('REQ-CH-001 AC4 新建会话', () => {
  it('defaults to clinical, sends no preset, and returns the created session', async () => {
    const calls = mockApi({ 'POST /api/sessions': { status: 201, body: session() } });
    const onCreated = vi.fn();
    render(<NewSessionDialog open spaceId={SPACE} onCreated={onCreated} onCancel={() => undefined} />);
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    expect(calls[0]!.body).toEqual({ spaceId: SPACE, purpose: 'clinical' });
    expect(onCreated).toHaveBeenCalled();
  });

  it('shows the server message when creation fails (503)', async () => {
    mockApi({ 'POST /api/sessions': { status: 503, body: { code: 'unavailable', message: '内核运行时暂不可用，请稍后再试' } } });
    render(<NewSessionDialog open spaceId={SPACE} onCreated={() => undefined} onCancel={() => undefined} />);
    await userEvent.click(screen.getByText('质控审计'));
    await userEvent.click(screen.getByRole('button', { name: /创\s*建/ }));
    expect(await screen.findByText('内核运行时暂不可用，请稍后再试')).toBeTruthy();
  });
});
