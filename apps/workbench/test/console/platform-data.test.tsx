// Spec 045 T008–T011: platform area (package decisions, allowlist, fallback list), installs page, data plugin detail and
// data sources, personal instances and quotas, audit categories. Synthetic fixtures only.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InstancesPage, perMember } from '../../src/console/InstancesPage.tsx';
import { AuditPage, CATEGORY_OPTIONS } from '../../src/console/AuditPage.tsx';
import { DataSourcesPage, registerErrorText } from '../../src/console/data/DataSourcesPage.tsx';
import { ConfirmToolForm, DataPluginDetail } from '../../src/console/data/DataPluginDetail.tsx';
import { SpaceDataPlugins } from '../../src/console/data/SpaceDataPlugins.tsx';
import { roleModeOf, roleSetOf, tighteningOptions } from '../../src/console/data/tightening.ts';
import { InstallsPage } from '../../src/console/installs/InstallsPage.tsx';
import { DecisionForm, PackageDecisionsPage } from '../../src/console/platform/PackageDecisionsPage.tsx';
import { AllowlistPage } from '../../src/console/platform/pages.tsx';
import { ApiError } from '../../src/api/client.ts';
import { SPACE, me, mockApi, renderWith } from '../helpers.tsx';
import { INT, ME, OTHER, VID } from './market-fixtures.ts';
import { ARCHIVE, archive } from './archive-fixtures.ts';

afterEach(() => vi.unstubAllGlobals());
const asMe = { ...me, member: { ...me.member, id: ME, platformAdmin: true } };
const T = '11111111-1111-4111-8111-111111111111';

const decisionOk = () => screen.getByTestId('decision-submit') as HTMLButtonElement;

const d = (o: Record<string, unknown>) => ({ id: VID, kind: 'vuln-acceptance', name: 'p', version: '1.0.0', integrity: INT('p'), detail: { id: 'CVE-2099-1', severity: 'CRITICAL' }, reason: '合成', compensatingControl: '合成', severity: 'CRITICAL', expiresAt: '2099-01-01T00:00:00Z', decidedBy: ME, decidedAt: '2026-11-21T00:00:00Z', secondApprover: null, secondApprovedAt: null, revokedAt: null, status: 'awaiting-confirmation', ...o });
const installRow = (o: Record<string, unknown>) => ({ installId: VID, scope: 'space', spaceId: SPACE, spaceName: '心内科', member: null, source: 'tenant', entryId: VID, kind: 'dsh', packageName: '@guling-e2e/console-demo', title: '控制台演示（合成）', versionId: VID, version: '1.0.0', sha256: 'ab'.repeat(32), state: 'active', installedBy: { id: ME, displayName: '管理员' }, installedAt: '2026-11-21T00:00:00Z', updatedBy: null, updatedAt: null, instancesInUse: 2, canManage: true, latestVersionId: OTHER, latestVersion: '1.1.0', ...o });
const instanceRow = (o: Record<string, unknown>) => ({ id: `pi-${String(o.memberId ?? 'x')}-${String(o.n ?? 0)}`, kernelVersion: '0.2.2-rc.1', dialect: 'd', status: 'ready', activeSessions: 0, instanceClass: 'personal', memberId: ME, spaceId: SPACE, purpose: 'clinical', compositionHash: 'abcdef012345', domainOnly: true, memoryBytes: 400 * 1048576, dataUsedBytes: 20 * 1048576, startedAt: '2026-11-21T00:00:00Z', capabilityPolicy: 'personal', preparation: null, ...o });

