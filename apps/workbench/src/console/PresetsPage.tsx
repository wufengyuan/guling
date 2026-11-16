// Spec 036 AC9 / AC10: review submitted drafts (non-author owner; tenant admin as fallback) and retire published presets.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Descriptions, Empty, Input, List, Select, Space, Tag, Typography, message } from 'antd';
import { useState } from 'react';
import { admin } from '../api/admin.ts';
import { ApiError, api, type PresetContent } from '../api/client.ts';

const text = (s: string) => (
  // Plain text only (arc42 8.7a).
  <pre style={{ whiteSpace: 'pre-wrap', margin: 0, fontFamily: 'inherit', maxHeight: 240, overflow: 'auto' }}>{s || '（无）'}</pre>
);

function Content({ c }: { c: PresetContent }) {
  return (
    <Descriptions size="small" column={1} bordered>
      <Descriptions.Item label="标题">{c.title}</Descriptions.Item>
      <Descriptions.Item label="描述">{c.description || '（无）'}</Descriptions.Item>
      <Descriptions.Item label="工具">{c.tools.join('、') || '（无）'}</Descriptions.Item>
      <Descriptions.Item label="模型">{[c.routes.orchestrator && `编排 ${c.routes.orchestrator}`, c.routes.executor && `执行 ${c.routes.executor}`].filter(Boolean).join('；') || '空间默认'}</Descriptions.Item>
      <Descriptions.Item label="说明全文">{text(c.instructions)}</Descriptions.Item>
    </Descriptions>
  );
}

export function PresetsPage({ isAdmin, ownedSpaces }: { isAdmin: boolean; ownedSpaces: { id: string; name: string }[] }) {
  const qc = useQueryClient();
  const all = useQuery({ queryKey: ['admin', 'spaces'], queryFn: admin.spaces, enabled: isAdmin });
  const spaces = isAdmin ? (all.data ?? []).filter((s) => s.status === 'active') : ownedSpaces;
  const [picked, setSpaceId] = useState<string>();
  const spaceId = picked ?? spaces[0]?.id;
  const [draftId, setDraftId] = useState<string>();
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [endSessions, setEndSessions] = useState(false);
  const reviews = useQuery({ queryKey: ['preset-reviews', spaceId], queryFn: () => api.presetReviews(spaceId!), enabled: spaceId !== undefined, retry: false });
  const review = useQuery({ queryKey: ['preset-review', spaceId, draftId], queryFn: () => api.presetReview(spaceId!, draftId!), enabled: spaceId !== undefined && draftId !== undefined, retry: false });
  const published = useQuery({ queryKey: ['space-presets', spaceId], queryFn: () => api.spacePresets(spaceId!), enabled: spaceId !== undefined, retry: false });
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      void message.success(ok);
      setDraftId(undefined);
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      void qc.invalidateQueries({ queryKey: ['preset-reviews'] });
      void qc.invalidateQueries({ queryKey: ['space-presets'] });
    }
  };
  if (spaces.length === 0) return <Empty description="没有可管理的空间" />;
  const r = review.data;
  return (
    <div data-testid="presets-page">
      <Space style={{ marginBottom: 12 }}>
        <span>空间</span>
        <Select style={{ width: 240 }} value={spaceId} onChange={(v) => (setSpaceId(v), setDraftId(undefined))} options={spaces.map((s) => ({ value: s.id, label: s.name }))} aria-label="空间" />
      </Space>
      <Typography.Title level={5}>待审核的 agent</Typography.Title>
      <List
        dataSource={reviews.data ?? []}
        locale={{ emptyText: reviews.isError ? '你不是该空间的审核人' : '没有待审核的草稿' }}
        renderItem={(item) => (
          <List.Item data-testid="review-item" actions={[<Button key="open" size="small" onClick={() => setDraftId(item.draftId)}>审核</Button>]}>
            <Space>
              <span>{item.title}</span>
              <Tag>{item.kind === 'new' ? `新建 ${item.name ?? ''}` : '修订'}</Tag>
              {item.fallback ? <Tag color="purple">租户管理员兜底审核</Tag> : null}
            </Space>
          </List.Item>
        )}
      />
      {r && r.content ? (
        <div data-testid="review-detail" style={{ margin: '12px 0' }}>
          <Alert type="warning" showIcon style={{ marginBottom: 8 }} title="说明不是安全边界：preset 仍可能压过空间与租户的软性规则（R99）。安全上必需的规则不要只写在说明里；请对照下方当前的空间与租户说明审核。" />
          {(r.issues ?? []).length > 0 ? <Alert type="error" showIcon title={(r.issues ?? []).map((i) => i.message).join('；')} style={{ marginBottom: 8 }} /> : null}
          <Space align="start" style={{ width: '100%' }}>
            <div style={{ flex: 1 }}>
              <Typography.Text strong>提交的内容</Typography.Text>
              <Content c={r.content} />
              <div style={{ marginTop: 6 }}>
                {(r.models ?? []).map((m) => (
                  <Tag key={m.name} color={m.egress ? 'orange' : 'green'}>
                    {m.name} · {m.egress ? '可能出域' : '域内'}
                  </Tag>
                ))}
              </div>
            </div>
            <div style={{ flex: 1 }}>
              <Typography.Text strong>当前发布版本</Typography.Text>
              {r.current ? <Content c={r.current} /> : <div>（新 preset）</div>}
              <Typography.Text strong>当前空间说明</Typography.Text>
              {text(r.spaceInstructions ?? '')}
              <Typography.Text strong>当前租户说明</Typography.Text>
              {text(r.tenantInstructions ?? '')}
            </div>
          </Space>
          <Space style={{ marginTop: 8 }}>
            <Button type="primary" onClick={() => void act(() => api.approvePreset(spaceId!, r.draftId, r.contentHash!), '已发布')}>
              批准发布
            </Button>
            <Input aria-label="退回意见" placeholder="退回意见" value={note} onChange={(e) => setNote(e.target.value)} style={{ width: 260 }} />
            <Button danger disabled={note.trim() === ''} onClick={() => void act(() => api.rejectPreset(spaceId!, r.draftId, note), '已退回')}>
              退回
            </Button>
          </Space>
        </div>
      ) : null}
      <Typography.Title level={5} style={{ marginTop: 16 }}>
        已发布的 agent
      </Typography.Title>
      <List
        dataSource={(published.data ?? []).filter((p) => p.name !== 'default')}
        locale={{ emptyText: published.isError ? '只有能进入该空间的成员可以查看' : '没有已发布的 agent' }}
        renderItem={(p) => (
          <List.Item data-testid="published-item">
            <Space wrap>
              <span>
                {p.title} · 第 {p.revision} 版（{p.name}）
              </span>
              <Input aria-label="停用原因" placeholder="停用原因" value={reason} onChange={(e) => setReason(e.target.value)} style={{ width: 200 }} />
              <Checkbox checked={endSessions} onChange={(e) => setEndSessions(e.target.checked)}>
                同时结束使用中的会话
              </Checkbox>
              <Button danger size="small" disabled={reason.trim() === '' || !p.presetId} onClick={() => void act(() => api.retirePreset(spaceId!, p.presetId!, reason, endSessions), '已停用')}>
                停用
              </Button>
            </Space>
          </List.Item>
        )}
      />
    </div>
  );
}

