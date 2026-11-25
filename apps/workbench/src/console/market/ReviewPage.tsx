import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Descriptions, Input, Modal, Select, Space, Table, Tag, Tooltip, Typography, message } from 'antd';
import { useState } from 'react';
import { ApiError, type Me } from '../../api/client.ts';
import { admin } from '../../api/admin.ts';
import { consoleApi, type ReviewSource, type VersionContent, type VersionMeta } from '../../api/admin-console.ts';
import { formatDateTime } from '../../components/time.ts';
import { displayText, escapeInvisible } from '../../text/invisible.ts';
import { ORIGIN_TEXT, REJECT_TEXT, STATE_TEXT, codeText } from '../codes.ts';
import { attemptOk } from '../shared.tsx';
import { FileViewer } from './FileViewer.tsx';
import { PromoteDialog, ReassignDialog, WithdrawDialog } from './dialogs.tsx';
import { reviewerLabel } from './ReviewQueue.tsx';

type Access = { tenantAdmin: boolean; platform: boolean };
type Triple = { name: string; version: string; integrity: string };
type Finding = { package: number; path: string; rule: string; count: number; location?: string };
type Hint = { kind: string; package: number; path?: string; detail?: string };
type Vuln = { id: string; severity: string; name: string; version: string; integrity?: string };
type Build = { name: string; version: string; integrity: string; scripts?: string[] };
type Decision = { id?: string; kind?: string; name?: string; version?: string; integrity?: string; [k: string]: unknown };

const HINT_TEXT: Record<string, string> = {
  executable: '含可执行内容', 'dsh-client': '使用 dsh.client（界面在工作台沙箱框架中运行）', 'dsh-commands': '斜杠命令', 'network-address': '网络地址或主机名', 'child-process': '子进程',
  'node-vm': 'node:vm', 'kernel-import': '导入 @deepseek-ai/*', 'build-script': '构建脚本', unscannable: '无法扫描的文件', 'bundled-code': '随包代码',
};
const same = (d: Decision, t: Triple) => d.name === t.name && d.version === t.version && d.integrity === t.integrity;
const pkgLabel = (t: Triple | undefined, i: number) => (t === undefined ? `包 #${i}` : `${t.name}@${t.version}（${t.integrity.slice(0, 16)}…）`);

/** Spec 049 AC6: the Chinese explanation of a review trial refusal (the four platform codes and the build refusal). */
export const REVIEW_TRIAL_ERRORS: Record<string, string> = {
  'review-trial-not-allowed': '本单位未把你列入平台审核试用名单，请联系本单位租户管理员',
  'review-trial-build-required': '该版本需要批准构建，不能在创作实例中试用',
  'review-trial-unavailable': '该版本没有当前内核版本的创作参考数据；待审版本不能重新检查，需以新版本号重新导入',
  'review-trial-conflict': '该版本的包与本单位可用的插件同名同版本但内容不同',
  'review-trial-forbidden': '只有被分配的审核人可以试用待审版本',
  'authoring-forbidden': '你不能进入该空间',
  'authoring-needs-local-tools': '该空间关闭了本地工具，不能创作插件',
};
export function reviewTrialErrorText(e: unknown): string {
  if (e instanceof ApiError && REVIEW_TRIAL_ERRORS[e.code] !== undefined) {
    const details = e.code === 'review-trial-conflict' && Array.isArray(e.details) && e.details.length > 0 ? `：${e.details.map((d) => displayText(String(d), 120)).join('、')}` : '';
    return `${REVIEW_TRIAL_ERRORS[e.code]}${details}`;
  }
  return e instanceof Error ? e.message : String(e);
}

/** AC6: why the decision buttons are unavailable, or undefined when the caller may decide. */
export function decisionBlock(meta: Pick<VersionMeta, 'submittedBy' | 'reviewerId' | 'state'>, selfId: string): string | undefined {
  if (meta.submittedBy === selfId) return '你是提交者，不能审核自己的版本';
  if (meta.reviewerId !== selfId) return '你不是该版本的审核人';
  if (meta.state !== 'pending-review') return '版本不在待审核状态';
  return undefined;
}

