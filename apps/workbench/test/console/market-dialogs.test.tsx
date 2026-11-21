// Spec 045 T007 (AC3, AC5, AC7, AC8): file viewer, withdraw / security withdraw, upload with the opaque fallback, promotion,
// opening the whole platform market. Synthetic inputs only.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileViewer } from '../../src/console/market/FileViewer.tsx';
import { PromoteDialog, UploadDialog, WithdrawDialog, tenantReviewerOptions } from '../../src/console/market/dialogs.tsx';
import { OpenAllDialog } from '../../src/console/market/PlatformOpenings.tsx';
import { mockApi, renderWith } from '../helpers.tsx';
import { ME, OTHER, PA, VID } from './market-fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const utf8 = (s: string) => b64(new TextEncoder().encode(s));
const member = (o: Record<string, unknown>) => ({ id: OTHER, login: 'x', displayName: '王管理员', tenantRoles: ['tenant_admin'], platformAdmin: false, status: 'active', ssoEnabled: false, ...o });

const confirm = () => screen.getByTestId('withdraw-confirm') as HTMLButtonElement;
const promoteOk = () => screen.getByTestId('promote-confirm') as HTMLButtonElement;
const openAllOk = () => screen.getByTestId('open-all-confirm') as HTMLButtonElement;

describe('AC5 文件查看器', () => {
  it('REQ-PLG-004 文件查看器只按纯文本显示并转义不可见字符，敏感文件不显示内容', () => {
    const text = '<script>alert(1)</script>\n# 标题 **粗体**\nconst a = 1;‮ // 注​释\u{E0041}\n';
    const r = render(<FileViewer path="index.js" sha256={'ab'.repeat(32)} file={{ sensitive: false, base64: utf8(text) }} />);
    const v = screen.getByTestId('file-viewer');
    expect(v.querySelector('script')).toBeNull();
    expect(v.querySelector('h1, strong')).toBeNull();
    expect(v.textContent).toContain('<script>alert(1)</script>');
    expect(v.textContent).toContain('\\u{202e}');
    expect(v.textContent).toContain('\\u{200b}');
    expect(v.textContent).toContain('\\u{e0041}');
    expect(v.textContent).not.toMatch(/‮|​/);
    expect(screen.getAllByTestId('file-line').length).toBe(4);
    r.unmount();
    // Not UTF-8: shown as binary with size and hash; sensitive: no content at all.
    const bin = render(<FileViewer path="x.bin" sha256={'cd'.repeat(32)} file={{ sensitive: false, base64: b64(new Uint8Array([0xff, 0xfe, 0x80, 0x00])) }} />);
    expect(screen.getByTestId('file-binary').textContent).toContain('二进制文件（4 字节，杂凑 cdcdcdcdcdcd');
    bin.unmount();
    render(<FileViewer path="data/sample.txt" sha256={'ef'.repeat(32)} file={{ sensitive: true, base64: null }} />);
    expect(screen.getByTestId('file-sensitive').textContent).toBe('该文件含敏感数据命中，不显示内容');
  });
});

describe('AC7 撤回', () => {
  it('REQ-PLG-004 安全撤回须二次确认并必填原因', async () => {
    const calls = mockApi({ [`POST /api/admin/market/versions/${VID}/withdraw`]: { status: 204 } });
    renderWith(<WithdrawDialog open source="tenant" versionId={VID} onClose={() => undefined} onDone={() => undefined} />);
    expect(confirm().disabled).toBe(true);
    await userEvent.type(screen.getByLabelText('撤回原因'), '合成原因');
    expect(confirm().disabled).toBe(false);
    await userEvent.click(screen.getByText('安全撤回'));
    expect(confirm().disabled).toBe(true);
    expect(screen.getByText(/5 分钟内停止/)).toBeTruthy();
    expect(screen.getByText('同时会向平台登记撤回请求。')).toBeTruthy();
    await userEvent.click(screen.getByTestId('withdraw-ack'));
    expect(confirm().disabled).toBe(false);
    await userEvent.click(confirm());
    await waitFor(() => expect(calls.find((c) => c.key === `POST /api/admin/market/versions/${VID}/withdraw`)?.body).toEqual({ reason: '合成原因', security: true }));
  });
});

