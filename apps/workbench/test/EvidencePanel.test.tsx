import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { EvidencePanel } from '../src/components/EvidencePanel.tsx';

const tool = (output: string) => ({ toolCallId: 'c1', name: 'mcp__guling__lookup', status: 'completed' as const, input: { handle: 'p-1' }, output, startedAt: '2026-11-13T00:00:00Z', updatedAt: '2026-11-13T00:00:01Z' });

describe('REQ-CH-001 AC7 证据面板', () => {
  it('shows name, input and output; long output folds and expands; markup stays text', async () => {
    render(<EvidencePanel tool={tool('<b>粗体</b>' + 'x'.repeat(2500))} />);
    expect(screen.getByText('mcp__guling__lookup')).toBeTruthy();
    expect(screen.getByText(/"handle": "p-1"/)).toBeTruthy();
    const out = screen.getByTestId('evidence-output');
    expect(out.textContent!.length).toBeLessThan(2100);
    expect(out.textContent).toContain('<b>粗体</b>');
    expect(document.querySelector('[data-testid="evidence-output"] b')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '展开全文' }));
    expect(screen.getByTestId('evidence-output').textContent!.length).toBe(2500 + '<b>粗体</b>'.length);
  });

  it('asks to pick a tool call when nothing is selected', () => {
    render(<EvidencePanel tool={undefined} />);
    expect(screen.getByText('在执行过程中选择一次工具调用，查看其输入与返回')).toBeTruthy();
  });
});
