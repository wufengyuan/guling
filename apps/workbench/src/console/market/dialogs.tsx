// Spec 045 AC7 / AC8: reviewer choice (upload and reassignment share it), withdraw / security withdraw, promotion, upload.
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Form, Input, Modal, Progress, Radio, Select, Space, Typography, Upload } from 'antd';
import { useState } from 'react';
import { admin, type Member } from '../../api/admin.ts';
import { PLATFORM_FALLBACK, consoleApi, uploadArchive, type VersionMeta } from '../../api/admin-console.ts';
import { displayText } from '../../text/invisible.ts';
import { attempt, attemptOk } from '../shared.tsx';

const split = (s?: string) => (s ?? '').split(/[,，]/).map((x) => x.trim()).filter((x) => x !== '');
export const FALLBACK_LABEL = '平台审核（兜底）';
export const ARCHIVE_LIMIT = 64 * 1024 * 1024;

/**
 * Tenant reviewer options (AC8 ③): active tenant admins other than the caller and the submitter; when there is none the
 * single option is the opaque platform fallback — no platform admin's id or name ever appears.
 */
export function tenantReviewerOptions(members: readonly Member[], exclude: readonly string[]): { value: string; label: string }[] {
  const admins = members.filter((m) => m.status === 'active' && m.tenantRoles.includes('tenant_admin') && !exclude.includes(m.id));
  return admins.length === 0 ? [{ value: PLATFORM_FALLBACK, label: FALLBACK_LABEL }] : admins.map((m) => ({ value: m.id, label: displayText(m.displayName, 40) }));
}

export function ReviewerSelect({ exclude, value, onChange }: { exclude: string[]; value?: string; onChange: (v: string) => void }) {
  const members = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members, retry: false });
  if (members.isError) return <Alert type="error" showIcon title="成员列表读取失败，请重试" />;
  const options = tenantReviewerOptions(members.data ?? [], exclude);
  return <Select aria-label="审核人" style={{ minWidth: 220 }} loading={members.isLoading} value={value} onChange={onChange} options={options} placeholder="选择审核人" data-testid="reviewer-select" />;
}

/** Reassign the reviewer of a tenant version (other active tenant admins, else only the fallback) or of a platform version (member id). */
export function ReassignDialog({ open, source, meta, selfId, onClose, onDone }: { open: boolean; source: 'tenant' | 'platform'; meta: VersionMeta; selfId: string; onClose: () => void; onDone: () => void }) {
  const [reviewer, setReviewer] = useState<string>();
  return (
    <Modal open={open} title="改派审核人" onCancel={onClose} okText="改派" okButtonProps={{ disabled: reviewer === undefined || reviewer === '' }}
      onOk={() => void attemptOk(() => consoleApi.assignReviewer(source, meta.versionId, reviewer!)).then((ok) => { if (ok) { onDone(); onClose(); } })}>
      {source === 'tenant' ? (
        <ReviewerSelect exclude={[meta.submittedBy, ...(meta.reviewerId === null ? [] : [meta.reviewerId])]} value={reviewer} onChange={setReviewer} />
      ) : (
        <Space orientation="vertical" style={{ width: '100%' }}>
          <Typography.Text type="secondary">平台版本的审核人须是另一名在职平台管理员（不是提交者、签署人或原提交者），由服务端判定。</Typography.Text>
          <Input aria-label="审核人成员标识" placeholder="平台管理员的成员标识" value={reviewer} onChange={(e) => setReviewer(e.target.value.trim())} />
        </Space>
      )}
      {selfId === meta.submittedBy ? <Typography.Text type="secondary">提交者不能成为审核人。</Typography.Text> : null}
    </Modal>
  );
}