describe('AC8 上传、兜底与晋升', () => {
  it('REQ-CH-009 没有其他租户管理员时上传只能选择平台兜底审核', async () => {
    // The option builder: other active tenant admins, else only the opaque fallback; never a platform admin.
    expect(tenantReviewerOptions([member({ id: ME }), member({ id: PA, platformAdmin: true, tenantRoles: [], displayName: '平台管理员甲' })] as never, [ME])).toEqual([{ value: 'platform-fallback', label: '平台审核（兜底）' }]);
    expect(tenantReviewerOptions([member({}), member({ id: 'z', status: 'disabled' })] as never, [ME])).toEqual([{ value: OTHER, label: '王管理员' }]);
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === '/api/admin/members') return new Response(JSON.stringify([member({ id: ME, displayName: '本人' }), member({ id: PA, platformAdmin: true, tenantRoles: [], displayName: '平台管理员甲' })]), { status: 200 });
      if (url.startsWith('/api/admin/market/entries/') && init.method === 'POST') return new Response(JSON.stringify({ versionId: VID }), { status: 201 });
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const onUploaded = vi.fn();
    renderWith(<UploadDialog open entries={[{ entryId: '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e', packageName: '@guling-e2e/console-demo', title: '控制台演示（合成）' }]} selfId={ME} onClose={() => undefined} onUploaded={onUploaded} />);
    await userEvent.click(within(screen.getByTestId('upload-entry')).getByRole('combobox'));
    await userEvent.click(await screen.findByText('控制台演示（合成）（@guling-e2e/console-demo）'));
    await userEvent.click(within(await screen.findByTestId('reviewer-select')).getByRole('combobox'));
    await waitFor(() => expect(document.querySelectorAll('.ant-select-dropdown').length).toBeGreaterThan(1));
    const dropdown = [...document.querySelectorAll('.ant-select-dropdown')].at(-1)!;
    expect([...dropdown.querySelectorAll('.ant-select-item-option-content')].map((o) => o.textContent)).toEqual(['平台审核（兜底）']);
    expect(document.body.textContent).not.toContain('平台管理员甲');
    expect(document.body.textContent).not.toContain(PA);
    await userEvent.click(screen.getAllByText('平台审核（兜底）').at(-1)!);
    const file = new File([new Uint8Array([1, 2, 3])], 'console-demo.tar');
    const input = document.querySelector('input[type=file]') as HTMLInputElement;
    await userEvent.upload(input, file);
    await userEvent.click(screen.getByTestId('upload-confirm'));
    await waitFor(() => expect(onUploaded).toHaveBeenCalledWith(VID));
    const post = fetchMock.mock.calls.find(([u, i]) => String(u).startsWith('/api/admin/market/entries/') && (i as RequestInit)?.method === 'POST')!;
    expect(String(post[0])).toContain('reviewerId=platform-fallback');
  });

  it('REQ-PLG-004 晋升须勾选同意并选择署名', async () => {
    const calls = mockApi({ [`POST /api/admin/market/versions/${VID}/promote`]: { status: 201, body: { platformVersionId: VID } } });
    renderWith(<PromoteDialog open versionId={VID} onClose={() => undefined} onDone={() => undefined} />);
    expect(promoteOk().disabled).toBe(true);
    await userEvent.click(screen.getByText('署名本单位'));
    expect(promoteOk().disabled).toBe(true);
    await userEvent.click(screen.getByTestId('promote-consent'));
    expect(promoteOk().disabled).toBe(false);
    await userEvent.click(promoteOk());
    await waitFor(() => expect(calls.find((c) => c.key === `POST /api/admin/market/versions/${VID}/promote`)?.body).toEqual({ consent: true, attribution: 'tenant' }));
  });
});

describe('AC3 平台市场开放', () => {
  it('REQ-PLG-002 开放整个平台市场须勾选并确认且显示因冲突跳过的条目', async () => {
    const calls = mockApi({ 'POST /api/admin/market/platform-openings': { status: 201, body: { openingId: VID, skipped: [{ entryId: 'e1', conflicts: ['@x/y@1.0.0'] }] } } });
    const onDone = vi.fn();
    renderWith(<OpenAllDialog open onClose={() => undefined} onDone={onDone} />);
    expect(screen.getByText('之后平台市场新发布的条目对本单位全部成员可见，可被安装。')).toBeTruthy();
    expect(openAllOk().disabled).toBe(true);
    await userEvent.click(screen.getByTestId('open-all-ack'));
    await userEvent.click(openAllOk());
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /api/admin/market/platform-openings')?.body).toEqual({ all: true, confirm: true }));
    expect(onDone).toHaveBeenCalledWith([{ entryId: 'e1', conflicts: ['@x/y@1.0.0'] }]);
  });
});
