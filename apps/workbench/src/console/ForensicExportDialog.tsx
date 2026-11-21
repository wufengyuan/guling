import { Alert, Button, Checkbox, Form, Input, InputNumber, Modal, Typography } from 'antd';
import { useState } from 'react';
import { admin, forensicPassword, type ForensicExportRequest } from '../api/admin.ts';
import { ApiError } from '../api/client.ts';

const FALLBACK_NAME = 'guling-forensic.glpkg';
const CASE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;

/** The server's file name from Content-Disposition, accepted only when it is a plain `.glpkg` name. */
export function packageFileName(disposition: string | null): string {
  const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition ?? '');
  if (!m) return FALLBACK_NAME;
  let name: string;
  try {
    name = decodeURIComponent(m[1]!.trim());
  } catch {
    return FALLBACK_NAME;
  }
  return /^[A-Za-z0-9._-]{1,160}\.glpkg$/.test(name) ? name : FALLBACK_NAME;
}

function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  // Revoked on the next tick: the click has handed the blob to the download by then.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function exportError(e: unknown): string {
  if (!(e instanceof ApiError)) return String(e);
  if (e.status === 413) return '包过大，请缩小检查点区间';
  if (e.status === 429) return '导出过于频繁或已有导出在进行，请稍后再试';
  if (e.status === 403) return '只有审计员（且不是租户管理员、不是平台管理员）可以导出取证包';
  if (e.status === 503) return '审计暂不可用，未导出';
  return e.message;
}

interface Values {
  fromCheckpoint?: number | null;
  toCheckpoint?: number | null;
  includeUnsignedTail?: boolean;
  caseRef: string;
}

interface Result {
  fileName: string;
  sha256: string;
  digestAlg: string;
  password: string;
}

/**
 * Spec 018 AC8: export the audit-scope forensic package. The password is generated here per export, sent only in the
 * request body, shown once after success and dropped with this component (the parent unmounts it on close).
 */
export function ForensicExportDialog({ latest, onClose }: { latest: number | null; onClose(): void }) {
  const [form] = Form.useForm<Values>();
  const toCheckpoint = Form.useWatch('toCheckpoint', form);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<Result>();
  const close = () => {
    setResult(undefined);
    setError(undefined);
    onClose();
  };
  const submit = async (v: Values) => {
    setBusy(true);
    setError(undefined);
    const password = forensicPassword();
    const to = typeof v.toCheckpoint === 'number' ? v.toCheckpoint : undefined;
    const input: ForensicExportRequest = {
      fromCheckpoint: v.fromCheckpoint ?? 0,
      ...(to === undefined ? { includeUnsignedTail: v.includeUnsignedTail !== false } : { toCheckpoint: to }),
      caseRef: v.caseRef.trim(),
      password,
    };
    try {
      const { blob, headers } = await admin.exportForensicPackage(input);
      const fileName = packageFileName(headers.get('Content-Disposition'));
      saveBlob(blob, fileName);
      // Spec 021: `<alg>:<hex>` (sha256 under intl, sm3 under sm); the legacy SHA-256 header as a fallback.
      const digest = headers.get('X-Guling-Package-Digest') ?? (headers.get('X-Guling-Package-Sha256') ? `sha256:${headers.get('X-Guling-Package-Sha256')}` : '');
      const [alg, hex] = digest.includes(':') ? (digest.split(':', 2) as [string, string]) : ['', ''];
      setResult({ fileName, sha256: hex, digestAlg: alg === 'sm3' ? 'SM3' : 'SHA-256', password });
    } catch (e) {
      setError(exportError(e));
    } finally {
      setBusy(false);
    }
  };
  if (result) {
    return (
      <Modal open title="取证包已导出" maskClosable={false} keyboard={false} onOk={close} onCancel={close} okText="我已记下" cancelButtonProps={{ style: { display: 'none' } }}>
        <p>
          已下载 <span className="gl-mono">{result.fileName}</span>。
        </p>
        <p>包的 {result.digestAlg} 摘要：</p>
        <Typography.Paragraph code data-testid="package-sha256" style={{ wordBreak: 'break-all' }}>
          {result.sha256 || '—'}
        </Typography.Paragraph>
        <p>包口令（只显示一次）：</p>
        <Typography.Paragraph copyable code data-testid="package-password">
          {result.password}
        </Typography.Paragraph>
        <Alert type="warning" showIcon title="口令与包分开传递；口令不会再次显示" />
      </Modal>
    );
  }
  return (
    <Modal open title="导出取证包" footer={null} maskClosable={false} onCancel={busy ? undefined : close}>
      <p className="gl-meta">取证包只含审计记录（实体以句柄出现），以浏览器生成的口令加密；导出写入审计。</p>
      <Form<Values> form={form} layout="vertical" initialValues={{ fromCheckpoint: 0, includeUnsignedTail: true }} onFinish={(v) => void submit(v)}>
        <Form.Item label="起点检查点" name="fromCheckpoint" extra="0 表示创世（从第一条审计记录起）">
          <InputNumber min={0} precision={0} style={{ width: 200 }} />
        </Form.Item>
        <Form.Item label="终点检查点" name="toCheckpoint" extra="留空表示最新检查点">
          <InputNumber min={0} precision={0} style={{ width: 200 }} placeholder={latest === null ? '最新' : `最新（#${latest}）`} />
        </Form.Item>
        <Form.Item name="includeUnsignedTail" valuePropName="checked">
          <Checkbox disabled={typeof toCheckpoint === 'number'}>附上最新检查点之后尚未签名的记录</Checkbox>
        </Form.Item>
        <Form.Item
          label="案件编号"
          name="caseRef"
          extra="填写案件或工单编号，不得填写姓名、病历号等个人信息"
          rules={[
            { required: true, message: '请输入案件或工单编号' },
            { pattern: CASE_REF, message: '只能使用字母、数字与 . _ / -，以字母或数字开头，最长 64 个字符' },
          ]}
        >
          <Input autoComplete="off" />
        </Form.Item>
        {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} data-testid="export-error" /> : null}
        <Button type="primary" htmlType="submit" loading={busy}>
          导出并下载
        </Button>
      </Form>
    </Modal>
  );
}
