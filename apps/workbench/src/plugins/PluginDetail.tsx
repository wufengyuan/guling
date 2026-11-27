// Spec 042 AC5–AC7: plugin detail (介绍, 来源, 组合包与行, 版本, 卸载, 内容类别与提示) and the install dialog with the
// server's impact preview (`dryRun`) before every write.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Collapse, Descriptions, Modal, Radio, Select, Space, Switch, Tag, Tooltip, Typography, message } from 'antd';
import { useEffect, useState } from 'react';
import { authoring } from '../api/authoring.ts';
import { ApiError } from '../api/client.ts';
import { market, type EntryDetail, type InstallImpact, type InstallScope, type MyPlugins } from '../api/market.ts';
import { SafeMarkdown } from '../components/SafeMarkdown.tsx';
import { zh } from '../i18n/zh.ts';
import { hasBrowserModule } from '../plugin-apps/open-plugin.ts';
import { ImpactNotice, RestartControl } from './common.tsx';
import { DataBadge, useMyPlugins } from './PluginsPage.tsx';

const T = zh.wb.plugins;
const fail = (e: unknown) => void message.error(e instanceof ApiError ? e.message : String(e));
const time = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '');

/** Spec 042 2026-11-23 (P0-4): intake hints as Chinese labels with a short explanation on hover. */
export function HintTags({ hints }: { hints: readonly string[] }) {
  if (hints.length === 0) return null;
  return (
    <Space size={4} wrap data-testid="hint-tags">
      {hints.map((h) => (
        <Tooltip key={h} title={T.hintHelp[h]}>
          <Tag color="orange">{T.hintLabel[h] ?? h}</Tag>
        </Tooltip>
      ))}
    </Space>
  );
}

/** Preview first (server `dryRun`), then confirm. The confirm callback runs the real write. */
function useConfirmWithImpact() {
  const [state, setState] = useState<{ title: string; impact: InstallImpact; run(): Promise<void> } | undefined>();
  const ask = async (title: string, preview: () => Promise<InstallImpact>, run: () => Promise<void>) => {
    try {
      setState({ title, impact: await preview(), run });
    } catch (e) {
      fail(e);
    }
  };
  const modal = (
    <Modal
      open={state !== undefined}
      title={state?.title}
      okText={T.confirm}
      cancelText={zh.cancel}
      onCancel={() => setState(undefined)}
      onOk={async () => {
        try {
          await state?.run();
        } catch (e) {
          fail(e);
        }
        setState(undefined);
      }}
    >
      <div data-testid="confirm-impact">
        <ImpactNotice impact={state?.impact} />
      </div>
    </Modal>
  );
  return { ask, modal };
}