describe('AC9 包决定', () => {
  it('NFR-SEC-010 构建批准与豁免从请求建立且豁免内容不可编辑、不显示命中文本', async () => {
    const detail = { findings: [{ rule: 'cn-mobile', path: 'data/sample.txt', location: 'file', count: 1 }] };
    const req = { kind: 'sensitive-exemption', name: '@guling-e2e/console-dep', version: '1.0.0', integrity: INT('d'), detail, detailSha256: 'aa'.repeat(32), firstAt: '2026-11-21T00:00:00Z', lastAt: '2026-11-21T00:00:00Z', count: 1 };
    const calls = mockApi({ 'POST /api/platform/market/package-decisions': { status: 201, body: { id: VID, effective: true } } });
    renderWith(<DecisionForm request={req as never} onClose={() => undefined} onDone={() => undefined} />);
    const findings = screen.getByTestId('decision-findings');
    expect(findings.textContent).toContain('cn-mobile');
    expect(findings.textContent).toContain('data/sample.txt');
    expect(findings.querySelector('input, textarea')).toBeNull();
    await userEvent.type(screen.getByLabelText('理由'), '合成豁免理由');
    expect(decisionOk().disabled).toBe(true);
    await userEvent.click(screen.getByTestId('decision-reviewed'));
    await userEvent.click(decisionOk());
    await waitFor(() => expect(calls.find((c) => c.key === 'POST /api/platform/market/package-decisions')?.body).toEqual({ kind: 'sensitive-exemption', name: req.name, version: '1.0.0', integrity: req.integrity, detail, reason: '合成豁免理由' }));
  });

  it('NFR-SEC-006 严重漏洞接受的第二确认不能由决定人完成', async () => {
    mockApi({ 'GET /api/platform/market/package-requests': { body: [] }, 'GET /api/platform/market/package-decisions': { body: [d({}), d({ id: OTHER, decidedBy: OTHER })] } });
    renderWith(<PackageDecisionsPage me={asMe as never} />);
    await userEvent.click(await screen.findByText('已建立的决定'));
    const buttons = await screen.findAllByTestId('decision-confirm');
    expect(buttons.map((b) => (b as HTMLButtonElement).disabled)).toEqual([true, false]);
  });

  it('REQ-PLG-004 包决定列表 503 时显示错误不显示部分结果', async () => {
    mockApi({ 'GET /api/platform/market/package-requests': { body: [] }, 'GET /api/platform/market/package-decisions': { status: 503, body: { code: 'result-too-large', message: '数量超过上限' } } });
    renderWith(<PackageDecisionsPage me={asMe as never} />);
    await userEvent.click(await screen.findByText('已建立的决定'));
    expect((await screen.findByTestId('load-error')).textContent).toContain('数量超过控制台可显示的上限，请联系运维');
    expect(screen.queryByTestId('package-decisions')).toBeNull();
  });
});

describe('AC12 允许清单', () => {
  it('REQ-DP-009 允许清单删除须确认并说明数据源将停用', async () => {
    const calls = mockApi({
      'GET /api/admin/tenants': { body: [{ id: T, code: 'synth', name: '合成医院', status: 'active' }] },
      [`GET /api/platform/data-allowlists?tenantId=${T}`]: { body: [{ entryId: VID, tenantId: T, cidr: '10.77.0.30/32', ports: [5432], createdAt: '2026-11-21T00:00:00Z' }] },
      [`DELETE /api/platform/data-allowlists/${VID}`]: { status: 204 },
    });
    renderWith(<AllowlistPage />);
    await userEvent.click(within(await screen.findByTestId('allowlist-tenant')).getByRole('combobox'));
    await userEvent.click(await screen.findByText('合成医院（synth）'));
    await userEvent.click(await screen.findByTestId('allowlist-delete'));
    expect(await screen.findByText('不再被覆盖的数据源将立即停用，绑定它的数据沙箱停止。确定删除？')).toBeTruthy();
    expect(calls.some((c) => c.key.startsWith('DELETE'))).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: /OK|确\s*定/ }));
    await waitFor(() => expect(calls.some((c) => c.key === `DELETE /api/platform/data-allowlists/${VID}`)).toBe(true));
  });
});

