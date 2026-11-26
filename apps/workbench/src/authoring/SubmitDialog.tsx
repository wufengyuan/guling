// Spec 043 AC10 / AC13: "提交到市场" — a plugin directory of the workspace (indexed read-only on the host; names checked
// on the server), entry text, the reviewer (other tenant administrators, or one opaque "平台审核（兜底）"), the source
// visibility notice, then the progress (打包 → 扫描 → 入库 → 待审核) and, on failure, the reasons and locations only.
import { useQuery } from '@tanstack/react-query';
import { Alert, Input, Modal, Select, Space, Steps, Tag, message } from 'antd';
import { useEffect, useState } from 'react';
import { authoring, codeText, type Draft } from '../api/authoring.ts';
import { ApiError } from '../api/client.ts';
import { zh } from '../i18n/zh.ts';
import type { ForkInfo } from '../events/types.ts';

const T = zh.authoring;
const STEP: Record<string, number> = { packing: 0, scanning: 1, ready: 2, submitted: 3 };

/** The failure block of a draft: reason codes, name / path lists and placeholder findings (never any hit text). */
export function DraftFailure({ d, testId = 'draft-failure' }: { d: Pick<Draft, 'codes' | 'details' | 'findings'>; testId?: string }) {
  return (
    <div data-testid={testId}>
      {(d.codes ?? []).map((c) => (
        <div key={c}>
          <Tag color="red">{codeText(c)}</Tag>
        </div>
      ))}
      {(d.details ?? []).length > 0 ? <div className="gl-mono gl-meta">{(d.details ?? []).join('，')}</div> : null}
      {(d.findings ?? []).map((f, i) => (
        <div key={i} className="gl-meta">
          {f.package ? `${f.package} · ` : ''}
          <span className="gl-mono">{f.location}</span> · {f.rule} × {f.count}
        </div>
      ))}
    </div>
  );
}