export function InstallDialog({ entry, mine, spaceId, open, onClose }: { entry: EntryDetail; mine: MyPlugins | undefined; spaceId: string; open: boolean; onClose(): void }) {
  const qc = useQueryClient();
  const installable = entry.versions.filter((v) => v.state === 'published' && !v.installSuspended);
  const [versionId, setVersionId] = useState<string | undefined>(installable[0]?.versionId);
  // Spec 044 / 042 2026-11-23 (P1-3): a data plugin is never installed for one member.
  const scopes = ((mine?.installScopes ?? []) as InstallScope[]).filter((s) => !(entry.kind === 'data' && s === 'member'));
  const [scope, setScope] = useState<InstallScope | undefined>(scopes[0]);
  const [impact, setImpact] = useState<InstallImpact>();
  const [done, setDone] = useState(false);
  const version = entry.versions.find((v) => v.versionId === versionId);
  const body = scope === undefined || versionId === undefined ? undefined : { scope, ...(scope === 'space' || scope === 'member' ? { spaceId } : {}), source: entry.source, entryId: entry.entryId, versionId };
  // AC7: the preview on opening and on every scope / version change.
  useEffect(() => {
    if (!open || body === undefined || done) return;
    let stale = false;
    market.installPreview(body).then((i) => !stale && setImpact(i), (e: unknown) => !stale && (setImpact(undefined), fail(e)));
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, scope, versionId, done]);
  const confirm = async () => {
    if (body === undefined) return;
    try {
      await market.install(body);
      setDone(true);
      void qc.invalidateQueries({ queryKey: ['my-plugins'] });
      void qc.invalidateQueries({ queryKey: ['market-entries'] });
    } catch (e) {
      fail(e);
    }
  };
  return (
    <Modal open={open} title={T.installTitle} onCancel={onClose} footer={done ? <Button onClick={onClose}>{zh.wb.plugins.back}</Button> : [<Button key="c" onClick={onClose}>{zh.cancel}</Button>, <Button key="ok" type="primary" disabled={body === undefined || impact === undefined} onClick={() => void confirm()} data-testid="install-confirm">{T.confirm}</Button>]}>
      <div data-testid="install-dialog">
        {done ? (
          <Space direction="vertical" data-testid="install-progress">
            <Alert type="success" showIcon title={T.done} />
            <RestartControl spaceId={spaceId} />
          </Space>
        ) : (
          <>
            <div className="gl-meta">{T.version}</div>
            <Select style={{ width: '100%', marginBottom: 8 }} value={versionId} onChange={setVersionId} options={installable.map((v) => ({ value: v.versionId, label: v.version }))} aria-label={T.version} />
            <div className="gl-meta">{T.scopeLabel}</div>
            {scopes.length === 0 ? (
              <Alert type="warning" showIcon title={T.noScope} data-testid="no-scope" />
            ) : (
              <Radio.Group value={scope} onChange={(e) => setScope(e.target.value as InstallScope)} data-testid="scope-choice">
                {scopes.map((s) => (
                  <Radio key={s} value={s}>
                    {T.scope[s]}
                  </Radio>
                ))}
              </Radio.Group>
            )}
            {entry.kind === 'data' ? <Alert style={{ marginTop: 8 }} type="info" showIcon title={T.dataPluginHint} data-testid="data-plugin-note" /> : null}
            {version !== undefined && version.hints.length > 0 ? (
              <div style={{ marginTop: 8 }}>
                <div className="gl-meta">{T.hints}</div>
                <HintTags hints={version.hints} />
                <ul className="gl-meta" style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {version.hints.filter((h) => T.hintHelp[h] !== undefined).map((h) => (
                    <li key={h}>{T.hintHelp[h]}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {version !== undefined ? <div className="gl-meta" style={{ marginTop: 6 }}>{T.contentKinds}：{version.contentKinds.map((k) => T.kinds[k] ?? k).join('、')}</div> : null}
            {version?.executable ? <Alert style={{ marginTop: 8 }} type="warning" showIcon title={T.domainOnlyWarn} /> : null}
            <div style={{ marginTop: 8 }}>
              <ImpactNotice impact={impact} />
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

export function PluginDetail({ source, entryId, spaceId, onBack, canInstallData = false, canOpen, onOpen, onModify }: {
  source: 'platform' | 'tenant';
  entryId: string;
  spaceId: string;
  onBack(): void;
  canInstallData?: boolean;
  /** Spec 051: whether the session's instance has this plugin's app (root package name); `onOpen` opens it on the right
   * (also offered for any installed plugin with a browser module: opening it starts what it needs, 2026-11-27). */
  canOpen?: (packageName: string) => boolean;
  onOpen?: (packageName: string, title: string) => void;
  /** Spec 053: "修改此插件" (an installed plugin, with a personal session to take the installed version from). */
  onModify?: (packageName: string) => void;
}) {
  const qc = useQueryClient();
  const detail = useQuery({ queryKey: ['market-entry', source, entryId], queryFn: () => market.entry(source, entryId) });
  const mine = useMyPlugins(spaceId);
  // "导出插件包": only the caller's own authored versions (the server checks again; others get 404).
  const subs = useQuery({ queryKey: ['authoring-submissions'], queryFn: authoring.submissions, enabled: source === 'tenant' });
  const ownVersions = new Set((subs.data?.submissions ?? []).flatMap((x) => (x.versionId ? [x.versionId] : [])));
  const exportVersion = async (versionId: string) => {
    try {
      void message.success(`已导出 ${await authoring.exportSubmissionPackage(versionId)}`);
    } catch (err) {
      fail(err);
    }
  };
  const [installing, setInstalling] = useState(false);
  const confirm = useConfirmWithImpact();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['my-plugins'] });
    void qc.invalidateQueries({ queryKey: ['market-entries'] });
    void qc.invalidateQueries({ queryKey: ['my-instances'] });
  };
  if (detail.isError) return <Alert style={{ margin: 16 }} type="error" showIcon title={String((detail.error as Error).message)} />;
  const e = detail.data;
  if (e === undefined) return null;
  const installed = mine.data?.plugins.find((p) => p.packageName === e.packageName);
  const disabledByMe = mine.data?.disabled.find((d) => d.packageName === e.packageName && d.scope === 'member');
  const offCard = mine.data?.disabledPlugins?.find((d) => d.packageName === e.packageName);
  const shown = e.versions.find((v) => v.versionId === (installed?.versionId ?? offCard?.versionId)) ?? e.versions.find((v) => v.state === 'published') ?? e.versions[0];
  const rowOff = (rowId: string) => mine.data?.disabledRows?.find((d) => d.packageName === e.packageName && d.rowId === rowId);
  const stale = (mine.data?.disabledRows ?? []).filter((d) => d.packageName === e.packageName && !d.active);
  const reviewer = T.reviewer[e.source] ?? '';
  const toggleBundle = (on: boolean) =>
    on && disabledByMe !== undefined
      ? confirm.ask(T.bundleSwitch, () => market.enablePreview(disabledByMe.id), async () => (await market.enable(disabledByMe.id), refresh()))
      : confirm.ask(T.disableForMe, () => market.disablePreview({ scope: 'member', packageName: e.packageName }), async () => (await market.disable({ scope: 'member', packageName: e.packageName }), refresh()));
  const toggleRow = (rowId: string, on: boolean) => {
    const off = rowOff(rowId);
    return on && off !== undefined
      ? confirm.ask(rowId, () => market.enablePreview(off.id), async () => (await market.enable(off.id), refresh()))
      : confirm.ask(rowId, () => market.disablePreview({ scope: 'member', spaceId, packageName: e.packageName, rowId }), async () => (await market.disable({ scope: 'member', spaceId, packageName: e.packageName, rowId }), refresh()));
  };
  return (
    <div style={{ padding: '8px 24px 24px', overflow: 'auto', height: '100%', boxSizing: 'border-box' }} data-testid="plugin-detail">
      <Button size="small" type="text" onClick={onBack}>
        ← {T.back}
      </Button>
      {/* Spec 042 2026-11-23 (P2): header with room to breathe; the install action on the right. */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, margin: '16px 0 20px' }}>
        {e.icon !== null && e.icon !== undefined ? <img alt="" width={48} height={48} style={{ borderRadius: 10 }} src={`data:image/${e.icon.type === 'svg' ? 'svg+xml' : 'png'};base64,${e.icon.base64}`} /> : <div className="gl-badge" style={{ width: 48, height: 48 }}>{[...e.title][0]}</div>}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 20, fontWeight: 600 }}>
            {e.title} {e.kind === 'data' ? <DataBadge /> : null}
          </div>
          <div className="gl-meta" style={{ fontSize: 13, marginTop: 2 }}>{e.description}</div>
        </div>
        {installed === undefined && offCard === undefined ? (
          e.kind === 'data' && !canInstallData ? (
            <Tooltip title={T.dataPluginHint}>
              <span className="gl-meta" data-testid="detail-admin-only">
                {T.byAdmin}
              </span>
            </Tooltip>
          ) : (
            <Button type="primary" onClick={() => setInstalling(true)} data-testid="detail-install">
              {T.install}
            </Button>
          )
        ) : installed !== undefined && onOpen !== undefined && (hasBrowserModule(installed) || canOpen?.(e.packageName) === true) ? (
          <Button type="primary" size="large" onClick={() => onOpen(e.packageName, installed.title ?? e.title)} data-testid="detail-open">
            {T.open}
          </Button>
        ) : null}
        {installed !== undefined && onModify !== undefined && e.kind !== 'data' ? (
          <Tooltip title="在创作会话中基于已安装的版本修改（不是你创作的插件，提交后成为新条目「基于此插件修改」）">
            <Button size="large" onClick={() => onModify(e.packageName)} data-testid="detail-modify">
              修改此插件
            </Button>
          </Tooltip>
        ) : null}
      </div>

      <Typography.Title level={5}>{T.origin}</Typography.Title>
      <Descriptions size="small" column={1} data-testid="detail-origin">
        <Descriptions.Item label="市场">{T.market[e.source]}</Descriptions.Item>
        {shown !== undefined ? (
          <>
            <Descriptions.Item label={T.version}>{shown.version}</Descriptions.Item>
            <Descriptions.Item label="审核">{T.reviewed(time(shown.decidedAt), reviewer)}</Descriptions.Item>
            <Descriptions.Item label={T.published}>{time(shown.publishedAt)}</Descriptions.Item>
          </>
        ) : null}
      </Descriptions>
      {/* Spec 042 2026-11-23 (P2): the root package and the content hash under "高级". */}
      <Collapse
        size="small"
        ghost
        data-testid="detail-advanced"
        items={[
          {
            key: 'adv',
            label: T.advanced,
            children: (
              <Descriptions size="small" column={1}>
                <Descriptions.Item label={T.packageName}>
                  <span className="gl-mono">{e.packageName}</span>
                </Descriptions.Item>
                {shown !== undefined ? (
                  <Descriptions.Item label={T.hash}>
                    <Typography.Text className="gl-mono" copyable={{ text: shown.sha256 }}>
                      {shown.sha256.slice(0, 12)}
                    </Typography.Text>
                  </Descriptions.Item>
                ) : null}
              </Descriptions>
            ),
          },
        ]}
      />

      {shown !== undefined ? (
        <div data-testid="detail-kinds">
          <Typography.Title level={5}>{T.contentKinds}</Typography.Title>
          <Space wrap>
            {shown.contentKinds.map((k) => (
              <Tag key={k}>{T.kinds[k] ?? k}</Tag>
            ))}
          </Space>
          {shown.hints.length > 0 ? (
            <div style={{ marginTop: 8 }}>
              <span className="gl-meta">{T.hints}：</span>
              <HintTags hints={shown.hints} />
            </div>
          ) : null}
          {(shown.notes ?? []).length > 0 ? <Alert style={{ marginTop: 8 }} type="warning" showIcon data-testid="detail-notes" title={`${T.notes}：${(shown.notes ?? []).join('；')}`} /> : null}
        </div>
      ) : null}

      {installed !== undefined || offCard !== undefined ? (
        <div data-testid="detail-rows">
          <Typography.Title level={5}>{T.rows}</Typography.Title>
          <Space>
            <Switch checked={disabledByMe === undefined} onChange={(on) => void toggleBundle(on)} aria-label={T.bundleSwitch} data-testid="bundle-switch" />
            <span>{T.bundleSwitch}</span>
          </Space>
          {(installed?.rows ?? []).map((r) => (
            <div key={r.id} style={{ marginTop: 6 }} data-testid="row-item">
              <Switch size="small" checked={rowOff(r.id) === undefined && r.defaultEnabled} disabled={!r.defaultEnabled || disabledByMe !== undefined} onChange={(on) => void toggleRow(r.id, on)} aria-label={r.id} data-testid={`row-switch-${r.id}`} />{' '}
              <span className="gl-mono">{r.id}</span>
            </div>
          ))}
          <div className="gl-meta" style={{ marginTop: 6 }}>
            {T.rowsHint}
          </div>
          {stale.length > 0 ? (
            <div style={{ marginTop: 6 }}>
              <span className="gl-meta">{T.staleRows}：</span>
              {stale.map((d) => (
                <Tag key={d.id} closable onClose={(ev) => (ev.preventDefault(), void toggleRow(d.rowId, true))}>
                  {d.rowId}
                </Tag>
              ))}
            </div>
          ) : null}
          {installed !== undefined ? (
            installed.canManage ? (
              <div style={{ marginTop: 12 }}>
                <Button danger onClick={() => void confirm.ask(T.uninstallConfirm, () => market.uninstallPreview(installed.installId), async () => (await market.uninstall(installed.installId), refresh()))} data-testid="uninstall">
                  {T.uninstall}
                </Button>
              </div>
            ) : (
              <div className="gl-meta" style={{ marginTop: 12 }} data-testid="managed-by">
                {T.byOwner[installed.scope] ?? ''}
              </div>
            )
          ) : null}
        </div>
      ) : null}

      <Typography.Title level={5}>{T.versions}</Typography.Title>
      <div data-testid="detail-versions">
        {e.versions.map((v) => (
          <div key={v.versionId} className="gl-step">
            <span>{v.version}</span> <Tag>{v.installSuspended ? T.versionState.suspended : T.versionState[v.state]}</Tag>
            <span className="gl-meta">
              {time(v.publishedAt)} · {T.kernels} {v.kernelVersions.join('、')}
            </span>
            {ownVersions.has(v.versionId) && v.state !== 'revoked' ? (
              <Tooltip title={zh.authoring.exportPackageHint}>
                <Button size="small" type="link" data-testid="detail-export" onClick={() => void exportVersion(v.versionId)}>
                  {zh.authoring.exportPackage}
                </Button>
              </Tooltip>
            ) : null}
            {installed !== undefined && installed.canManage && v.versionId !== installed.versionId && v.state === 'published' && !v.installSuspended ? (
              <Button size="small" type="link" onClick={() => void confirm.ask(T.updateTo, () => market.updatePreview(installed.installId, v.versionId), async () => (await market.update(installed.installId, v.versionId), refresh()))}>
                {T.updateTo}
              </Button>
            ) : null}
          </div>
        ))}
      </div>

      <Typography.Title level={5}>{T.readme}</Typography.Title>
      {e.readme ? <SafeMarkdown text={e.readme} testId="detail-readme" /> : null}

      {installing ? <InstallDialog open entry={e} mine={mine.data} spaceId={spaceId} onClose={() => setInstalling(false)} /> : null}
      {confirm.modal}
    </div>
  );
}