describe('AC10 已安装插件', () => {

  it('REQ-CH-009 已安装插件页按 canManage 显示操作并先预览后执行', async () => {
    const calls = mockApi({
      'GET /api/admin/spaces': { body: [] },
      'GET /api/admin/market/installs?list=installs': { body: { installs: [installRow({}), installRow({ installId: OTHER, scope: 'member', spaceId: null, spaceName: null, member: { id: OTHER, displayName: '医生' }, canManage: false })], disables: [], nextCursor: 'next' } },
      'GET /api/admin/market/installs?list=disables': { body: { installs: [], disables: [], nextCursor: null } },
      // The preview answers without `dryRun: true`: the page must stop with an error and never send the real write.
      [`DELETE /api/market/installs/${VID}?dryRun=true`]: { body: { impact: { executable: false, rebuildOnNextStart: false } } },
    });
    renderWith(<InstallsPage me={me as never} access={{ tenantAdmin: true, ownedSpaces: [] }} />);
    expect((await screen.findAllByTestId('in-use')).map((n) => n.textContent)).toEqual(['2', '2']);
    expect(screen.getByText('只有成员本人可卸载')).toBeTruthy();
    expect(screen.getAllByTestId('install-remove')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '加载更多' })).toBeTruthy();
    await userEvent.click(screen.getByTestId('install-remove'));
    expect(await screen.findByText('影响预览失败，请刷新后重试')).toBeTruthy();
    expect(calls.some((c) => c.key === `DELETE /api/market/installs/${VID}`)).toBe(false);
    expect(screen.getByRole('link', { name: '到插件市场安装' }).getAttribute('href')).toBe('#/plugins/discover');
  });

  it('REQ-CH-009 空间禁用与撤销先预览', async () => {
    const calls = mockApi({
      'GET /api/admin/spaces': { body: [] },
      'GET /api/admin/market/installs?list=installs': { body: { installs: [], disables: [], nextCursor: null } },
      'GET /api/admin/market/installs?list=disables': { body: { installs: [], disables: [{ disableId: VID, spaceId: SPACE, spaceName: '心内科', packageName: '@x/y', disabledBy: { id: ME, displayName: '管理员' }, disabledAt: '2026-11-21T00:00:00Z', canManage: true }], nextCursor: null } },
      [`DELETE /api/market/disables/${VID}?dryRun=true`]: { body: { dryRun: true, impact: { executable: false, rebuildOnNextStart: false, instances: 1 } } },
      [`DELETE /api/market/disables/${VID}`]: { status: 204 },
    });
    renderWith(<InstallsPage me={me as never} access={{ tenantAdmin: true, ownedSpaces: [] }} />);
    await userEvent.click(await screen.findByText('空间禁用'));
    await userEvent.click(await screen.findByTestId('disable-undo'));
    expect((await screen.findByTestId('impact-text')).textContent).toContain('影响 1 个实例');
    await userEvent.click(screen.getByTestId('impact-confirm'));
    await waitFor(() => expect(calls.some((c) => c.key === `DELETE /api/market/disables/${VID}`)).toBe(true));
  });
});