export function SubmitDialog({ open, sessionId, spaceId, onClose, updates, pollMs = 1500, fork }: { open: boolean; sessionId: string; spaceId: string; onClose(): void; updates?: ReadonlyMap<string, { state: string; codes?: string[] }>; pollMs?: number; fork?: ForkInfo }) {
  const dirs = useQuery({ queryKey: ['authoring-dirs', sessionId], queryFn: () => authoring.pluginDirs(sessionId), enabled: open });
  const candidates = useQuery({ queryKey: ['authoring-reviewers', spaceId], queryFn: () => authoring.reviewerCandidates(spaceId), enabled: open });
  // Spec 053: a draft opened with "修改此插件" is pre-filled — the same entry (new version) or "基于 X 修改" (a new entry).
  const forked = fork?.state === 'ready' ? fork : undefined;
  const [path, setPath] = useState<string | undefined>(forked?.path);
  const [title, setTitle] = useState(forked === undefined ? '' : forked.mode === 'derived' ? `${forked.basedOn.title}（修改版）`.slice(0, 60) : forked.basedOn.title.slice(0, 60));
  const [description, setDescription] = useState(forked?.mode === 'derived' ? `基于「${forked.basedOn.title}」${forked.basedOn.version} 修改。`.slice(0, 300) : '');
  const [categories, setCategories] = useState<string[]>([]);
  const [labels, setLabels] = useState<string[]>(forked?.mode === 'derived' ? [`基于 ${forked.basedOn.title} 修改`.slice(0, 32)] : []);
  const [reviewer, setReviewer] = useState<string>();
  const [error, setError] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const final = draft !== undefined && (draft.state === 'submitted' || draft.state === 'rejected');
  const update = draft === undefined ? undefined : updates?.get(draft.id);
  // A submission refused after the scan (quota, entry owned by another member) stays `ready` with codes in the event.
  const afterScanCodes = update !== undefined && update.state === 'ready' && (update.codes ?? []).length > 0 ? update.codes : undefined;
  useEffect(() => {
    if (draft === undefined || final || afterScanCodes !== undefined) return;
    const t = setTimeout(() => {
      authoring.draft(draft.id).then(setDraft, (e: unknown) => setError(e instanceof ApiError ? e.message : String(e)));
    }, pollMs);
    return () => clearTimeout(t);
  }, [draft, final, afterScanCodes, pollMs]);
  // Spec 042 2026-11-23 (P1-5): a successful submission closes the dialog; a toast confirms it and "我的提交" lists it.
  const submitted = draft?.state === 'submitted';
  useEffect(() => {
    if (!submitted) return;
    void message.success({ content: <span data-testid="submit-done">{T.submitDone}</span>, duration: 5 });
    onClose();
  }, [submitted, onClose]);
  const submit = async () => {
    if (path === undefined || reviewer === undefined || title.trim() === '') return;
    setBusy(true);
    setError(undefined);
    try {
      setDraft(await authoring.submit({ sessionId, path, entry: { title: title.trim(), description: description.trim(), categories, labels }, reviewer }));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const failed = draft?.state === 'rejected' || afterScanCodes !== undefined;
  return (
    <Modal open={open} title={T.submitTitle} onCancel={onClose} onOk={() => void submit()} okText={T.submitOk} cancelText={zh.cancel} okButtonProps={{ 'data-testid': 'submit-ok', loading: busy, disabled: draft !== undefined } as never} width={560} destroyOnHidden>
      <Space direction="vertical" style={{ width: '100%' }}>
        <Alert type="info" showIcon title={<span data-testid="submit-notice">{T.submitNotice}</span>} />
        {forked !== undefined ? (
          <Alert type="success" showIcon data-testid="submit-fork" title={forked.mode === 'derived' ? `基于「${forked.basedOn.title}」${forked.basedOn.version} 修改：提交后成为新条目（包名 ${forked.name}，版本 ${forked.version}），条目注明出处` : `「${forked.basedOn.title}」的新版本 ${forked.version}（原 ${forked.basedOn.version}）`} />
        ) : null}
        <Select
          aria-label={T.submitDir}
          placeholder={T.submitDir}
          value={path}
          onChange={setPath}
          virtual={false}
          style={{ width: '100%' }}
          options={(dirs.data?.dirs ?? []).map((d) => ({ value: d.path, label: `${d.path}（${d.name}@${d.version}）` }))}
        />
        {dirs.data?.partial ? <span className="gl-meta">{T.submitDirPartial}</span> : null}
        <Input aria-label={T.submitName} placeholder={T.submitName} value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} />
        <Input.TextArea aria-label={T.submitDescription} placeholder={T.submitDescription} value={description} maxLength={2000} onChange={(e) => setDescription(e.target.value)} />
        <Select aria-label={T.submitCategories} placeholder={T.submitCategories} mode="tags" value={categories} onChange={setCategories} style={{ width: '100%' }} />
        <Select aria-label={T.submitLabels} placeholder={T.submitLabels} mode="tags" value={labels} onChange={setLabels} style={{ width: '100%' }} />
        <Select
          aria-label={T.submitReviewer}
          placeholder={T.submitReviewer}
          value={reviewer}
          onChange={setReviewer}
          virtual={false}
          style={{ width: '100%' }}
          options={(candidates.data?.candidates ?? []).map((c) => ({ value: c.candidateId, label: c.fallback ? T.reviewerFallback : c.displayName }))}
        />
        {error !== undefined ? <Alert type="error" showIcon title={error} /> : null}
        {draft !== undefined ? (
          <div data-testid="submit-progress">
            <Steps size="small" current={STEP[draft.state] ?? 0} status={failed ? 'error' : 'process'} items={[{ title: T.progress.packing }, { title: T.progress.scanning }, { title: T.progress.checking }, { title: T.progress['pending-review'] }]} />
          </div>
        ) : null}
        {draft !== undefined && failed ? (
          <Alert type="error" showIcon title={T.submitFailed} description={<DraftFailure d={afterScanCodes !== undefined ? { codes: afterScanCodes } : draft} testId="submit-failed" />} />
        ) : null}
      </Space>
    </Modal>
  );
}
