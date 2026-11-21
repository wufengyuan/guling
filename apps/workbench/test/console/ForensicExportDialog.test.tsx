// Spec 018 AC8: the forensic package export dialog. Synthetic case references only.
import { screen, waitFor } from '@testing-library/react';
import { PointerEventsCheckLevel, userEvent as ue } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { consoleAccess } from '../../src/api/admin.ts';
import ConsoleApp from '../../src/console/ConsoleApp.tsx';
import { AuditPage } from '../../src/console/AuditPage.tsx';
import { packageFileName } from '../../src/console/ForensicExportDialog.tsx';
import { me, renderWith } from '../helpers.tsx';
import { ARCHIVE, archive } from './archive-fixtures.ts';

const userEvent = ue.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
const as = (tenantRoles: string[], platformAdmin = false) => ({ ...me, member: { ...me.member, tenantRoles, platformAdmin }, spaces: [] });
const EXPORT = 'POST /api/admin/audit/forensic-packages';
const SHA = 'ab'.repeat(32);
const FILE = 'guling-forensic-demo-20261115T000000Z.glpkg';

interface Call {
  key: string;
  body: unknown;
}
let exportStatus = 200;
let calls: Call[] = [];
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** JSON routes as in `mockApi`, plus the binary export response. */
function stubFetch() {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const key = `${init.method ?? 'GET'} ${url}`;
      calls.push({ key, body: init.body === undefined ? undefined : JSON.parse(String(init.body)) });
      if (key === 'GET /api/admin/members') return json(200, []);
      if (key === 'GET /api/admin/audit?limit=50') return json(200, []);
      if (key === ARCHIVE) return json(200, archive());
      if (key === 'GET /api/break-glass?review=pending&limit=200') return json(200, []);
      if (key === EXPORT) {
        if (exportStatus === 413) return json(413, { code: 'package-too-large', message: 'x', traceId: 't' });
        if (exportStatus === 429) return json(429, { code: 'export-in-progress', message: 'x', traceId: 't' });
        if (exportStatus === 503) return json(503, { code: 'audit-unavailable', message: 'x', traceId: 't' });
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream', 'X-Guling-Package-Sha256': SHA, 'Content-Disposition': `attachment; filename="${FILE}"` },
        });
      }
      return json(404, { code: 'not-found', message: `未模拟：${key}` });
    }),
  );
}

const downloads: string[] = [];
const created = vi.fn(() => 'blob:guling-test');
const revoked = vi.fn();

beforeEach(() => {
  exportStatus = 200;
  downloads.length = 0;
  created.mockClear();
  revoked.mockClear();
  stubFetch();
  Object.defineProperty(URL, 'createObjectURL', { value: created, configurable: true, writable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: revoked, configurable: true, writable: true });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push(this.download);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '#');
});

const openDialog = async () => {
  await userEvent.click(await screen.findByRole('tab', { name: '归档' }));
  await userEvent.click(await screen.findByRole('button', { name: '导出取证包' }));
  return screen.findByRole('dialog');
};
const exportBody = () => calls.filter((c) => c.key === EXPORT).map((c) => c.body as Record<string, unknown>);

