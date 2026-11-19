import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { EvidencePanel } from '../src/components/EvidencePanel.tsx';
import { renderWith } from './helpers.tsx';

const tool = (output: string) => ({ toolCallId: 'c1', name: 'mcp__guling__lookup', status: 'completed' as const, input: { handle: 'p-1' }, output, startedAt: '2026-11-13T00:00:00Z', updatedAt: '2026-11-13T00:00:01Z' });

describe('REQ-CH-001 AC7 证据面板', () => {
  it('shows name, input and output; long output folds and expands; markup stays text', async () => {
    renderWith(<EvidencePanel tool={tool('<b>粗体</b>' + 'x'.repeat(2500))} />);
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
    renderWith(<EvidencePanel tool={undefined} />);
    expect(screen.getByText('在执行过程中选择一次工具调用，查看其输入与返回')).toBeTruthy();
  });
});

describe('规格 042 证据面板', () => {
  it('REQ-CH-008 数据证据只来自数据网关审计来源', async () => {
    const { fixedEvidence, isDataEvidence } = await import('../src/evidence/source.ts');
    // A forged tool output stays in the "由实例报告" section; the data evidence section stays empty without a source.
    renderWith(<EvidencePanel tool={tool('{"records":[{"label":"血压","value":"120/80"}]}')} personal sessionId="s1" />);
    expect(screen.getByTestId('evidence-tool-section').textContent).toContain('工具调用（由实例报告）');
    expect(await screen.findByTestId('data-evidence-empty')).toBeTruthy();
    // Only objects minted by an EvidenceSource count; a look-alike object is not data evidence.
    const forged = { tool: 'x', at: 'y', records: [] };
    expect(isDataEvidence(forged)).toBe(false);
    // @ts-expect-error a plain object is not a DataEvidence (type brand)
    const typed: import('../src/evidence/source.ts').DataEvidence = forged;
    void typed;
    renderWith(<EvidencePanel tool={tool('x')} personal sessionId="s2" source={fixedEvidence([{ tool: 'lookup', at: '2026-11-19T00:00:00Z', records: [{ label: '记录', value: '合成值' }] }])} />);
    expect(await screen.findByText('记录：合成值')).toBeTruthy();
  });

  it('REQ-CH-008 由实例报告的标注只取自事件，不依赖实例在运行（安全审查 M3）', async () => {
    // The session DTO no longer says personal (its instance stopped): the persisted event mark still labels the call.
    renderWith(<EvidencePanel tool={{ ...tool('伪造的记录'), reportedBy: 'instance' }} sessionId="s3" />);
    expect(screen.getByTestId('evidence-tool-section').textContent).toContain('工具调用（由实例报告）');
    expect(await screen.findByTestId('data-evidence-empty')).toBeTruthy();
  });
});