/** Sensitive findings grouped by package (rule, location, count — never the matched text) with their exemption state. */
export function SensitiveFindings({ content, rootName }: { content: VersionContent; rootName: string }) {
  const intake = content.intake as { findings?: Finding[] };
  const packages = (content.packages ?? []) as Triple[];
  const decisions = content.inheritedDecisions as Decision[];
  const findings = intake.findings ?? [];
  if (findings.length === 0) return <Typography.Text type="secondary">没有敏感数据命中</Typography.Text>;
  const byPkg = new Map<number, Finding[]>();
  for (const f of findings) byPkg.set(f.package, [...(byPkg.get(f.package) ?? []), f]);
  return (
    <Space orientation="vertical" style={{ width: '100%' }} data-testid="sensitive-findings">
      {[...byPkg].map(([i, list]) => {
        const t = packages[i];
        const root = t?.name === rootName;
        const exemption = t === undefined ? undefined : decisions.find((d) => d.kind === 'sensitive-exemption' && same(d, t));
        return (
          <div key={i} data-testid="sensitive-package">
            <Typography.Text strong className="gl-mono">{pkgLabel(t, i)}</Typography.Text>{' '}
            {root ? <Tag color="red">根包命中不可豁免</Tag> : exemption ? <Tag color="green">已由平台豁免（豁免记录 {String(exemption.id ?? '').slice(0, 8)}）</Tag> : <Tag color="orange">待平台决定</Tag>}
            <Table size="small" pagination={false} rowKey={(f) => `${f.rule}:${f.path}`} dataSource={list}
              columns={[{ title: '规则', dataIndex: 'rule' }, { title: '位置', render: (_: unknown, f: Finding) => <span className="gl-mono">{escapeInvisible(f.path)}</span> }, { title: '次数', dataIndex: 'count' }]} />
          </div>
        );
      })}
    </Space>
  );
}