describe('AC11 数据插件与数据源', () => {
  it('REQ-DP-009 工具确认表单只提供收紧方向的选项并携带观察到的签名', async () => {
    const declared = { kind: 'read', level: 'L1', purposes: ['clinical', 'research'], fieldLevels: { 'rows[].name': 'L2' }, identifiers: { 'rows[].patient_id': 'patient' }, scopeSupport: 'claims' } as const;
    const o = tighteningOptions(declared as never);
    expect(o.levels).toEqual(['L1', 'L2', 'L3']);
    expect(o.fieldLevels).toEqual({ 'rows[].name': ['L2', 'L3'] });
    expect(o.purposes).toEqual(['clinical', 'research']);
    expect(o.scopeSupport).toEqual(['claims', 'none']);
    expect(tighteningOptions({ ...declared, scopeSupport: 'none' } as never).scopeSupport).toEqual(['none']);
    expect([roleModeOf(null), roleModeOf([]), roleModeOf(['doctor'])]).toEqual(['any', 'none', 'some']);
    expect([roleSetOf('any', ['x']), roleSetOf('none', ['x']), roleSetOf('some', ['doctor'])]).toEqual([null, [], ['doctor']]);
    const calls = mockApi({ [`PUT /api/admin/data-plugins/${VID}/tools/synth/count_by_ward`]: { body: {} } });
    renderWith(<ConfirmToolForm installId={VID} tool={{ server: 'synth', tool: 'count_by_ward', state: 'pending', declared: declared as never, observedSignatureSha256: 'ef'.repeat(32) }} onDone={() => undefined} />);
    await userEvent.click(screen.getByTestId('confirm-submit'));
    await waitFor(() => expect(calls[0]?.body).toMatchObject({ signatureSha256: 'ef'.repeat(32), level: 'L1', purposes: ['clinical', 'research'], scopeSupport: 'claims', identifiers: { 'rows[].patient_id': 'patient' }, fieldLevels: { 'rows[].name': 'L2' }, claimsAccepted: false }));
  });

  it('REQ-DP-009 启用的空间显示已停用的空间，接口 503 时显示错误', async () => {
    const detail = { installId: VID, entryId: VID, title: '合成数据插件', versionId: VID, archiveSha256: 'ab'.repeat(32), scope: 'tenant', bindingsComplete: true, tools: { pending: 0, confirmed: 1, blocked: 0, writeUnsupported: 0 }, sandbox: 'ready', calls24h: 3, denials24h: 1, declaration: { servers: [] }, toolList: [], bindings: [] };
    mockApi({
      [`GET /api/admin/data-plugins/${VID}`]: { body: detail },
      'GET /api/admin/data-sources': { body: [] },
      [`GET /api/admin/data-plugins/${VID}/spaces`]: { body: { installId: VID, spaces: [{ spaceId: SPACE, spaceName: '心内科', spaceStatus: 'disabled', disabled: false, disableId: null, ceilingRoles: null, roles: [], effectiveRoles: [] }] } },
    });
    const r = renderWith(<DataPluginDetail installId={VID} />);
    expect(await screen.findByText('空间已停用')).toBeTruthy();
    expect(screen.getByTestId('data-spaces').textContent).toContain('全部禁止');
    r.unmount();
    vi.unstubAllGlobals();
    mockApi({ [`GET /api/admin/data-plugins/${VID}`]: { body: detail }, 'GET /api/admin/data-sources': { body: [] }, [`GET /api/admin/data-plugins/${VID}/spaces`]: { status: 503, body: { code: 'result-too-large', message: '超过上限' } } });
    renderWith(<DataPluginDetail installId={VID} />);
    expect(await screen.findByTestId('data-spaces-error')).toBeTruthy();
  });

  it('REQ-CH-009 数据源登记被拒只显示通用原因', async () => {
    const text = registerErrorText(new ApiError(422, 'source-not-allowed', '具体原因：resolve-failed'));
    expect(text).toContain('数据源不在平台为本单位维护的允许范围内，或无法解析（具体原因已记入审计）');
    expect(text).toContain('请联系平台管理员');
    expect(text).not.toContain('resolve-failed');
    mockApi({ 'GET /api/admin/data-sources': { body: [{ sourceId: VID, name: '合成库', protocol: 'postgresql', hostname: 'pg.synth-data.example', port: 5432, state: 'active', pinned: ['10.77.0.30'], bindings: 1 }] } });
    renderWith(<DataSourcesPage />);
    expect(((await screen.findByTestId('source-delete')) as HTMLButtonElement).disabled).toBe(true);
  });

  it('REQ-DP-009 原型期 P0-2：登记失败在对话框内显示中文原因与下一步（运行器未分配）', async () => {
    const msg = '本单位还没有分配数据插件运行器，暂时不能登记数据源。请联系平台管理员为本单位部署并固定一个运行器';
    mockApi({ 'GET /api/admin/data-sources': { body: [] }, 'GET /api/admin/data-credentials': { body: { refs: [] } }, 'POST /api/admin/data-sources': { status: 503, body: { code: 'data-runner-unavailable', message: msg, traceId: 't' } } });
    renderWith(<DataSourcesPage />);
    await userEvent.click(await screen.findByTestId('source-new'));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('名称'), '合成库');
    await userEvent.type(within(dialog).getByLabelText('主机名'), 'synth-pg.example.internal');
    await userEvent.click(within(dialog).getByTestId('source-submit'));
    expect((await within(dialog).findByTestId('source-error')).textContent).toContain(msg);
  });

  it('REQ-DP-009 原型期 P0-2：凭据只写——列表只有引用名；写入发送一次值，之后不显示；错误显示下一步', async () => {
    let writes = 0;
    const calls = mockApi({
      'GET /api/admin/data-sources': { body: [] },
      'GET /api/admin/data-credentials': { body: { refs: ['synth-pg-ro'] } },
      'PUT /api/admin/data-credentials/his-db-ro': () => (++writes === 1 ? { status: 503, body: { code: 'audit-unavailable', message: '审计暂不可用', traceId: 't' } } : { status: 204 }),
    });
    renderWith(<DataSourcesPage />);
    const card = await screen.findByTestId('data-credentials');
    expect(await within(card).findByText('synth-pg-ro')).toBeTruthy();
    expect(card.textContent).toContain('已写入（不可查看）');
    await userEvent.click(within(card).getByTestId('credential-new'));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByTestId('credential-ref'), 'his-db-ro');
    await userEvent.type(within(dialog).getByTestId('credential-value'), 'synthetic-Value-012345');
    expect((within(dialog).getByTestId('credential-value') as HTMLInputElement).type).toBe('password');
    await userEvent.click(within(dialog).getByTestId('credential-submit'));
    expect((await within(dialog).findByTestId('credential-error')).textContent).toContain('审计暂时不可用，操作没有生效');
    await userEvent.click(within(dialog).getByTestId('credential-submit'));
    await waitFor(() => expect(writes).toBe(2));
    expect(calls.filter((c) => c.key === 'PUT /api/admin/data-credentials/his-db-ro').map((c) => c.body)).toEqual([{ value: 'synthetic-Value-012345' }, { value: 'synthetic-Value-012345' }]);
    // Nothing that came back from the server carries the value; the page never renders it.
    await waitFor(() => expect(document.body.textContent).not.toContain('synthetic-Value-012345'));
  });

  it('REQ-DP-009 原型期 P0-2：凭据值不合规时前端即提示，不发送', async () => {
    const calls = mockApi({ 'GET /api/admin/data-sources': { body: [] }, 'GET /api/admin/data-credentials': { body: { refs: [] } } });
    renderWith(<DataSourcesPage />);
    await userEvent.click(within(await screen.findByTestId('data-credentials')).getByTestId('credential-new'));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByTestId('credential-ref'), 'Bad Ref');
    await userEvent.type(within(dialog).getByTestId('credential-value'), 'has space x');
    await userEvent.click(within(dialog).getByTestId('credential-submit'));
    expect(await within(dialog).findByText(/只能是 3–63 位小写字母/)).toBeTruthy();
    expect(await within(dialog).findByText('不能含空格、换行等空白字符')).toBeTruthy();
    expect(calls.some((c) => c.key.startsWith('PUT'))).toBe(false);
  });

  it('REQ-DP-003 空间负责人没有上限编辑控件', async () => {
    mockApi({ [`GET /api/admin/spaces/${SPACE}/data-plugins`]: { body: [{ installId: VID, entryId: VID, title: null, versionId: VID, version: '1.0.0', scope: 'tenant', bindingsComplete: true, sandbox: 'ready', tools: [{ server: 'synth', tool: 'count_by_ward', level: 'L1', purposes: ['clinical'] }], disabled: false, disableId: null, ceilingRoles: ['doctor'], roles: null, effectiveRoles: ['doctor'] }] } });
    renderWith(<SpaceDataPlugins spaces={[{ id: SPACE, name: '心内科' }]} />);
    expect(await screen.findByTestId('narrow-editor')).toBeTruthy();
    expect(screen.queryByTestId('roles-editor')).toBeNull();
    expect(screen.getByTestId('space-data-plugins').textContent).toContain('count_by_ward');
  });
});

