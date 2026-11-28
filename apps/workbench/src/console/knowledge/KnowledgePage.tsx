// Spec 056 package B: 控制台 › 知识库 — per-space documents (text / Markdown intake, L0–L2), versions (a new version takes
// the old one out of search; old versions stay viewable), chunks with provenance, and a keyword search trial. Tenant
// admins see every active space, space owners their own (display only — the server decides every request).
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Empty, Input, List, Popconfirm, Select, Space, Table, Tabs, Tag, Typography, message } from 'antd';
import { useState } from 'react';
import { admin } from '../../api/admin.ts';
import { KB_MAX_BYTES, LEVEL_COLOR, LEVEL_TEXT, formatBytes, formatOfFile, kbApi, type KbDocument, type KbFormat, type KbLevel, type KbVersion } from '../../api/knowledge.ts';
import { formatDateTime } from '../../components/time.ts';
import { displayText, escapeInvisible } from '../../text/invisible.ts';
import { attempt, attemptOk } from '../shared.tsx';

const RULES = '只接受 UTF-8 文本或 Markdown（≤ 1 MB，按空行切段）。含身份证号、手机号、病历号等疑似真实标识的内容会被拒绝——知识库只能使用合成数据；L3 数据不允许入库。';
const pre = { whiteSpace: 'pre-wrap', margin: 0, fontFamily: 'inherit' } as const;

/** Upload a new document (with title and level) or a new version of one (content only). */
function UploadForm({ spaceId, documentId, onDone }: { spaceId: string; documentId?: string; onDone: () => void }) {
  const [title, setTitle] = useState('');
  const [level, setLevel] = useState<KbLevel>('L1');
  const [content, setContent] = useState('');
  const [format, setFormat] = useState<KbFormat | undefined>();
  const [busy, setBusy] = useState(false);
  const bytes = new TextEncoder().encode(content).length;
  const pick = async (file: File | undefined) => {
    if (file === undefined) return;
    if (file.size > KB_MAX_BYTES) return void message.error('文件超过 1 MB，请拆分后再上传');
    setContent(await file.text());
    setFormat(formatOfFile(file.name));
    if (documentId === undefined && title.trim() === '') setTitle(file.name.replace(/\.(md|markdown|txt)$/i, '').slice(0, 200));
  };
  const submit = async () => {
    setBusy(true);
    const done = await attempt(() => (documentId === undefined ? kbApi.create(spaceId, { title: title.trim(), level, content, ...(format ? { format } : {}) }) : kbApi.addVersion(documentId, { content, ...(format ? { format } : {}) })));
    setBusy(false);
    if (done === undefined) return;
    void message.success(documentId === undefined ? '已入库' : '已上传新版本');
    setContent('');
    setTitle('');
    setFormat(undefined);
    onDone();
  };
  return (
    <Card size="small" title={documentId === undefined ? '上传文档' : '上传新版本'} data-testid="kb-upload" style={{ marginBottom: 12 }}>
      <Space orientation="vertical" style={{ width: '100%' }}>
        <Typography.Text type="secondary">{RULES}</Typography.Text>
        {documentId === undefined ? (
          <Space wrap>
            <Input aria-label="文档标题" placeholder="标题" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} style={{ width: 320 }} />
            <Select<KbLevel>
              aria-label="数据级别"
              value={level}
              onChange={setLevel}
              style={{ width: 180 }}
              options={[...(['L0', 'L1', 'L2'] as const).map((l) => ({ value: l, label: LEVEL_TEXT[l] })), { value: 'L3' as KbLevel, label: 'L3（不允许入库）', disabled: true }]}
            />
          </Space>
        ) : null}
        <input type="file" aria-label="选择文件" accept=".md,.markdown,.txt,text/plain,text/markdown" onChange={(e) => void pick(e.target.files?.[0])} />
        <Input.TextArea aria-label="文档内容" placeholder="或在此粘贴文本 / Markdown" value={content} onChange={(e) => setContent(e.target.value)} autoSize={{ minRows: 4, maxRows: 12 }} />
        <Space>
          <Select<KbFormat | ''>
            aria-label="格式"
            value={format ?? ''}
            onChange={(v) => setFormat(v === '' ? undefined : v)}
            style={{ width: 160 }}
            options={[{ value: '', label: '格式：自动识别' }, { value: 'markdown', label: 'Markdown' }, { value: 'text', label: '纯文本' }]}
          />
          <Typography.Text type={bytes > KB_MAX_BYTES ? 'danger' : 'secondary'}>{formatBytes(bytes)}</Typography.Text>
          <Button type="primary" loading={busy} disabled={content.trim() === '' || bytes > KB_MAX_BYTES || (documentId === undefined && title.trim() === '')} onClick={() => void submit()}>
            {documentId === undefined ? '确认入库' : '上传新版本'}
          </Button>
        </Space>
      </Space>
    </Card>
  );
}