/** AC7: reason required (1–200); a security withdraw needs a second confirmation (checkbox) before it can be confirmed. */
export function WithdrawDialog({ open, source, versionId, onClose, onDone }: { open: boolean; source: 'tenant' | 'platform'; versionId: string; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [security, setSecurity] = useState(false);
  const [ack, setAck] = useState(false);
  const valid = reason.trim().length >= 1 && reason.length <= 200 && (!security || ack);
  return (
    <Modal open={open} title="撤回版本" onCancel={onClose} okText={security ? '确认安全撤回' : '撤回'} okButtonProps={{ danger: security, disabled: !valid, 'data-testid': 'withdraw-confirm' } as never}
      onOk={() => void attemptOk(() => consoleApi.withdraw(source, versionId, { reason: reason.trim(), security })).then((ok) => { if (ok) { onDone(); onClose(); } })}>
      <Space orientation="vertical" style={{ width: '100%' }}>
        <Input.TextArea aria-label="撤回原因" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="撤回原因（必填，不要填写患者信息）" />
        <Checkbox checked={security} onChange={(e) => { setSecurity(e.target.checked); setAck(false); }}>安全撤回</Checkbox>
        {security ? (
          <>
            <Alert type="warning" showIcon title="包含该版本的实例将在 5 分钟内停止，会话中断；含可执行内容时实例的 DSH_HOME 将重建" description={source === 'tenant' ? '同时会向平台登记撤回请求。' : undefined} />
            <Checkbox checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="withdraw-ack">我已了解后果</Checkbox>
          </>
        ) : null}
      </Space>
    </Modal>
  );
}

/** AC8: promotion needs the tenant's consent (checkbox) and an attribution. */
export function PromoteDialog({ open, versionId, onClose, onDone }: { open: boolean; versionId: string; onClose: () => void; onDone: () => void }) {
  const [consent, setConsent] = useState(false);
  const [attribution, setAttribution] = useState<'neutral' | 'tenant'>();
  return (
    <Modal open={open} title="提交到平台市场" onCancel={onClose} okText="提交" okButtonProps={{ disabled: !consent || attribution === undefined, 'data-testid': 'promote-confirm' } as never}
      onOk={() => void attempt(() => consoleApi.promote(versionId, { consent: true, attribution: attribution! })).then((r) => (r ? (onDone(), onClose()) : undefined))}>
      <Space orientation="vertical">
        <Typography.Paragraph>同一归档将复制到平台市场并重新执行全部入库检查，由平台管理员独立审核。</Typography.Paragraph>
        <Radio.Group aria-label="署名" value={attribution} onChange={(e) => setAttribution(e.target.value as 'neutral' | 'tenant')} options={[{ value: 'neutral', label: '中立署名' }, { value: 'tenant', label: '署名本单位' }]} />
        <Checkbox checked={consent} onChange={(e) => setConsent(e.target.checked)} data-testid="promote-consent">本单位同意</Checkbox>
      </Space>
    </Modal>
  );
}

/**
 * AC8: upload — ① an existing tenant entry or a new one, ② the archive (≤ 64 MiB checked in the browser), ③ the reviewer
 * (other tenant admins, or only the opaque fallback), ④ upload, then open the version's review page.
 */
export function UploadDialog({ open, entries, selfId, onClose, onUploaded }: { open: boolean; entries: { entryId: string; packageName: string; title: string }[]; selfId: string; onClose: () => void; onUploaded: (versionId: string) => void }) {
  const [entryId, setEntryId] = useState<string>();
  const [file, setFile] = useState<File>();
  const [reviewer, setReviewer] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [form] = Form.useForm<{ packageName: string; title: string; description?: string; categories?: string; labels?: string }>();
  const tooLarge = file !== undefined && file.size > ARCHIVE_LIMIT;
  const submit = async () => {
    setBusy(true);
    try {
      let id = entryId;
      if (id === undefined || id === 'new') {
        const v = await form.validateFields();
        const created = await attempt(() => consoleApi.createEntry({ packageName: v.packageName.trim(), title: v.title.trim(), description: (v.description ?? '').trim(), categories: split(v.categories), labels: split(v.labels) }));
        if (created === undefined) return;
        id = created.entryId;
      }
      const meta = await attempt(() => uploadArchive(id!, reviewer!, file!, setProgress));
      if (meta !== undefined) {
        onUploaded(meta.versionId);
        onClose();
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} title="上传插件" onCancel={onClose} okText="上传" confirmLoading={busy}
      okButtonProps={{ disabled: entryId === undefined || file === undefined || tooLarge || reviewer === undefined, 'data-testid': 'upload-confirm' } as never} onOk={() => void submit()}>
      <Space orientation="vertical" style={{ width: '100%' }}>
        <Select aria-label="插件条目" style={{ width: '100%' }} value={entryId} onChange={setEntryId} placeholder="选择已有条目或新建"
          options={[...entries.map((e) => ({ value: e.entryId, label: `${displayText(e.title, 60)}（${e.packageName}）` })), { value: 'new', label: '新建条目' }]} data-testid="upload-entry" />
        {entryId === 'new' ? (
          <Form form={form} layout="vertical">
            <Form.Item name="packageName" label="根包名" rules={[{ required: true, message: '请填写根包名' }]}><Input /></Form.Item>
            <Form.Item name="title" label="标题" rules={[{ required: true, message: '请填写标题' }]}><Input maxLength={60} /></Form.Item>
            <Form.Item name="description" label="说明"><Input.TextArea maxLength={300} /></Form.Item>
            <Form.Item name="categories" label="分类（逗号分隔）"><Input /></Form.Item>
            <Form.Item name="labels" label="标签（逗号分隔）"><Input /></Form.Item>
          </Form>
        ) : null}
        <Upload beforeUpload={(f) => { setFile(f); return false; }} maxCount={1} accept=".tar,.gplugin,application/octet-stream" showUploadList={{ showRemoveIcon: true }} onRemove={() => setFile(undefined)}>
          <Button>选择归档文件</Button>
        </Upload>
        {tooLarge ? <Alert type="error" showIcon title="归档超过 64 MiB，不能上传" /> : null}
        <div>
          <Typography.Text>审核人：</Typography.Text>
          <ReviewerSelect exclude={[selfId]} value={reviewer} onChange={setReviewer} />
        </div>
        {busy ? <Progress percent={Math.round(progress * 100)} size="small" /> : null}
      </Space>
    </Modal>
  );
}
