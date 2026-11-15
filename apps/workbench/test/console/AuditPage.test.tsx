// Spec 018 AC7: the audit page's archive area and incremental / full verification.
import { screen, waitFor, within } from '@testing-library/react';
import { PointerEventsCheckLevel, userEvent as ue } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuditPage } from '../../src/console/AuditPage.tsx';
import { mockApi, renderWith } from '../helpers.tsx';
import { ARCHIVE, FINGERPRINT, KID, archive, checkpoint } from './archive-fixtures.ts';

const userEvent = ue.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
afterEach(() => vi.unstubAllGlobals());

const base = { 'GET /api/admin/members': { body: [] }, 'GET /api/admin/audit?limit=50': { body: [] } };
const openArchive = async () => userEvent.click(await screen.findByRole('tab', { name: '归档' }));

describe('REQ-AUD-003 规格 018 AC7 审计页归档区域', () => {
  it('shows status, breaks, fingerprints, the pending shortening and the lagging warning', async () => {
    mockApi({
      ...base,
      [ARCHIVE]: {
        body: archive({
          status: 'broken',
          lagging: true,
          lagDays: 5,
          breaks: [{ detectedAt: 3, auditSeq: 27, reason: 'hash-mismatch' }],
          retentionPending: { pendingDays: 200, purgeNotBefore: '2026-11-22T00:00:00Z' },
          checkpoints: [checkpoint(3, { status: 'broken', archived: false, anomalies: 2, signingDelaySeconds: 27 * 3600 }), checkpoint(2)],
        }),
      },
    });
    renderWith(<AuditPage />);
    // Lag and breaks are visible without opening the archive tab.
    expect((await screen.findByTestId('archive-lagging')).textContent).toContain('归档滞后');
    expect(screen.getByTestId('archive-lagging').textContent).toContain('5 天（阈值 3 天）');
    expect(screen.getByTestId('archive-breaks').textContent).toContain('检查点 #3 发现，审计序号 27：哈希不符');
    await openArchive();
    const status = await screen.findByTestId('archive-status');
    expect(status.textContent).toContain('存在断点');
    expect(status.textContent).toContain('#3（截止');
    expect(status.textContent).toContain('#2（截止');
    expect(screen.getByTestId('archive-fingerprints').textContent).toContain(`${KID}：${FINGERPRINT}`);
    expect(screen.getByText(/请与合规登记中的指纹核对/)).toBeTruthy();
    const pending = screen.getByTestId('retention-pending').textContent!;
    expect(pending).toContain('200 天');
    expect(pending).toContain('冷静期至');
    const table = within(screen.getByTestId('checkpoint-table'));
    const late = table.getByText('迟签').closest('tr')!;
    expect(late.textContent).toContain('30 · 333333333333…');
    expect(late.textContent).toContain('否');
    expect(late.textContent).toContain('27 小时');
    expect(table.getAllByText('迟签')).toHaveLength(1);
  });

  it('pages checkpoints with nextBefore ("加载更多")', async () => {
    const calls = mockApi({
      ...base,
      [ARCHIVE]: { body: archive({ checkpoints: [checkpoint(3), checkpoint(2)], nextBefore: 2 }) },
      'GET /api/admin/audit/archive?before=2&limit=20': { body: archive({ checkpoints: [checkpoint(1)], nextBefore: null }) },
    });
    renderWith(<AuditPage />);
    await openArchive();
    const table = await screen.findByTestId('checkpoint-table');
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(3)); // header + 2
    expect(screen.queryByTestId('archive-lagging')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(4));
    expect(calls.some((c) => c.key === 'GET /api/admin/audit/archive?before=2&limit=20')).toBe(true);
    expect(within(table).getAllByRole('row')[3]!.textContent).toMatch(/^1/);
    await waitFor(() => expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull());
  });

  it('shows the server message when the archive status cannot be read', async () => {
    mockApi({ ...base, [ARCHIVE]: { status: 403, body: { code: 'forbidden', message: '没有权限执行该操作' } } });
    renderWith(<AuditPage />);
    await openArchive();
    expect((await screen.findByTestId('archive-error')).textContent).toContain('没有权限执行该操作');
  });
});

describe('REQ-AUD-002 规格 018 AC7 增量与全量校验', () => {
  it('verifies incrementally by default and sends {mode:"full"} when chosen; shows the checkpoint, unsigned rows and the truncation hint', async () => {
    const calls = mockApi({
      ...base,
      [ARCHIVE]: { body: archive() },
      'POST /api/admin/audit/verify': (b) =>
        (b as { mode: string }).mode === 'full'
          ? { body: { ok: false, mode: 'full', seq: 3, reason: 'checkpoint-anchor', checkpoint: null, unsignedRows: 4, truncationHint: true } }
          : {
              body: {
                ok: true,
                mode: 'incremental',
                count: 12,
                head: 'c'.repeat(64),
                checkpoint: { seq: 3, cutoff: '2026-11-13T00:00:00Z', status: 'ok', signature: 'ok' },
                unsignedRows: 4,
                truncationHint: false,
              },
            },
    });
    renderWith(<AuditPage />);
    await userEvent.click(await screen.findByRole('button', { name: '校验审计链' }));
    const ok = (await screen.findByTestId('verify-result')).textContent!;
    expect(ok).toContain('审计链完整：12 条');
    expect(ok).toContain('增量校验');
    expect(ok).toContain('最新检查点 #3');
    expect(ok).toContain('签名有效');
    expect(ok).toContain('未签名 4 条');
    expect(screen.queryByTestId('truncation-hint')).toBeNull();

    await userEvent.click(screen.getByRole('radio', { name: '全量' }));
    await userEvent.click(screen.getByRole('button', { name: '校验审计链' }));
    await waitFor(() => expect(screen.getByTestId('verify-result').textContent).toContain('检查点锚定的链头已不在或被改写'));
    expect(screen.getByTestId('verify-result').textContent).toContain('全量复算');
    expect(screen.getByTestId('truncation-hint').textContent).toContain('链首可能被截断');
    expect(calls.filter((c) => c.key === 'POST /api/admin/audit/verify').map((c) => c.body)).toEqual([{ mode: 'incremental' }, { mode: 'full' }]);
  });

  it.each([
    ['checkpoint-signature', '检查点签名无效或正文与哈希不符'],
    ['checkpoint-link', '检查点序号或前序哈希断开'],
    ['checkpoint-broken', '最新检查点有未处置的断点'],
  ])('shows the checkpoint reason %s in Chinese', async (reason, text) => {
    mockApi({ ...base, [ARCHIVE]: { body: archive() }, 'POST /api/admin/audit/verify': { body: { ok: false, mode: 'incremental', seq: 2, reason } } });
    renderWith(<AuditPage />);
    await userEvent.click(await screen.findByRole('button', { name: '校验审计链' }));
    expect((await screen.findByTestId('verify-result')).textContent).toContain(`检查点校验未通过（${text}）`);
  });
});