/** The chunks of one version with their provenance. */
function Chunks({ versionId }: { versionId: string }) {
  const q = useQuery({ queryKey: ['kb', 'chunks', versionId], queryFn: () => kbApi.chunks(versionId), retry: false });
  if (q.isError) return <Alert type="error" showIcon title="片段读取失败" />;
  return (
    <List
      size="small"
      loading={q.isLoading}
      header={q.data ? <span>{displayText(q.data.document.title)} · 第 {q.data.version.version} 版 · {q.data.chunks.length} 段</span> : null}
      dataSource={q.data?.chunks ?? []}
      renderItem={(c) => (
        <List.Item data-testid="kb-chunk">
          <div style={{ width: '100%' }}>
            <div className="gl-meta">
              第 {c.seq} 段{c.heading ? ` · ${displayText(c.heading, 120)}` : ''} · 字符 {c.start}–{c.end}
            </div>
            <pre style={pre}>{escapeInvisible(c.text)}</pre>
          </div>
        </List.Item>
      )}
    />
  );
}

function DocumentDetail({ spaceId, documentId, onChanged }: { spaceId: string; documentId: string; onChanged: () => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['kb', 'document', documentId], queryFn: () => kbApi.document(documentId), retry: false });
  const [versionId, setVersionId] = useState<string>();
  const [upload, setUpload] = useState(false);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['kb'] });
    onChanged();
  };
  if (q.isError) return <Alert type="error" showIcon title="文档读取失败" />;
  const d = q.data?.document;
  return (
    <Card size="small" data-testid="kb-detail" loading={q.isLoading} title={d ? displayText(d.title) : '文档'} style={{ marginTop: 12 }}
      extra={
        d?.status === 'active' ? (
          <Space>
            <Button size="small" onClick={() => setUpload((u) => !u)}>上传新版本</Button>
            <Popconfirm title="停用后该文档不再参与检索，版本仍可查看。确定停用？" onConfirm={() => void attemptOk(() => kbApi.retire(documentId)).then((ok) => ok && refresh())}>
              <Button size="small" danger>停用</Button>
            </Popconfirm>
          </Space>
        ) : (
          <Tag>已停用</Tag>
        )
      }>
      {upload && d ? <UploadForm spaceId={spaceId} documentId={d.id} onDone={() => (setUpload(false), refresh())} /> : null}
      <Table<KbVersion>
        rowKey="id"
        size="small"
        pagination={false}
        dataSource={q.data?.versions ?? []}
        columns={[
          { title: '版本', dataIndex: 'version', render: (v: number) => `第 ${v} 版` },
          { title: '格式', dataIndex: 'format', render: (f: KbFormat) => (f === 'markdown' ? 'Markdown' : '纯文本') },
          { title: '片段', dataIndex: 'chunkCount' },
          { title: '大小', dataIndex: 'bytes', render: formatBytes },
          { title: '上传时间', dataIndex: 'createdAt', render: formatDateTime },
          { title: '检索', dataIndex: 'current', render: (c: boolean) => (c ? <Tag color="green">检索中</Tag> : <Tag>已退出检索</Tag>) },
          { title: '操作', render: (_: unknown, v) => <Button size="small" type="link" onClick={() => setVersionId(v.id)}>查看片段</Button> },
        ]}
      />
      {versionId ? <Chunks versionId={versionId} /> : null}
    </Card>
  );
}

