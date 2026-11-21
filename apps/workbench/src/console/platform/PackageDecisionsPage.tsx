import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Checkbox, DatePicker, Input, Modal, Popconfirm, Space, Table, Tabs, Tag, Tooltip, Typography } from 'antd';
import { useState } from 'react';
import { consoleApi, type PackageDecision, type PackageRequest } from '../../api/admin-console.ts';
import type { Me } from '../../api/client.ts';
import { formatDateTime } from '../../components/time.ts';
import { escapeInvisible } from '../../text/invisible.ts';
import { DECISION_KIND_TEXT, DECISION_STATUS_TEXT, codeText } from '../codes.ts';
import { attempt, attemptOk } from '../shared.tsx';
import { LoadError } from './pages.tsx';

type Finding = { rule?: string; path?: string; location?: string; count?: number };

/** The reviewed findings of an exemption request: rule, location and count only (the matched text never exists here). */
export function findingsOf(detail: Record<string, unknown>): Finding[] {
  return Array.isArray(detail.findings) ? (detail.findings as Finding[]).map((f) => ({ rule: f.rule, path: f.path, location: f.location, count: f.count })) : [];
}

export function requestContent(r: Pick<PackageRequest, 'kind' | 'detail'>): string {
  if (r.kind === 'build-approval') return `脚本：${(Array.isArray(r.detail.scripts) ? r.detail.scripts : []).join('、')}`;
  if (r.kind === 'vuln-acceptance') return `漏洞：${String(r.detail.id ?? '')}（${String(r.detail.severity ?? '')}）`;
  return findingsOf(r.detail).map((f) => `${f.rule ?? ''} @ ${escapeInvisible(f.path ?? '')} × ${f.count ?? 0}`).join('；');
}

/**
 * AC9: establish a decision from a request. The exemption's detail is taken unchanged from the request (not editable); the
 * reviewed findings are shown in full and must be acknowledged; a vulnerability acceptance needs a compensating control and
 * an expiry within 90 days.
 */
