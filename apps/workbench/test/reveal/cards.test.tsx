// Spec 023 AC11 / AC17 (REQ-APR-001, REQ-DP-004): handle markers, click-to-reveal in a session, write to-dos revealed
// automatically (once per 10 minutes), the attestation when anything cannot be shown, kernel permission cards click-only.
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalCard, ApprovalList } from '../../src/components/ApprovalList.tsx';
import { HandleText, splitHandles } from '../../src/components/HandleText.tsx';
import { RevealProvider } from '../../src/reveal/context.tsx';
import { approval, mockApi, session } from '../helpers.tsx';

afterEach(() => vi.unstubAllGlobals());
const S = '55555555-5555-4555-8555-555555555555';
const H1 = `h_${'a'.repeat(20)}`;
const H2 = `h_${'b'.repeat(20)}`;
const revealedBody = (h: string, value: string, param?: string) => ({ results: [{ ...(param ? { param } : {}), handle: h, status: 'revealed', entityType: 'patient', value }], hideAfterSeconds: 120 });

describe('REQ-DP-004 句柄标记（规格 023 AC11）', () => {
  it('REQ-DP-004 句柄标记：切分边界、类型名、research 与 qc_audit 无显示按钮', async () => {
    expect(splitHandles(`见${H1}，x${H2}y 与 ${H2}_1`).filter((p) => p.handle).map((p) => p.text)).toEqual([H1]);
    const calls = mockApi({ [`POST /api/sessions/${S}/handle-reveals`]: { body: revealedBody(H1, 'SYN00000001') } });
    const first = render(
      <RevealProvider sessionId={S} purpose="clinical">
        <HandleText text={`患者 ${H1} 与 ${H2}`} />
      </RevealProvider>,
    );
    expect(screen.getAllByTestId('handle')).toHaveLength(2);
    expect(screen.getByTestId('reveal-all')).toBeTruthy();
    await userEvent.click(screen.getAllByTestId('reveal-one')[0]!);
    expect(calls[0]).toEqual({ key: `POST /api/sessions/${S}/handle-reveals`, body: { handles: [H1] } });
    expect((await screen.findByTestId('revealed')).textContent).toContain('患者 SYN00000001');
    expect(screen.getByTestId('revealed').textContent).toMatch(/已显示 · 剩余 0[12]:\d\d/);
    await userEvent.click(screen.getByRole('button', { name: '隐藏' }));
    expect(screen.queryByTestId('revealed')).toBeNull();
    first.unmount();
    for (const purpose of ['research', 'qc_audit']) {
      const { unmount } = render(
        <RevealProvider sessionId={S} purpose={purpose}>
          <HandleText text={`患者 ${H1}`} />
        </RevealProvider>,
      );
      expect(screen.queryByTestId('reveal-one')).toBeNull();
      expect(screen.getByTestId('handle').getAttribute('title')).toBe('该用途不显示真实标识');
      unmount();
    }
  });

  it('REQ-DP-004 withheld handles keep the marker with the reason; a page hidden clears shown values', async () => {
    mockApi({ [`POST /api/sessions/${S}/handle-reveals`]: (b) => ((b as { handles: string[] }).handles[0] === H1 ? { body: revealedBody(H1, 'SYN00000001') } : { body: { results: [{ handle: H2, status: 'withheld', reason: 'not-permitted' }], hideAfterSeconds: 120 } }) });
    render(
      <RevealProvider sessionId={S} purpose="clinical">
        <HandleText text={`${H1} ${H2}`} />
      </RevealProvider>,
    );
    const [one, two] = screen.getAllByTestId('reveal-one');
    await userEvent.click(two!);
    await waitFor(() => expect(screen.getAllByTestId('handle')[1]!.getAttribute('title')).toBe('你当前的权限不能查看该对象的真实标识'));
    await userEvent.click(one!);
    await screen.findByTestId('revealed');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(screen.queryByTestId('revealed')).toBeNull());
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });
});