function IntakeSummary({ content, meta }: { content: VersionContent; meta: VersionMeta }) {
  const intake = content.intake as { outcome?: string; codes?: string[]; hints?: Hint[]; vulns?: Vuln[]; builds?: Build[]; classification?: { executable?: boolean; reasons?: string[] }; requests?: Decision[] };
  const packages = (content.packages ?? []) as Triple[];
  const decisions = content.inheritedDecisions as Decision[];
  const checks = [
    { item: '结论', value: intake.outcome === 'rejected' ? '拒绝' : intake.outcome === 'needs-decision' ? '待平台决定' : intake.outcome === 'pending-review' ? '通过' : (intake.outcome ?? '—') },
    ...(intake.codes ?? []).map((c) => ({ item: '原因', value: codeText(REJECT_TEXT, c) })),
    ...(meta.rejectCode ? [{ item: '拒绝码', value: codeText(REJECT_TEXT, meta.rejectCode) }] : []),
  ];
  return (
    <Space orientation="vertical" style={{ width: '100%' }}>
      <Typography.Title level={5}>入库检查</Typography.Title>
      <Table size="small" pagination={false} rowKey={(r) => `${r.item}:${r.value}`} dataSource={checks} columns={[{ title: '项', dataIndex: 'item', width: 100 }, { title: '结论', dataIndex: 'value' }]} data-testid="intake-checks" />
      <Typography.Title level={5}>敏感数据扫描</Typography.Title>
      <SensitiveFindings content={content} rootName={meta.packageName} />
      <Typography.Title level={5}>审核提示</Typography.Title>
      {intake.classification?.executable ? <Alert type="warning" showIcon title={`含可执行内容：${(intake.classification.reasons ?? []).map((r) => displayText(r, 80)).join('、') || '—'}`} /> : null}
      <Table size="small" pagination={false} rowKey={(h) => `${h.kind}:${h.package}:${h.path ?? ''}:${h.detail ?? ''}`} dataSource={intake.hints ?? []} data-testid="intake-hints"
        columns={[
          { title: '提示', render: (_: unknown, h: Hint) => codeText(HINT_TEXT, h.kind) },
          { title: '包', render: (_: unknown, h: Hint) => <span className="gl-mono">{pkgLabel(packages[h.package], h.package)}</span> },
          { title: '位置', render: (_: unknown, h: Hint) => <span className="gl-mono">{escapeInvisible(h.path ?? '')}</span> },
          { title: '内容', render: (_: unknown, h: Hint) => <span className="gl-mono">{escapeInvisible(h.detail ?? '')}</span> },
        ]} />
      <Typography.Title level={5}>漏洞</Typography.Title>
      <Table size="small" pagination={false} rowKey={(v) => `${v.id}:${v.name}`} dataSource={intake.vulns ?? []} data-testid="intake-vulns"
        columns={[
          { title: '编号', dataIndex: 'id' }, { title: '级别', dataIndex: 'severity' }, { title: '所在包', render: (_: unknown, v: Vuln) => `${v.name}@${v.version}` },
          { title: '接受记录', render: (_: unknown, v: Vuln) => (decisions.some((d) => d.kind === 'vuln-acceptance' && d.name === v.name && d.version === v.version) ? '已接受' : '—') },
        ]} />
      <Typography.Title level={5}>构建脚本</Typography.Title>
      <Table size="small" pagination={false} rowKey={(b) => `${b.name}@${b.version}`} dataSource={intake.builds ?? []} data-testid="intake-builds"
        columns={[
          { title: '包', render: (_: unknown, b: Build) => <span className="gl-mono">{`${b.name}@${b.version}`}</span> },
          { title: '脚本', render: (_: unknown, b: Build) => (b.scripts ?? []).join('、') },
          { title: '批准状态', render: (_: unknown, b: Build) => (decisions.some((d) => d.kind === 'build-approval' && same(d, b)) ? <Tag color="green">已批准构建</Tag> : <Tag color="orange">待平台批准</Tag>) },
        ]} />
      <Typography.Title level={5}>继承的包决定</Typography.Title>
      <Table size="small" pagination={false} rowKey={(d) => String(d.id)} dataSource={decisions} data-testid="inherited-decisions"
        columns={[{ title: '类别', dataIndex: 'kind' }, { title: '包', render: (_: unknown, d: Decision) => `${d.name ?? ''}@${d.version ?? ''}` }, { title: '决定', render: (_: unknown, d: Decision) => String(d.id ?? '').slice(0, 8) }]} />
      {content.promotion ? <Alert type="info" showIcon title={`晋升来源：租户版本 ${String((content.promotion as Record<string, unknown>).sourceVersionId ?? '').slice(0, 8)}，署名 ${String((content.promotion as Record<string, unknown>).attribution ?? '')}`} /> : null}
    </Space>
  );
}

