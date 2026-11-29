// Spec 043 AC9 / AC13: the right-hand "草稿" panel of an authoring session — the trial set (origin, version, effective,
// "立即重启"), the drafts (path, root package, hash prefix, state, reasons and locations, remove), the residue note and
// "重置创作实例" (confirmed twice), "提交到市场" and "我的提交". Nothing here shows file contents or hit text.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Empty, Input, List, Modal, Popconfirm, Select, Space, Tag, message } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { authoring, type Draft } from '../api/authoring.ts';
import { ApiError } from '../api/client.ts';
import { market } from '../api/market.ts';
import { zh } from '../i18n/zh.ts';
import { LoadStatusTag, usePluginLoadStatus } from '../plugins/PluginsPage.tsx';
import type { PluginLoadStatus } from '../api/plugin-apps.ts';
import { DraftFailure, SubmitDialog } from './SubmitDialog.tsx';
import type { ForkInfo } from '../events/types.ts';

const T = zh.authoring;
const STATE_COLOR: Record<string, string> = { packing: 'processing', scanning: 'processing', ready: 'green', rejected: 'red', submitted: 'blue', discarded: 'default' };
/** Submission states whose package can be exported (matches the server; never a rejected or revoked version). */
const EXPORTABLE = new Set(['needs-decision', 'pending-review', 'returned', 'published', 'withdrawn']);
const fail = (e: unknown) => void message.error(e instanceof ApiError ? e.message : String(e));

/**
 * Spec 049 AC4 / AC6 (security L6): platform review items are labelled "平台待审"; once one has left the trial set (removed,
 * reconciled away, or the instance closed / restarted for it: `closedReason`), a note says its traces stay in the workspace
 * (later drafts stay review-tainted) and offers "重置工作区" (security review M1: resetting the instance keeps the workspace).
 */
/**
 * Spec 042 2026-11-23 (P1-4): drafts of the same directory are one row (the most advanced state; the others behind
 * "显示全部"); a trial item still waiting for a restart is refetched every few seconds so it turns "已生效" once the
 * instance is back; the path input defaults to the directory the instance last asked to try.
 */
const RANK: Record<string, number> = { submitted: 5, ready: 4, scanning: 3, packing: 3, rejected: 2, discarded: 1 };
export function primaryDrafts<T extends { path: string; state: string }>(drafts: readonly T[]): { rows: T[]; hidden: number } {
  const best = new Map<string, T>();
  for (const d of drafts) {
    const cur = best.get(d.path);
    if (cur === undefined || (RANK[d.state] ?? 0) > (RANK[cur.state] ?? 0)) best.set(d.path, d);
  }
  const rows = drafts.filter((d) => best.get(d.path) === d);
  return { rows, hidden: drafts.length - rows.length };
}

/**
 * 2026-11-28: what the authoring instance's own DSH says about a draft before it is exported — the load phase and startup
 * diagnostic of its package, only when this very draft is the effective trial (otherwise the instance runs another
 * build, or none). `failed` means the exported package fails to load in DSH too (e.g. a JSON Schema tool schema).
 */
export function draftLoadCheck(d: { id: string; rootName?: string | null }, trials: readonly { draftId?: string | null; effective: boolean }[], plugins: readonly PluginLoadStatus[] | undefined): { kind: 'active' | 'failed' | 'unverified'; diagnostic?: string } {
  const live = trials.some((t) => t.draftId === d.id && t.effective);
  const status = live && d.rootName ? plugins?.find((x) => x.packageName === d.rootName) : undefined;
  if (status?.phase === 'failed') return { kind: 'failed', ...(status.diagnostic ? { diagnostic: status.diagnostic } : {}) };
  return { kind: status?.phase === 'active' ? 'active' : 'unverified' };
}

/**
 * 2026-11-29: what the member typed in "试用该目录", as a workspace-relative path. Members rarely know the path from the
 * workspace root, so a leading `./`, trailing slashes and backslashes are dropped, and a directory name, package name or
 * absolute path naming exactly one of the workspace's plugin directories becomes that directory. Anything else is sent as
 * typed (the server validates it).
 */
export function resolveTrialPath(input: string, dirs: readonly { path: string; name: string }[]): string {
  const p = input.trim().replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (p === '' || dirs.some((d) => d.path === p)) return p;
  // A package name first, then the directory's trailing segments; only a unique match is taken.
  for (const match of [(d: { path: string; name: string }) => d.name === p, (d: { path: string; name: string }) => d.path.endsWith(`/${p}`) || (p.startsWith('/') && p.endsWith(`/${d.path}`))]) {
    const hits = dirs.filter(match);
    if (hits.length === 1) return hits[0]!.path;
    if (hits.length > 1) return p;
  }
  return p;
}