describe('REQ-APR-001 写操作待办（规格 023 AC4 / AC11）', () => {
  it('REQ-APR-001 写操作待办：clinical 自动显示且不重复请求、qc_audit 不请求、withheld 或失败时须勾选核实才可同意、同意请求带 attestation', async () => {
    const W = '78787878-7878-4787-8787-787878787878';
    let reveals = 0;
    const calls = mockApi({
      [`POST /api/approvals/${W}/handle-reveals`]: () => (reveals++, { body: revealedBody(H1, 'SYN00000009', 'patient') }),
      [`POST /api/approvals/${W}/decision`]: { body: approval({ id: W, kind: 'write', status: 'approved' }) },
    });
    const w = approval({ id: W, kind: 'write', question: `工具：医嘱\n参数：{"patient":"${H1}"}` });
    const { rerender } = render(<ApprovalList approvals={[w] as never} sessions={[session({ purpose: 'clinical' })] as never} onChanged={() => undefined} />);
    expect((await screen.findByTestId('todo-involved')).textContent).toContain('SYN00000009');
    rerender(<ApprovalList approvals={[{ ...w }] as never} sessions={[session({ purpose: 'clinical' })] as never} onChanged={() => undefined} />);
    expect(reveals).toBe(1); // refreshes do not repeat the request
    expect(screen.queryByTestId('todo-verify')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '同意执行' }));
    await waitFor(() => expect(calls.find((c) => c.key.endsWith('/decision'))?.body).toEqual({ action: 'approve' }));

    // qc_audit: no request; the warning and the checkbox gate approval; approving sends the attestation.
    const Q = '79797979-7979-4797-8797-797979797979';
    const qc = mockApi({ [`POST /api/approvals/${Q}/decision`]: { body: approval({ id: Q, kind: 'write', status: 'approved' }) } });
    render(<ApprovalList approvals={[approval({ id: Q, kind: 'write', question: `参数：{"patient":"${H2}"}` })] as never} sessions={[session({ purpose: 'qc_audit' })] as never} onChanged={() => undefined} />);
    expect(qc.some((c) => c.key.includes('handle-reveals'))).toBe(false);
    const verify = screen.getAllByTestId('todo-verify').at(-1)!;
    expect(verify.textContent).toContain('请到业务系统核实后再批准');
    const approve = screen.getAllByRole('button', { name: '同意执行' }).at(-1)!;
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getAllByRole('checkbox').at(-1)!);
    await userEvent.click(approve);
    await waitFor(() => expect(qc.find((c) => c.key.endsWith('/decision'))?.body).toEqual({ action: 'approve', attestation: 'verified-in-source-system' }));
  });

  it('REQ-APR-001 a failed reveal (429 / 503) requires the attestation too', async () => {
    const F = '7a7a7a7a-7a7a-47a7-87a7-7a7a7a7a7a7a';
    mockApi({ [`POST /api/approvals/${F}/handle-reveals`]: { status: 503, body: { code: 'unavailable', message: '服务暂不可用' } } });
    render(<ApprovalCard a={approval({ id: F, kind: 'write', question: `{"patient":"${H1}"}` }) as never} now={Date.now()} onDone={() => undefined} purpose="clinical" />);
    expect(await screen.findByTestId('todo-verify')).toBeTruthy();
  });
});

describe('REQ-DP-004 工作台位置（规格 023 AC17）', () => {
  it('REQ-DP-004 写操作待办自动显示、内核权限卡片只可点击显示', async () => {
    const K = '7b7b7b7b-7b7b-47b7-87b7-7b7b7b7b7b7b';
    const calls = mockApi({ [`POST /api/sessions/${S}/handle-reveals`]: { body: revealedBody(H1, 'SYN00000003') } });
    render(
      <RevealProvider sessionId={S} purpose="clinical">
        <ApprovalCard a={approval({ id: K, kind: 'kernel-permission', title: 'bash', toolName: 'bash', reportedBy: 'instance', question: `command: cat ${H1}（合成）` }) as never} now={Date.now()} onDone={() => undefined} purpose="clinical" />
      </RevealProvider>,
    );
    expect(calls).toEqual([]); // never automatic for a kernel permission card
    expect(screen.queryByTestId('todo-verify')).toBeNull();
    await userEvent.click(screen.getByTestId('reveal-one'));
    expect(calls[0]!.key).toBe(`POST /api/sessions/${S}/handle-reveals`);
    expect((await screen.findByTestId('revealed')).textContent).toContain('SYN00000003');
  });
});