function FileList({ source, meta, content }: { source: ReviewSource; meta: VersionMeta; content: VersionContent }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<{ package: string; version: string; path: string; sha256: string }>();
  const file = useQuery({ queryKey: ['console', 'file', source, meta.versionId, open?.package, open?.version, open?.path], queryFn: () => consoleApi.file(source, meta.versionId, { package: open!.package, version: open!.version, path: open!.path }), enabled: open !== undefined, retry: false });
  const files = content.files.filter((f) => q === '' || `${f.package} ${f.path}`.includes(q));
  return (
    <>
      <Input.Search aria-label="搜索文件" placeholder="按包或路径搜索" allowClear onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 360, marginBottom: 8 }} />
      <Table size="small" rowKey={(f) => `${f.package}@${f.version}/${f.path}`} dataSource={files} pagination={false} virtual scroll={{ y: 360 }} data-testid="file-list"
        onRow={(f) => ({ onClick: () => setOpen({ package: f.package, version: f.version, path: f.path, sha256: f.sha256 }), style: { cursor: 'pointer' } })}
        columns={[
          { title: '包', render: (_: unknown, f: VersionContent['files'][number]) => <span className="gl-mono">{`${f.package}@${f.version}`}</span> },
          { title: '路径', render: (_: unknown, f: VersionContent['files'][number]) => <span className="gl-mono">{escapeInvisible(f.path)}</span> },
          { title: '大小', dataIndex: 'size', width: 90 },
          { title: '杂凑', render: (_: unknown, f: VersionContent['files'][number]) => <span className="gl-mono">{f.sha256.slice(0, 12)}</span>, width: 120 },
        ]} />
      <Modal open={open !== undefined} title="文件内容（纯文本）" width={900} footer={null} onCancel={() => setOpen(undefined)}>
        {file.isError ? <Alert type="error" showIcon title={file.error instanceof Error ? file.error.message : '读取失败'} /> : file.data && open ? <FileViewer path={open.path} sha256={open.sha256} file={file.data} /> : null}
      </Modal>
    </>
  );
}