// "导出插件包": the stored npm package, unchanged (installable in DSH with 插件 › 添加插件 or `dsh plugin add <file>`).
const exportDraft = async (d: Draft) => {
  try {
    void message.success(`已导出 ${await authoring.exportDraftPackage(d.id)}`);
  } catch (e) {
    fail(e);
  }
};
const exportSubmission = async (versionId: string) => {
  try {
    void message.success(`已导出 ${await authoring.exportSubmissionPackage(versionId)}`);
  } catch (e) {
    fail(e);
  }
};

export function DraftsPanel({ sessionId, spaceId, updates, closedReason, suggestedPath, fork }: { sessionId: string; spaceId: string; updates?: ReadonlyMap<string, { state: string; codes?: string[]; seq: number }>; closedReason?: string; suggestedPath?: string; fork?: ForkInfo }) {
  const qc = useQueryClient();
  // Refetch whenever a draft event arrives (the latest event seq is part of the key).
  const latest = Math.max(0, ...[...(updates?.values() ?? [])].map((u) => u.seq));
  const set = useQuery({ queryKey: ['authoring-trials', sessionId, latest], queryFn: () => authoring.trials(sessionId), refetchInterval: (q) => ((q.state.data?.trials ?? []).some((t) => !t.effective) ? 4000 : false) });
  const subs = useQuery({ queryKey: ['authoring-submissions', latest], queryFn: authoring.submissions, refetchInterval: (q) => ((q.state.data?.submissions ?? []).some((x) => x.state === 'packing' || x.state === 'scanning' || x.state === 'checking') ? 5000 : false) });
  const instances = useQuery({ queryKey: ['my-instances'], queryFn: market.myInstances });
  // The workspace's candidate plugin directories (read-only index in the workspace sandbox), offered as a picker.
  const dirs = useQuery({ queryKey: ['authoring-dirs', sessionId], queryFn: () => authoring.pluginDirs(sessionId), retry: false });
  const dirList = dirs.data?.dirs ?? [];
  // The authoring instance's own plugin list (DSH load phase and startup diagnostic of the trials).
  const load = usePluginLoadStatus(sessionId);
  const loadOf = (name: string | undefined | null) => (name ? load.data?.plugins.find((x) => x.packageName === name) : undefined);
  const inst = (instances.data ?? []).find((i) => i.instanceClass === 'authoring' && i.spaceId === spaceId && (i.status === 'ready' || i.status === 'starting'));
  // The input shows the directory the instance last asked to try until the member types something else.
  const [typed, setPath] = useState<string>();
  const path = typed ?? suggestedPath ?? '';
  const [showAllDrafts, setShowAllDrafts] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [confirm2, setConfirm2] = useState(false);
  const seenPlatform = useRef(new Set<string>());
  const [platformLeft, setPlatformLeft] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['authoring-trials', sessionId] });
  const tryPath = async () => {
    try {
      await authoring.requestTrial(sessionId, { path: resolveTrialPath(path, dirList) });
      setPath('');
      void message.success(T.trialStarted);
      refresh();
    } catch (e) {
      fail(e);
    }
  };
  const remove = async (d: Draft) => {
    try {
      await authoring.discardDraft(d.id);
      refresh();
    } catch (e) {
      fail(e);
    }
  };
  const removeReview = async (id: string) => {
    try {
      await authoring.removeReviewTrial(id);
      refresh();
    } catch (e) {
      fail(e);
    }
  };
  const restart = async () => {
    if (inst === undefined) return;
    try {
      await market.restart(inst.id);
      void qc.invalidateQueries({ queryKey: ['my-instances'] });
      refresh();
    } catch (e) {
      fail(e);
    }
  };
  const reset = async () => {
    setConfirm2(false);
    try {
      await authoring.reset(sessionId);
      void message.success(T.resetDone);
      refresh();
    } catch (e) {
      fail(e);
    }
  };
  // Spec 049 security review M1: a platform review item's traces stay in the workspace (sticky taint) until it is reset.
  const resetWorkspace = async () => {
    if (inst === undefined) return;
    try {
      await market.resetWorkspace(inst.id);
      setPlatformLeft(false);
      void message.success(T.workspaceResetDone);
      refresh();
    } catch (e) {
      fail(e);
    }
  };
  const data = set.data;
  const grouped = primaryDrafts(data?.drafts ?? []);
  const draftRows = showAllDrafts ? (data?.drafts ?? []) : grouped.rows;
  useEffect(() => {
    if (data === undefined) return;
    const now = new Set(data.trials.filter((t) => t.origin === 'review' && t.reviewSource === 'platform').map((t) => t.id));
    if ([...seenPlatform.current].some((id) => !now.has(id))) setPlatformLeft(true);
    for (const id of now) seenPlatform.current.add(id);
    for (const id of seenPlatform.current) if (!now.has(id)) seenPlatform.current.delete(id);
  }, [data]);
  const showLeft = platformLeft || closedReason === 'review-item-invalid' || closedReason === 'platform-review-consent-removed' || closedReason === 'platform-role-removed';
  return (
    <div data-testid="drafts-panel">
      {set.isError ? <Alert type="error" showIcon title={String((set.error as Error).message)} /> : null}
      <div className="gl-serif" style={{ margin: '8px 0' }}>
        {T.trialSet}
      </div>
      <div data-testid="trial-set">
        {(data?.trials ?? []).length === 0 ? (
          <span className="gl-meta">{T.noTrials}</span>
        ) : (
          <List
            size="small"
            dataSource={data?.trials ?? []}
            renderItem={(t) => (
              <List.Item actions={t.origin === 'review' ? [<Button key="rm" size="small" type="link" onClick={() => void removeReview(t.id)}>{T.remove}</Button>] : []}>
                <Space size={4} wrap>
                  <Tag>{T.origin[t.origin]}</Tag>
                  {t.origin === 'review' && t.reviewSource === 'platform' ? <Tag color="purple" data-testid="platform-review-tag">{T.platformReview}</Tag> : null}
                  <span className="gl-mono">
                    {t.rootName}
                    {t.rootVersion ? `@${t.rootVersion}` : ''}
                  </span>
                  <Tag color={t.effective ? 'green' : 'gold'}>{t.effective ? T.effective : T.pendingRestart}</Tag>
                  {t.effective ? <LoadStatusTag status={loadOf(t.rootName)} /> : null}
                  {t.overrides ? <span className="gl-meta">{t.overrides}</span> : null}
                </Space>
                {t.effective && loadOf(t.rootName)?.phase === 'failed' ? (
                  <div className="gl-meta" data-testid="trial-load-diagnostic" style={{ color: 'var(--gl-danger, #c0392b)', wordBreak: 'break-word' }}>
                    {T.loadDiagnostic}：{(loadOf(t.rootName)?.diagnostic ?? zh.wb.plugins.loadFailedNoDiagnostic).slice(0, 300)}
                  </div>
                ) : null}
              </List.Item>
            )}
          />
        )}
        {(data?.trials ?? []).length > 0 ? (
          <Button size="small" data-testid="restart-authoring" disabled={inst === undefined} onClick={() => void restart()}>
            {T.restartNow}
          </Button>
        ) : null}
      </div>
      {dirList.length > 0 ? (
        <Select
          aria-label={T.pickDir}
          placeholder={T.pickDir}
          data-testid="trial-dir-picker"
          value={dirList.some((d) => d.path === path) ? path : null}
          onChange={(v: string) => setPath(v)}
          virtual={false}
          style={{ width: '100%', marginTop: 8 }}
          options={dirList.map((d) => ({ value: d.path, label: `${d.path}（${d.name}@${d.version}）` }))}
        />
      ) : null}
      <Space.Compact style={{ width: '100%', marginTop: 8 }}>
        <Input aria-label={T.pathPlaceholder} placeholder={T.pathPlaceholder} value={path} maxLength={512} onChange={(e) => setPath(e.target.value)} />
        <Button data-testid="try-path" disabled={path.trim() === ''} onClick={() => void tryPath()}>
          {T.tryPath}
        </Button>
      </Space.Compact>
      <div className="gl-serif" style={{ margin: '12px 0 8px' }}>
        {T.drafts}
      </div>
      {(data?.drafts ?? []).length === 0 ? (
        <Empty description={T.noDrafts} image={Empty.PRESENTED_IMAGE_SIMPLE} />
      ) : (
        draftRows.map((d) => {
          const check = draftLoadCheck(d, data?.trials ?? [], load.data?.plugins);
          return (
          <div key={d.id} data-testid="draft-row" style={{ borderBottom: '1px solid var(--rule)', padding: '6px 0' }}>
            <Space size={4} wrap>
              <span className="gl-mono">{d.path}</span>
              {d.rootName ? <span className="gl-mono">{d.rootName}</span> : null}
              {d.sha256 ? <span className="gl-mono gl-meta">{d.sha256.slice(0, 12)}</span> : null}
              <Tag color={STATE_COLOR[d.state] ?? 'default'}>{T.state[d.state] ?? d.state}</Tag>
              {(d.state === 'ready' || d.state === 'submitted') && check.kind === 'failed' ? (
                <Popconfirm title={T.exportLoadFailed} okText={T.exportAnyway} cancelText={zh.cancel} onConfirm={() => void exportDraft(d)} okButtonProps={{ danger: true, 'data-testid': 'draft-export-anyway' } as never}>
                  <Button size="small" type="link" danger data-testid="draft-export" title={T.exportPackageHint}>
                    {T.exportPackage}
                  </Button>
                </Popconfirm>
              ) : d.state === 'ready' || d.state === 'submitted' ? (
                <Button size="small" type="link" data-testid="draft-export" title={T.exportPackageHint} onClick={() => void exportDraft(d)}>
                  {T.exportPackage}
                </Button>
              ) : null}
              {(d.state === 'ready' || d.state === 'submitted') && check.kind === 'unverified' ? <span className="gl-meta" data-testid="draft-load-unverified">{T.loadUnverified}</span> : null}
              <Button size="small" type="link" data-testid="draft-remove" onClick={() => void remove(d)}>
                {T.remove}
              </Button>
            </Space>
            {check.kind === 'failed' ? (
              <div className="gl-meta" data-testid="draft-load-diagnostic" style={{ color: 'var(--gl-danger, #c0392b)', wordBreak: 'break-word' }}>
                {T.loadDiagnostic}：{(check.diagnostic ?? zh.wb.plugins.loadFailedNoDiagnostic).slice(0, 300)}
              </div>
            ) : null}
            {d.state === 'rejected' ? <DraftFailure d={d} /> : null}
          </div>
          );
        })
      )}
      {grouped.hidden > 0 ? (
        <Button size="small" type="link" onClick={() => setShowAllDrafts((v) => !v)} data-testid="drafts-show-all">
          {showAllDrafts ? '只显示每个目录的最新状态' : `显示全部（另有 ${grouped.hidden} 条同目录的草稿）`}
        </Button>
      ) : null}
      {showLeft ? (
        <Alert style={{ marginTop: 12 }} type="warning" showIcon title={<span data-testid="platform-review-left">{T.platformReviewLeft}</span>}
          action={
            <Popconfirm title={T.workspaceResetConfirm} okText={T.workspaceReset} cancelText={zh.cancel} onConfirm={() => void resetWorkspace()} okButtonProps={{ danger: true, 'data-testid': 'workspace-reset-confirm' } as never}>
              <Button danger size="small" disabled={inst === undefined} data-testid="workspace-reset">{T.workspaceReset}</Button>
            </Popconfirm>
          } />
      ) : null}
      <Alert style={{ marginTop: 12 }} type="warning" showIcon title={<span data-testid="residue-note">{T.residue}</span>} />
      <Space style={{ marginTop: 8 }} wrap>
        <Popconfirm title={T.resetConfirm} okText="继续重置" cancelText={zh.cancel} onConfirm={() => setConfirm2(true)}>
          <Button danger size="small" data-testid="reset-authoring">
            {T.reset}
          </Button>
        </Popconfirm>
        <Button type="primary" size="small" data-testid="open-submit" onClick={() => setSubmitting(true)}>
          {T.submit}
        </Button>
      </Space>
      <Modal open={confirm2} title={T.reset} onCancel={() => setConfirm2(false)} onOk={() => void reset()} okText={T.resetAgain} cancelText={zh.cancel} okButtonProps={{ danger: true, 'data-testid': 'reset-confirm-2' } as never}>
        {T.resetConfirm}
      </Modal>
      <div className="gl-serif" style={{ margin: '12px 0 8px' }}>
        {T.mySubmissions}
      </div>
      <div data-testid="my-submissions">
        {(subs.data?.submissions ?? []).length === 0 ? (
          <span className="gl-meta">{T.noSubmissions}</span>
        ) : (
          (subs.data?.submissions ?? []).map((s, i) => (
            <div key={s.versionId ?? s.draftId ?? i} className="gl-meta" data-testid="submission-row">
              <Space size={4} wrap>
                <span>{s.title ?? ''}</span>
                <span className="gl-mono">{s.version ?? ''}</span>
                <Tag data-testid="submission-state">{T.submissionState[s.state] ?? s.state}</Tag>
                {s.reviewerName ? <span>{s.reviewerName}</span> : null}
                {s.decisionComment ? <span>{s.decisionComment}</span> : null}
                {s.versionId && EXPORTABLE.has(s.state) ? (
                  <Button size="small" type="link" data-testid="submission-export" title={T.exportPackageHint} onClick={() => void exportSubmission(s.versionId!)}>
                    {T.exportPackage}
                  </Button>
                ) : null}
                {(s.codes ?? []).length > 0 ? <DraftFailure d={s} /> : null}
              </Space>
            </div>
          ))
        )}
      </div>
      {submitting ? <SubmitDialog open sessionId={sessionId} spaceId={spaceId} onClose={() => (setSubmitting(false), void qc.invalidateQueries({ queryKey: ['authoring-submissions'] }))} {...(updates === undefined ? {} : { updates })} {...(fork === undefined ? {} : { fork })} /> : null}
    </div>
  );
}