describe('AC13 个人实例与名额', () => {

  it('REQ-SES-010 个人实例表列出成员、空间、用途、组合、内核、域内标志、状态、内存、磁盘与启动时间', async () => {
    mockApi({
      'GET /api/admin/instances': { body: { instances: [instanceRow({}), { id: 'space-1', kernelVersion: 'v', dialect: 'd', status: 'ready', activeSessions: 2, instanceClass: 'space' }], personalQuota: { running: 1, tenantMax: 16, memberMax: 3, refused: {} } } },
      'GET /api/admin/members': { body: [{ id: ME, login: 'a', displayName: '李医生', tenantRoles: [], platformAdmin: false, status: 'active', ssoEnabled: false }] },
      'GET /api/admin/spaces': { body: [{ id: SPACE, name: '心内科', status: 'active', configRevision: 1 }] },
      'GET /api/admin/tenant/personal-instances': { body: { tenantMax: 16, memberMax: 3, idleMinutes: 30, diskQuotaMiB: null } },
    });
    renderWith(<InstancesPage />);
    const table = await screen.findByTestId('personal-instances');
    await waitFor(() => expect(table.textContent).toContain('李医生'));
    for (const text of ['心内科', '临床', '个人', 'abcdef012345', '0.2.2-rc.1', '是', '就绪', '400 MiB', '20 MiB']) expect(table.textContent, text).toContain(text);
    expect(screen.getByTestId('shared-instances').textContent).toContain('space-1');
  });

  it('REQ-SES-010 名额摘要按成员汇总运行数并说明不排队', async () => {
    const list = [instanceRow({ n: 1 }), instanceRow({ n: 2 }), instanceRow({ n: 3 }), instanceRow({ n: 4, status: 'stopped' }), instanceRow({ n: 5, memberId: OTHER }), instanceRow({ n: 6, instanceClass: 'authoring' })] as never[];
    expect(perMember(list)).toEqual(new Map([[ME, 3], [OTHER, 1]]));
    mockApi({
      'GET /api/admin/instances': { body: { instances: list, personalQuota: { running: 4, tenantMax: 16, memberMax: 3, refused: { 'personal-instance-limit': 2, 'personal-capacity': 1 } } } },
      'GET /api/admin/members': { body: [{ id: ME, login: 'a', displayName: '李医生', tenantRoles: [], platformAdmin: false, status: 'active', ssoEnabled: false }] },
      'GET /api/admin/spaces': { body: [] },
      'GET /api/admin/tenant/personal-instances': { body: { tenantMax: 16, memberMax: 3, idleMinutes: 30, diskQuotaMiB: null } },
      'PUT /api/admin/tenant/personal-instances': { status: 400, body: { code: 'personal-settings-invalid', message: '个人实例设置超出范围' } },
    });
    renderWith(<InstancesPage />);
    const s = await screen.findByTestId('quota-summary');
    await waitFor(() => expect(s.textContent).toContain('已达上限：李医生'));
    expect(s.textContent).toContain('名额拒绝 2 次');
    expect(s.textContent).toContain('容量不足拒绝 1 次');
    expect(s.textContent).toContain('超出名额时直接拒绝，不排队。');
    await userEvent.click(await screen.findByRole('button', { name: '保存设置' }));
    expect(await screen.findByText('个人实例设置超出范围')).toBeTruthy();
  });
});

