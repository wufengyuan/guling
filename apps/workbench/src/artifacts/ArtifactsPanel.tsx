// Spec 056 package D P1: the workbench's 产物 panel (opened from the sidebar). 已发布: the published artifacts the member
// may read (their own, their spaces' and the tenant's); 我的: their own artifacts in every state, with 申请发布 / 撤回.
// Content is shown as restricted Markdown (SafeMarkdown). The server decides visibility and every action.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Drawer, Empty, List, Segmented, Space, Tag, Typography, message } from 'antd';
import { useState } from 'react';
import { artifactsApi, SCOPE_TEXT, STATUS_TEXT, type Artifact, type ArtifactStatus } from '../api/artifacts.ts';
import { ApiError } from '../api/client.ts';
import { SafeMarkdown } from '../components/SafeMarkdown.tsx';
import { displayText } from '../text/invisible.ts';

const STATUS_COLOR: Record<ArtifactStatus, string> = { draft: 'default', pending: 'orange', published: 'green', rejected: 'red', withdrawn: 'default' };
const when = (iso: string) => new Date(iso).toLocaleString('zh-CN', { hour12: false });

function Detail({ id, mine, onChanged }: { id: string; mine: boolean; onChanged: () => void }) {
  const detail = useQuery({ queryKey: ['artifact', id], queryFn: () => artifactsApi.get(id), retry: false });
  const act = async (fn: () => Promise<Artifact>, done: string) => {
    try {
      await fn();
      void message.success(done);
      onChanged();
      void detail.refetch();
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    }
  };
  if (detail.isError) return <Typography.Text type="danger">产物读取失败或已不可见</Typography.Text>;
  const a = detail.data;
  if (a === undefined) return null;
  return (
    <div data-testid="wb-artifact-detail" style={{ marginTop: 12 }}>
      <Space wrap style={{ marginBottom: 8 }}>
        <Typography.Text strong>{displayText(a.title, 100)}</Typography.Text>
        <Tag color={STATUS_COLOR[a.status]}>{STATUS_TEXT[a.status]}</Tag>
        <span className="gl-meta">
          {SCOPE_TEXT[a.scope]}范围 · {a.authorName ? displayText(a.authorName, 40) : ''} · {when(a.updatedAt)}
          {a.model ? ` · ${a.model}` : ''}
        </span>
      </Space>
      {a.reviewNote ? <div className="gl-meta">退回意见：{displayText(a.reviewNote, 200)}</div> : null}
      <div style={{ border: '1px solid var(--gl-border, #e5e5e5)', borderRadius: 8, padding: 12, maxHeight: 360, overflow: 'auto' }}>
        <SafeMarkdown text={a.content ?? ''} breaks testId="wb-artifact-content" />
      </div>
      {mine ? (
        <Space style={{ marginTop: 8 }}>
          {a.scope !== 'private' && (a.status === 'draft' || a.status === 'rejected') ? (
            <Button size="small" type="primary" onClick={() => void act(() => artifactsApi.submit(a.id), '已申请发布')}>
              申请发布
            </Button>
          ) : null}
          {a.status === 'published' || a.status === 'pending' ? (
            <Button size="small" danger onClick={() => void act(() => artifactsApi.withdraw(a.id), '已撤回')}>
              撤回
            </Button>
          ) : null}
        </Space>
      ) : null}
    </div>
  );
}

export function ArtifactsPanel({ open, onClose }: { open: boolean; onClose(): void }) {
  const qc = useQueryClient();
  const [view, setView] = useState<'published' | 'mine'>('published');
  const [openId, setOpenId] = useState<string>();
  const list = useQuery({ queryKey: ['my-artifacts', view], queryFn: () => artifactsApi.list(view), enabled: open, retry: false });
  return (
    <Drawer open={open} onClose={onClose} title="产物" width={640} destroyOnHidden>
      <div data-testid="wb-artifacts">
        <Segmented
          value={view}
          onChange={(v) => (setView(v as 'published' | 'mine'), setOpenId(undefined))}
          options={[
            { value: 'published', label: '已发布' },
            { value: 'mine', label: '我的' },
          ]}
        />
        <div className="gl-meta" style={{ margin: '8px 0' }}>
          在对话中点回复下方的"沉淀为产物"即可沉淀；空间范围由空间负责人、全院范围由租户管理员审核。
        </div>
        {list.isError ? (
          <Empty description="产物读取失败" />
        ) : (
          <List
            size="small"
            dataSource={list.data ?? []}
            locale={{ emptyText: view === 'published' ? '还没有你可见的已发布产物' : '你还没有沉淀产物' }}
            renderItem={(a) => (
              <List.Item data-testid="wb-artifact-item" onClick={() => setOpenId(a.id)} style={{ cursor: 'pointer', background: a.id === openId ? 'var(--gl-hover, #f5f5f5)' : undefined }}>
                <Space wrap>
                  <span>{displayText(a.title, 80)}</span>
                  <Tag>{SCOPE_TEXT[a.scope]}</Tag>
                  {view === 'mine' ? <Tag color={STATUS_COLOR[a.status]}>{STATUS_TEXT[a.status]}</Tag> : null}
                  <span className="gl-meta">{when(a.updatedAt)}</span>
                </Space>
              </List.Item>
            )}
          />
        )}
        {openId !== undefined ? <Detail key={openId} id={openId} mine={view === 'mine'} onChanged={() => void qc.invalidateQueries({ queryKey: ['my-artifacts'] })} /> : null}
      </div>
    </Drawer>
  );
}