describe('REQ-APR-001 待办显示不依赖问题文本（规格 023 安全审查 M2、L4、L7）', () => {
  it('REQ-APR-001 参数被截断、句柄不在问题文本中时仍自动显示，显示不出即须勾选核实', async () => {
    const W = '7c7c7c7c-7c7c-47c7-87c7-7c7c7c7c7c7c';
    let body: unknown = revealedBody(H1, 'SYN00000021', 'patient');
    const calls = mockApi({ [`POST /api/approvals/${W}/handle-reveals`]: () => ({ body }) });
    const truncated = approval({ id: W, kind: 'write', question: '工具：医嘱草稿\n参数：{"note":"很长的备注……（已截断）' });
    const { unmount } = render(<ApprovalCard a={truncated as never} now={Date.now()} onDone={() => undefined} purpose="clinical" />);
    expect((await screen.findByTestId('todo-involved')).textContent).toContain('SYN00000021');
    expect(calls.filter((c) => c.key.endsWith('/handle-reveals'))).toHaveLength(1);
    expect(screen.queryByTestId('todo-verify')).toBeNull();
    unmount();
    // Nothing to reveal (empty result): the approver must attest.
    const E = '7d7d7d7d-7d7d-47d7-87d7-7d7d7d7d7d7d';
    mockApi({ [`POST /api/approvals/${E}/handle-reveals`]: () => ({ body }) });
    body = { results: [], hideAfterSeconds: 120 };
    render(<ApprovalCard a={approval({ id: E, kind: 'write', question: '参数：{}' }) as never} now={Date.now()} onDone={() => undefined} purpose="clinical" />);
    expect(await screen.findByTestId('todo-verify')).toBeTruthy();
    expect((screen.getByRole('button', { name: '同意执行' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('REQ-DP-004 待办卡片显示的值与 ask_user 回答同样在发送前替换回句柄', async () => {
    const W = '7e7e7e7e-7e7e-47e7-87e7-7e7e7e7e7e7e';
    const Q = '7f7f7f7f-7f7f-47f7-87f7-7f7f7f7f7f7f';
    const calls = mockApi({
      [`POST /api/approvals/${W}/handle-reveals`]: { body: revealedBody(H1, 'SYN00000031', 'patient') },
      [`POST /api/approvals/${Q}/decision`]: { body: approval({ id: Q, status: 'answered' }) },
    });
    render(
      <RevealProvider sessionId={S} purpose="clinical">
        <ApprovalCard a={approval({ id: W, sessionId: S, kind: 'write', question: '参数' }) as never} now={Date.now()} onDone={() => undefined} purpose="clinical" />
        <ApprovalCard a={approval({ id: Q, sessionId: S, options: [] }) as never} now={Date.now()} onDone={() => undefined} purpose="clinical" />
      </RevealProvider>,
    );
    await screen.findByTestId('todo-involved');
    await userEvent.type(screen.getByPlaceholderText('输入答复（1–2000 字）'), '病历号 SYN00000031 已核对');
    await userEvent.click(screen.getByRole('button', { name: '提交答复' }));
    await waitFor(() => expect(calls.find((c) => c.key === `POST /api/approvals/${Q}/decision`)?.body).toEqual({ action: 'answer', text: `病历号 ${H1} 已核对` }));
  });

  it('REQ-DP-004 待办问题文本按待办自己的会话与用途渲染', () => {
    const OTHER = '58585858-5858-4585-8585-585858585858';
    mockApi({});
    render(
      <RevealProvider sessionId={S} purpose="clinical">
        <ApprovalCard a={approval({ sessionId: OTHER, question: `请确认 ${H1}` }) as never} now={Date.now()} onDone={() => undefined} purpose="research" />
      </RevealProvider>,
    );
    // The open session offers reveal, but this to-do belongs to a research session: no button.
    expect(screen.queryByTestId('reveal-one')).toBeNull();
    expect(screen.getByTestId('handle').getAttribute('title')).toBe('该用途不显示真实标识');
  });
});