describe('AC14 审计类别', () => {
  it('REQ-AUD-002 审计页按类别筛选且插件类别含连接器插件', async () => {
    expect(CATEGORY_OPTIONS.map((c) => c.label)).toEqual(['插件', '市场', '数据插件', '实例']);
    expect(CATEGORY_OPTIONS[0].note).toContain('连接器插件');
    expect(CATEGORY_OPTIONS[2].note).toBe('来自个人实例的调用无法区分是成员、模型还是插件代码发起');
    const calls = mockApi({ 'GET /api/admin/audit?limit=50': { body: [] }, 'GET /api/admin/audit?limit=50&category=data-plugin': { body: [] }, 'GET /api/admin/members': { body: [] }, [ARCHIVE]: { body: archive({}) } });
    renderWith(<AuditPage />);
    await userEvent.click(within(await screen.findByTestId('audit-category')).getByRole('combobox'));
    await userEvent.click((await screen.findAllByText('数据插件')).at(-1)!);
    await userEvent.click(screen.getByRole('button', { name: /查\s*询/ }));
    await waitFor(() => expect(calls.some((c) => c.key === 'GET /api/admin/audit?limit=50&category=data-plugin')).toBe(true));
    expect((await screen.findByTestId('audit-category-note')).textContent).toBe('来自个人实例的调用无法区分是成员、模型还是插件代码发起');
  });
});