export function DecisionForm({ request, onClose, onDone }: { request: PackageRequest; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [control, setControl] = useState('');
  const [expires, setExpires] = useState<{ toISOString(): string; valueOf(): number }>();
  const [reviewed, setReviewed] = useState(false);
  const findings = findingsOf(request.detail);
  const vuln = request.kind === 'vuln-acceptance';
  const exempt = request.kind === 'sensitive-exemption';
  const valid = reason.trim() !== '' && (!vuln || (control.trim() !== '' && expires !== undefined)) && (!exempt || reviewed);
  const submit = () => void attempt(() => consoleApi.createDecision({
    kind: request.kind, name: request.name, version: request.version, integrity: request.integrity, detail: request.detail, reason: reason.trim(),
    ...(vuln ? { compensatingControl: control.trim(), expiresAt: expires!.toISOString() } : {}),
  })).then((r) => { if (r) { onDone(); onClose(); } });
  return (
    <Modal open title={`建立决定：${codeText(DECISION_KIND_TEXT, request.kind)}`} okText="建立" onCancel={onClose} onOk={submit} okButtonProps={{ disabled: !valid, 'data-testid': 'decision-submit' } as never} width={720}>
      <Space orientation="vertical" style={{ width: '100%' }}>
        <Typography.Text className="gl-mono">{request.name}@{request.version}（{request.integrity.slice(0, 16)}…）</Typography.Text>
        {exempt ? (
          <>
            <Typography.Text strong>你审阅过的命中清单（不可编辑，不显示命中文本）</Typography.Text>
            <Table size="small" pagination={false} rowKey={(f) => `${f.rule}:${f.path}`} dataSource={findings} data-testid="decision-findings"
              columns={[{ title: '规则', dataIndex: 'rule' }, { title: '位置', render: (_: unknown, f: Finding) => <span className="gl-mono">{escapeInvisible(f.path ?? f.location ?? '')}</span> }, { title: '次数', dataIndex: 'count' }]} />
            <Checkbox checked={reviewed} onChange={(e) => setReviewed(e.target.checked)} data-testid="decision-reviewed">已逐条审阅</Checkbox>
          </>
        ) : (
          <Typography.Text>{requestContent(request)}</Typography.Text>
        )}
        <Input.TextArea aria-label="理由" placeholder="理由（必填，不要填写患者信息）" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        {vuln ? (
          <>
            <Input.TextArea aria-label="补偿控制" placeholder="补偿控制（必填）" maxLength={500} value={control} onChange={(e) => setControl(e.target.value)} />
            <DatePicker aria-label="到期日" placeholder="到期日（90 天内）" onChange={(d) => setExpires(d ?? undefined)}
              disabledDate={(d) => d.valueOf() <= Date.now() || d.valueOf() > Date.now() + 90 * 86_400_000} />
          </>
        ) : null}
      </Space>
    </Modal>
  );
}

/** AC9: open requests and established decisions (second confirmation by another platform admin; revoke asks first). */
export function PackageDecisionsPage({ me }: { me: Me }) {
  const qc = useQueryClient();
  const requests = useQuery({ queryKey: ['console', 'package-requests'], queryFn: consoleApi.packageRequests, retry: false });
  const decisions = useQuery({ queryKey: ['console', 'package-decisions'], queryFn: consoleApi.packageDecisions, retry: false });
  const [deciding, setDeciding] = useState<PackageRequest>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['console'] });
  return (
    <div>
      <Typography.Title level={4} className="gl-serif">包决定</Typography.Title>
      <Tabs
        items={[
          {
            key: 'requests', label: `待决定的请求（${requests.data?.length ?? 0}）`,
            children: requests.isError ? <LoadError q={requests} /> : (
              <Table<PackageRequest> rowKey={(r) => `${r.kind}:${r.name}@${r.version}:${r.detailSha256}`} size="small" loading={requests.isLoading} pagination={false} dataSource={requests.data ?? []} data-testid="package-requests"
                columns={[
                  { title: '类别', render: (_: unknown, r: PackageRequest) => codeText(DECISION_KIND_TEXT, r.kind) },
                  { title: '包', render: (_: unknown, r: PackageRequest) => <span className="gl-mono">{r.name}@{r.version}（{r.integrity.slice(0, 16)}）</span> },
                  { title: '内容', render: (_: unknown, r: PackageRequest) => <span className="gl-mono">{requestContent(r)}</span> },
                  { title: '首次 / 最近', render: (_: unknown, r: PackageRequest) => `${formatDateTime(r.firstAt)} / ${formatDateTime(r.lastAt)}` },
                  { title: '次数', dataIndex: 'count' },
                  { title: '操作', render: (_: unknown, r: PackageRequest) => <Button size="small" type="primary" onClick={() => setDeciding(r)} data-testid="decide-open">建立决定</Button> },
                ]} />
            ),
          },
          {
            key: 'decisions', label: '已建立的决定',
            children: decisions.isError ? <LoadError q={decisions} /> : (
              <Table<PackageDecision> rowKey="id" size="small" loading={decisions.isLoading} pagination={false} dataSource={decisions.data ?? []} data-testid="package-decisions"
                columns={[
                  { title: '类别', render: (_: unknown, d: PackageDecision) => codeText(DECISION_KIND_TEXT, d.kind) },
                  { title: '包', render: (_: unknown, d: PackageDecision) => <span className="gl-mono">{d.name}@{d.version}</span> },
                  { title: '理由', dataIndex: 'reason' },
                  { title: '决定', render: (_: unknown, d: PackageDecision) => `${d.decidedBy === me.member.id ? '本人' : d.decidedBy.slice(0, 8)} · ${formatDateTime(d.decidedAt)}` },
                  { title: '到期', render: (_: unknown, d: PackageDecision) => (d.expiresAt ? formatDateTime(d.expiresAt) : '—') },
                  { title: '状态', render: (_: unknown, d: PackageDecision) => <Tag color={d.status === 'effective' ? 'green' : d.status === 'awaiting-confirmation' ? 'orange' : 'default'}>{codeText(DECISION_STATUS_TEXT, d.status)}</Tag> },
                  { title: '第二确认', render: (_: unknown, d: PackageDecision) => (d.secondApprover ? d.secondApprover.slice(0, 8) : '—') },
                  {
                    title: '操作',
                    render: (_: unknown, d: PackageDecision) => (
                      <Space>
                        {d.status === 'awaiting-confirmation' ? (
                          <Tooltip title={d.decidedBy === me.member.id ? '决定人不能自己确认' : undefined}>
                            <Button size="small" disabled={d.decidedBy === me.member.id} onClick={() => void attemptOk(() => consoleApi.confirmDecision(d.id)).then((ok) => ok && refresh())} data-testid="decision-confirm">确认</Button>
                          </Tooltip>
                        ) : null}
                        {d.revokedAt === null ? (
                          <Popconfirm title="撤销后依赖它的已发布版本将暂停安装。确定？" onConfirm={() => void attemptOk(() => consoleApi.revokeDecision(d.id)).then((ok) => ok && refresh())}>
                            <Button size="small" danger>撤销</Button>
                          </Popconfirm>
                        ) : null}
                      </Space>
                    ),
                  },
                ]} />
            ),
          },
        ]}
      />
      {deciding ? <DecisionForm request={deciding} onClose={() => setDeciding(undefined)} onDone={refresh} /> : null}
      <Alert type="info" showIcon style={{ marginTop: 12 }} title="豁免与构建批准只适用于与公共注册表发布版本一致的依赖包；根包与登记的标识格式的命中不可豁免。" />
    </div>
  );
}