export function ReviewPage({ source, versionId, me, access }: { source: ReviewSource; versionId: string; me: Me; access: Access; onOpen?: (s: ReviewSource, id: string) => void }) {
  const qc = useQueryClient();
  const view = useQuery({
    queryKey: ['console', 'version', source, versionId], queryFn: () => consoleApi.version(source, versionId), retry: false,
    refetchInterval: (q) => (q.state.data?.meta.state === 'checking' ? 5000 : false),
  });
  const members = useQuery({ queryKey: ['admin', 'members'], queryFn: admin.members, retry: false, enabled: source === 'tenant' });
  const [dialog, setDialog] = useState<'approve' | 'return' | 'trial' | 'reassign' | 'withdraw' | 'promote'>();
  const [comment, setComment] = useState('');
  const [trialSpace, setTrialSpace] = useState<string>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['console'] });
  if (view.isError) return <Alert type="error" showIcon title={view.error instanceof Error ? view.error.message : '读取失败'} action={<Button size="small" onClick={() => void view.refetch()}>重试</Button>} data-testid="review-error" />;
  if (view.data === undefined) return null;
  const { meta, content } = view.data;
  const names = new Map((members.data ?? []).map((m) => [m.id, displayText(m.displayName, 40)]));
  const block = decisionBlock(meta, me.member.id);
  const maintainer = source === 'tenant' ? access.tenantAdmin : source === 'platform' ? access.platform : false;
  // Spec 049 AC6: the current reviewer of a pending tenant (non-fallback) or platform version; fallback reviews have no trial.
  const trialOffered = (source === 'tenant' && !meta.fallbackReview) || source === 'platform';
  const trialAllowed = trialOffered && block === undefined;
  const decide = async (decision: 'approve' | 'return') => {
    try {
      await consoleApi.decide(source, versionId, { decision, archiveSha256: meta.sha256, ...(decision === 'return' ? { comment: comment.trim() } : {}) });
      setDialog(undefined);
      refresh();
    } catch (e) {
      void message.error(e instanceof ApiError && e.code === 'archive-sha-mismatch' ? '版本内容已变化，请刷新后重新审核' : e instanceof Error ? e.message : String(e));
    }
  };
  const trial = async () => {
    try {
      await consoleApi.reviewTrial(trialSpace!, versionId, source === 'platform' ? 'platform' : undefined);
      setDialog(undefined);
      Modal.success({ title: '已加入试用集，在工作台新建创作会话即可试用', content: <a href="#/workbench">前往工作台</a> });
    } catch (e) {
      void message.error(reviewTrialErrorText(e));
    }
  };
  const recheckable = meta.state === 'needs-decision' || (meta.state === 'rejected' && ['vulndb-unavailable', 'intake-timeout', 'intake-crash', 'reference-failed', 'intake-unavailable'].includes(meta.rejectCode ?? ''));
  return (
    <div data-testid="review-page">
      <Typography.Title level={4} className="gl-serif">{displayText(meta.entryTitle, 60)}</Typography.Title>
      <Descriptions size="small" column={2} bordered data-testid="review-header"
        items={[
          { key: 'pkg', label: '根包名', children: <span className="gl-mono">{meta.packageName}</span> },
          { key: 'ver', label: '版本', children: meta.version ?? '—' },
          { key: 'state', label: '状态', children: <Tag data-testid="review-state">{codeText(STATE_TEXT, meta.state)}</Tag> },
          { key: 'origin', label: '来源', children: meta.origin ? codeText(ORIGIN_TEXT, meta.origin) : '—' },
          { key: 'sub', label: '提交者', children: meta.submittedBy === me.member.id ? '本人' : (names.get(meta.submittedBy) ?? meta.submittedBy.slice(0, 8)) },
          { key: 'rev', label: '审核人', children: <span data-testid="review-reviewer">{reviewerLabel(meta, me.member.id, names)}</span> },
          { key: 'at', label: '提交时间', children: formatDateTime(meta.createdAt) },
          { key: 'dec', label: '决定时间', children: meta.decidedAt ? formatDateTime(meta.decidedAt) : '—' },
          { key: 'sha', label: '归档杂凑', children: <Typography.Text className="gl-mono" copyable={{ text: meta.sha256 }}>{meta.sha256.slice(0, 12)}</Typography.Text> },
        ]} />
      {source !== 'fallback' && meta.sourceReviewTainted === true ? (
        <Alert type="warning" showIcon style={{ marginTop: 12 }} data-testid="review-tainted"
          title={source === 'platform' ? '该版本晋升自审核污染期间打包的对话创作版本：打包时作者的创作实例装有审核试用项，打包内容可能被审核中的代码改写过' : '该版本打包时作者的创作实例装有审核试用项，打包内容可能被审核中的代码改写过'} />
      ) : null}
      <Space wrap style={{ margin: '12px 0' }} data-testid="review-actions">
        <Tooltip title={block}><Button type="primary" disabled={block !== undefined} onClick={() => setDialog('approve')} data-testid="approve">批准</Button></Tooltip>
        <Tooltip title={block}><Button disabled={block !== undefined} onClick={() => setDialog('return')} data-testid="return">退回</Button></Tooltip>
        {trialOffered ? (
          <Tooltip title={block}><Button disabled={!trialAllowed} onClick={() => setDialog('trial')} data-testid="trial">在创作实例中试用</Button></Tooltip>
        ) : (
          <Typography.Text type="secondary" data-testid="no-trial">兜底审核暂不支持在创作实例中试用，请依据审核页内容审核</Typography.Text>
        )}
        {block !== undefined ? <Typography.Text type="secondary" data-testid="decision-block">{block}</Typography.Text> : null}
        {maintainer && source !== 'fallback' && ['checking', 'needs-decision', 'pending-review'].includes(meta.state) ? <Button onClick={() => setDialog('reassign')}>改派审核人</Button> : null}
        {maintainer && source !== 'fallback' && recheckable ? <Button onClick={() => void attemptOk(() => consoleApi.recheck(source, versionId)).then((ok) => ok && refresh())}>重新检查</Button> : null}
        {maintainer && source !== 'fallback' && ['published', 'withdrawn'].includes(meta.state) ? <Button danger onClick={() => setDialog('withdraw')} data-testid="withdraw">撤回</Button> : null}
        {source === 'tenant' && access.tenantAdmin && meta.state === 'published' ? <Button onClick={() => setDialog('promote')} data-testid="promote">提交到平台市场</Button> : null}
      </Space>
      {meta.state === 'checking' ? <Alert type="info" showIcon title="入库检查中，每 5 秒刷新" style={{ marginBottom: 12 }} /> : null}
      {content === null ? (
        <Alert type="info" showIcon title="内容只对提交者与被分配的审核人可见" data-testid="content-hidden" />
      ) : (
        <Space orientation="vertical" style={{ width: '100%' }}>
          <IntakeSummary content={content} meta={meta} />
          <Typography.Title level={5}>文件清单</Typography.Title>
          <FileList source={source} meta={meta} content={content} />
          <Typography.Title level={5}>参考行</Typography.Title>
          <Typography.Text type="secondary">一致性数据，不是审核依据</Typography.Text>
          <Table size="small" pagination={false} rowKey={(r) => r.key} data-testid="reference-rows"
            dataSource={Object.entries(content.referenceRows as Record<string, Record<string, unknown[]>>).flatMap(([k, byPolicy]) => Object.entries(byPolicy ?? {}).map(([policy, rows]) => ({ key: `${k}/${policy}`, kernel: k, policy, n: Array.isArray(rows) ? rows.length : 0 })))}
            columns={[{ title: '内核版本', dataIndex: 'kernel' }, { title: '能力策略', dataIndex: 'policy' }, { title: '行数', dataIndex: 'n' }]} />
        </Space>
      )}
      <Modal open={dialog === 'approve'} title="批准版本" okText="批准" onCancel={() => setDialog(undefined)} onOk={() => void decide('approve')} okButtonProps={{ 'data-testid': 'approve-confirm' } as never}>
        <Typography.Paragraph>批准后该版本发布到{source === 'platform' ? '平台' : '本单位'}市场。归档杂凑：<span className="gl-mono">{meta.sha256.slice(0, 12)}</span></Typography.Paragraph>
      </Modal>
      <Modal open={dialog === 'return'} title="退回版本" okText="退回" onCancel={() => setDialog(undefined)} onOk={() => void decide('return')} okButtonProps={{ disabled: comment.trim().length < 1 || comment.length > 500, 'data-testid': 'return-confirm' } as never}>
        <Input.TextArea aria-label="退回意见" maxLength={500} value={comment} onChange={(e) => setComment(e.target.value)} placeholder="意见（必填，不要填写患者信息）" />
      </Modal>
      <Modal open={dialog === 'trial'} title="在创作实例中试用" okText="加入试用" onCancel={() => setDialog(undefined)} onOk={() => void trial()} okButtonProps={{ disabled: trialSpace === undefined, 'data-testid': 'trial-confirm' } as never}>
        <Typography.Paragraph type="secondary">选择本人可进入且开启了本地工具的空间。{source === 'platform' ? '平台待审版本只在本人所属单位、本人的创作实例中运行，须本单位租户管理员已把你列入平台审核试用名单。' : ''}</Typography.Paragraph>
        {me.spaces.length === 0 ? <Alert type="info" showIcon title="你在本单位没有可用于创作的空间" data-testid="trial-no-space" /> : (
          <Select aria-label="试用空间" style={{ width: '100%' }} value={trialSpace} onChange={setTrialSpace} options={me.spaces.map((s) => ({ value: s.id, label: displayText(s.name, 40) }))} data-testid="trial-space" />
        )}
      </Modal>
      {dialog === 'reassign' && source !== 'fallback' ? <ReassignDialog open source={source} meta={meta} selfId={me.member.id} onClose={() => setDialog(undefined)} onDone={refresh} /> : null}
      {dialog === 'withdraw' && source !== 'fallback' ? <WithdrawDialog open source={source} versionId={versionId} onClose={() => setDialog(undefined)} onDone={refresh} /> : null}
      {dialog === 'promote' ? <PromoteDialog open versionId={versionId} onClose={() => setDialog(undefined)} onDone={refresh} /> : null}
    </div>
  );
}
