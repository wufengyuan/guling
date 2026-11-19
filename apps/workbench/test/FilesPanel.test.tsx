// Spec 042 AC13: the files panel lists the paths tool calls reported and offers the workspace export.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FilesPanel } from '../src/right/FilesPanel.tsx';

describe('规格 042 文件面板', () => {
  it('REQ-CH-008 文件面板列出工具报告的路径并可导出工作区', async () => {
    const onLocate = vi.fn();
    render(<FilesPanel files={[{ path: 'notes/a.md', toolCallId: 'c2' }, { path: 'b.txt', toolCallId: 'c1' }]} instanceId="pi-abc123" onLocate={onLocate} />);
    expect(screen.getAllByTestId('file-path').map((e) => e.textContent)).toEqual(['notes/a.md', 'b.txt']);
    expect(screen.getByTestId('reported')).toBeTruthy();
    await userEvent.click(screen.getByText('notes/a.md'));
    expect(onLocate).toHaveBeenCalledWith('c2');
    expect(screen.getByTestId('export-workspace').getAttribute('href')).toBe('/api/me/instances/pi-abc123/workspace/export');
  });
});