function DocumentsTab({ spaceId }: { spaceId: string }) {
  const qc = useQueryClient();
  const docs = useQuery({ queryKey: ['kb', 'documents', spaceId], queryFn: () => kbApi.documents(spaceId), retry: false });
  const [open, setOpen] = useState<string>();
  const [upload, setUpload] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['kb', 'documents', spaceId] });
  return (
    <div>
      <Space style={{ marginBottom: 12 }}>
        <Button type="primary" onClick={() => setUpload((u) => !u)}>上传文档</Button>
      </Space>
      {upload ? <UploadForm spaceId={spaceId} onDone={() => (setUpload(false), refresh())} /> : null}
      {docs.isError ? <Alert type="error" showIcon title="文档列表读取失败" style={{ marginBottom: 12 }} /> : null}
      <Table<KbDocument>
        rowKey="id"
        size="small"
        loading={docs.isLoading}
        dataSource={docs.data ?? []}
        pagination={{ pageSize: 20 }}
        locale={{ emptyText: '本空间的知识库还没有文档' }}
        columns={[
          { title: '标题', dataIndex: 'title', render: (t: string) => displayText(t, 80) },
          { title: '级别', dataIndex: 'level', render: (l: KbLevel) => <Tag color={LEVEL_COLOR[l]}>{LEVEL_TEXT[l]}</Tag> },
          { title: '当前版本', dataIndex: 'currentVersion', render: (v: number) => `第 ${v} 版` },
          { title: '片段', dataIndex: 'chunkCount' },
          { title: '大小', dataIndex: 'bytes', render: formatBytes },
          { title: '状态', dataIndex: 'status', render: (s: string) => (s === 'active' ? <Tag color="green">启用</Tag> : <Tag>已停用</Tag>) },
          { title: '更新时间', dataIndex: 'updatedAt', render: formatDateTime },
          { title: '操作', render: (_: unknown, d) => <Button size="small" type="link" onClick={() => setOpen(d.id)}>查看</Button> },
        ]}
      />
      {open ? <DocumentDetail key={open} spaceId={spaceId} documentId={open} onChanged={refresh} /> : null}
    </div>
  );
}

function SearchTab({ spaceId }: { spaceId: string }) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof kbApi.search>>>();
  const [busy, setBusy] = useState(false);
  const run = async (q: string) => {
    if (q.trim() === '') return;
    setBusy(true);
    const r = await attempt(() => kbApi.search(spaceId, q.trim()));
    setBusy(false);
    if (r) setResult(r);
  };
  return (
    <div>
      <Typography.Paragraph type="secondary">关键词检索（按空白切词，中文按两字切词），只检索启用文档的当前版本，取得分最高的 10 段并显示出处。智能体检索知识库的工具尚未开放。</Typography.Paragraph>
      <Input.Search aria-label="检索词" placeholder="如：高血压 随访" value={query} maxLength={200} onChange={(e) => setQuery(e.target.value)} onSearch={(v) => void run(v)} enterButton="检索" loading={busy} style={{ maxWidth: 480, marginBottom: 12 }} />
      {result ? (
        <List
          size="small"
          header={<span className="gl-meta">检索词：{result.terms.join('、')}</span>}
          locale={{ emptyText: '没有命中的片段' }}
          dataSource={result.hits}
          renderItem={(h) => (
            <List.Item data-testid="kb-hit">
              <div style={{ width: '100%' }}>
                <Space wrap size={4}>
                  <Typography.Text strong>{displayText(h.title, 80)}</Typography.Text>
                  <Tag color={LEVEL_COLOR[h.level]}>{LEVEL_TEXT[h.level]}</Tag>
                  <span className="gl-meta" data-testid="kb-hit-source">
                    出处：第 {h.version} 版 · 第 {h.seq} 段{h.heading ? ` · ${displayText(h.heading, 120)}` : ''} · 字符 {h.start}–{h.end} · 得分 {h.score}
                  </span>
                </Space>
                <pre style={pre}>{escapeInvisible(h.text)}</pre>
              </div>
            </List.Item>
          )}
        />
      ) : null}
    </div>
  );
}

export function KnowledgePage({ isAdmin, ownedSpaces }: { isAdmin: boolean; ownedSpaces: { id: string; name: string }[] }) {
  const all = useQuery({ queryKey: ['admin', 'spaces'], queryFn: admin.spaces, enabled: isAdmin });
  const spaces = isAdmin ? (all.data ?? []).filter((s) => s.status === 'active') : ownedSpaces;
  const [picked, setPicked] = useState<string>();
  const spaceId = picked ?? spaces[0]?.id;
  if (isAdmin && all.isError) return <Alert type="error" showIcon title="空间列表读取失败" />;
  if (spaces.length === 0) return all.isLoading ? null : <Empty description="没有可管理的空间" />;
  return (
    <div data-testid="knowledge-page">
      <Space style={{ marginBottom: 12 }}>
        <Typography.Title level={4} className="gl-serif" style={{ margin: 0 }}>
          知识库
        </Typography.Title>
        <span>空间</span>
        <Select style={{ width: 240 }} value={spaceId} onChange={setPicked} options={spaces.map((s) => ({ value: s.id, label: s.name }))} aria-label="空间" />
      </Space>
      {spaceId ? (
        <Tabs
          key={spaceId}
          items={[
            { key: 'documents', label: '文档', children: <DocumentsTab spaceId={spaceId} /> },
            { key: 'search', label: '检索试用', children: <SearchTab spaceId={spaceId} /> },
          ]}
        />
      ) : null}
    </div>
  );
}