describe('REQ-AUD-003 规格 018 AC8 取证包导出', () => {
  it('generates the password with crypto.getRandomValues, sends it with the case reference, downloads and shows it once', async () => {
    const random = vi.spyOn(crypto, 'getRandomValues');
    renderWith(<AuditPage canExport />);
    await openDialog();
    expect(screen.queryByTestId('package-password')).toBeNull();
    expect(screen.getByText('填写案件或工单编号，不得填写姓名、病历号等个人信息')).toBeTruthy();
    await userEvent.type(screen.getByLabelText('案件编号'), 'CASE-2026/001');
    await userEvent.click(screen.getByRole('button', { name: '导出并下载' }));

    const shown = (await screen.findByTestId('package-password')).textContent!;
    expect(random).toHaveBeenCalled();
    const [sent] = exportBody();
    expect(sent).toEqual({ fromCheckpoint: 0, includeUnsignedTail: true, caseRef: 'CASE-2026/001', password: sent!.password });
    expect(sent!.password).toMatch(/^[A-Z2-7]{26}$/);
    expect(shown).toBe(sent!.password);
    const password = sent!.password as string;
    expect(screen.getAllByText(password)).toHaveLength(1);
    expect(screen.getByTestId('package-sha256').textContent).toBe(SHA);
    expect(screen.getByText('口令与包分开传递；口令不会再次显示')).toBeTruthy();
    // Downloaded under the server's name; the object URL is released.
    expect(downloads).toEqual([FILE]);
    expect(created).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(revoked).toHaveBeenCalledWith('blob:guling-test'));
    // Never in a URL or browser storage.
    expect(calls.some((c) => c.key.includes(password))).toBe(false);
    for (const store of [localStorage, sessionStorage]) for (let i = 0; i < store.length; i++) expect(store.getItem(store.key(i)!)).not.toContain(password);

    await userEvent.click(screen.getByRole('button', { name: '我已记下' }));
    await waitFor(() => expect(screen.queryByText(password)).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: '导出取证包' }));
    await screen.findByRole('dialog');
    expect(screen.queryByTestId('package-password')).toBeNull();
    expect(screen.queryByText(password)).toBeNull();
    expect((screen.getByLabelText('案件编号') as HTMLInputElement).value).toBe('');
  });

  it('maps the random bytes onto the base32 alphabet with byte & 31', async () => {
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(a: T): T => {
      const bytes = a as unknown as Uint8Array;
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 200) & 255;
      return a;
    });
    renderWith(<AuditPage canExport />);
    await openDialog();
    await userEvent.type(screen.getByLabelText('案件编号'), 'T-1');
    await userEvent.click(screen.getByRole('button', { name: '导出并下载' }));
    await screen.findByTestId('package-password');
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const expected = Array.from({ length: 26 }, (_, i) => alphabet[((i * 37 + 200) & 255) & 31]).join('');
    expect(exportBody()[0]!.password).toBe(expected);
  });

  it('sends toCheckpoint without the unsigned tail when an end checkpoint is given; rejects a case reference with personal text', async () => {
    renderWith(<AuditPage canExport />);
    await openDialog();
    await userEvent.type(screen.getByLabelText('案件编号'), '张三');
    await userEvent.click(screen.getByRole('button', { name: '导出并下载' }));
    expect(await screen.findByText(/只能使用字母、数字/)).toBeTruthy();
    expect(exportBody()).toEqual([]);
    await userEvent.clear(screen.getByLabelText('案件编号'));
    await userEvent.type(screen.getByLabelText('案件编号'), 'WO.42');
    await userEvent.type(screen.getByLabelText('终点检查点'), '2');
    await userEvent.click(screen.getByRole('button', { name: '导出并下载' }));
    await screen.findByTestId('package-password');
    const [sent] = exportBody();
    expect(sent).toMatchObject({ fromCheckpoint: 0, toCheckpoint: 2, caseRef: 'WO.42' });
    expect(sent).not.toHaveProperty('includeUnsignedTail');
  });

  it.each([
    [413, '包过大，请缩小检查点区间'],
    [429, '导出过于频繁或已有导出在进行，请稍后再试'],
    [503, '审计暂不可用，未导出'],
  ])('shows the message for %i and never a password', async (status, text) => {
    exportStatus = status;
    renderWith(<AuditPage canExport />);
    await openDialog();
    await userEvent.type(screen.getByLabelText('案件编号'), 'CASE-1');
    await userEvent.click(screen.getByRole('button', { name: '导出并下载' }));
    expect((await screen.findByTestId('export-error')).textContent).toContain(text);
    expect(screen.queryByTestId('package-password')).toBeNull();
    expect(downloads).toEqual([]);
  });

  it('accepts only a plain .glpkg file name from Content-Disposition', () => {
    expect(packageFileName(`attachment; filename="${FILE}"`)).toBe(FILE);
    expect(packageFileName(`attachment; filename*=UTF-8''${FILE}`)).toBe(FILE);
    expect(packageFileName('attachment; filename="../../etc/passwd"')).toBe('guling-forensic.glpkg');
    expect(packageFileName(null)).toBe('guling-forensic.glpkg');
  });
});

describe('REQ-AUD-003 规格 018 AC8 导出按钮只对审计员显示', () => {

  it('is exported only by an auditor who is neither tenant admin nor platform admin', () => {
    expect(consoleAccess(as(['auditor']) as never).exporter).toBe(true);
    expect(consoleAccess(as(['auditor', 'tenant_admin']) as never).exporter).toBe(false);
    expect(consoleAccess(as(['auditor'], true) as never).exporter).toBe(false);
    expect(consoleAccess(as([], true) as never).exporter).toBe(false);
    expect(consoleAccess(as(['tenant_admin']) as never).exporter).toBe(false);
    expect(consoleAccess(as([]) as never).exporter).toBe(false);
  });

  it('REQ-CH-009 consoleAccess：平台角色不隐含租户角色（规格 048）', () => {
    const platformOnly = consoleAccess(as([], true) as never);
    expect(platformOnly).not.toHaveProperty('admin');
    expect(platformOnly).toMatchObject({ tenantAdmin: false, platform: true, auditor: false, auditReader: true, any: true });
    // `any` holds for the platform role itself, not through audit.read.
    expect(consoleAccess(as(['auditor']) as never)).toMatchObject({ tenantAdmin: false, auditor: true, auditReader: true, any: true });
    expect(consoleAccess(as(['tenant_admin']) as never)).toMatchObject({ tenantAdmin: true, auditor: false, auditReader: false, any: true });
    expect(consoleAccess(as(['tenant_admin'], true) as never)).toMatchObject({ tenantAdmin: true, platform: true, auditor: false, auditReader: true, any: true });
    expect(consoleAccess(as([]) as never)).toMatchObject({ tenantAdmin: false, platform: false, auditor: false, auditReader: false, any: false });
  });

  it.each([
    ['auditor', ['auditor'], false, true],
    ['platform admin', [], true, false],
    ['tenant admin and auditor', ['tenant_admin', 'auditor'], false, false],
  ])('in the console: %s', async (_name, roles, platformAdmin, visible) => {
    history.replaceState(null, '', '#/console/audit');
    renderWith(<ConsoleApp me={as(roles as string[], platformAdmin as boolean) as never} />);
    await userEvent.click(await screen.findByRole('tab', { name: '归档' }));
    await screen.findByTestId('archive-status');
    expect(screen.queryByRole('button', { name: '导出取证包' }) !== null).toBe(visible);
  });
});
