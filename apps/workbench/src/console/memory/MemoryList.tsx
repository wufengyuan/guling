// Spec 056 package C: one scope's memory items — add (a manager's item is confirmed at once, anyone else's is a
// candidate), confirm / reject candidates, edit, delete. Plain text only; the server decides every action.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Input, List, Popconfirm, Space, Tag, Typography, message } from 'antd';
import { useState } from 'react';
import { MEMORY_MAX_CHARS, memoryApi, memoryKey, type MemoryItem, type MemoryScope } from '../../api/memory.ts';
import { displayText } from '../../text/invisible.ts';
import { attempt, attemptOk } from '../shared.tsx';

const time = (s: string) => new Date(s).toLocaleString('zh-CN', { hour12: false });

type ExtraAction = { label: string; onClick: (item: MemoryItem) => void };

function Item({ item, onChanged, extra }: { item: MemoryItem; onChanged: () => void; extra?: ExtraAction }) {
  const [editing, setEditing] = useState<string>();
  const save = async () => {
    if (editing === undefined) return;
    if ((await attempt(() => memoryApi.update(item.id, editing, item.revision))) !== undefined) {
      void message.success('已保存');
      setEditing(undefined);
      onChanged();
    }
  };
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    if (await attemptOk(fn)) {
      void message.success(ok);
      onChanged();
    }
  };
  const actions = [
    ...(extra !== undefined && editing === undefined ? [<Button key="extra" size="small" onClick={() => extra.onClick(item)}>{extra.label}</Button>] : []),
    ...(item.canConfirm
      ? [
          <Button key="confirm" size="small" type="primary" onClick={() => void act(() => memoryApi.confirm(item.id, item.revision), '已确认，新会话生效')}>确认</Button>,
          <Popconfirm key="reject" title="拒绝后该候选将被删除" okText="拒绝" cancelText="取消" onConfirm={() => void act(() => memoryApi.reject(item.id), '已拒绝')}>
            <Button size="small" danger>拒绝</Button>
          </Popconfirm>,
        ]
      : []),
    ...(item.canEdit && editing === undefined
      ? [
          <Button key="edit" size="small" onClick={() => setEditing(item.content)}>编辑</Button>,
          <Popconfirm key="delete" title="删除后下一次新建会话即不再出现" okText="删除" cancelText="取消" onConfirm={() => void act(() => memoryApi.remove(item.id), '已删除')}>
            <Button size="small" danger>删除</Button>
          </Popconfirm>,
        ]
      : []),
  ];
  return (
    <List.Item data-testid="memory-item" actions={actions}>
      {editing === undefined ? (
        <List.Item.Meta
          title={
            <Space wrap>
              <span style={{ whiteSpace: 'pre-wrap' }}>{displayText(item.content, MEMORY_MAX_CHARS)}</span>
              {item.status === 'candidate' ? <Tag color="orange">待确认</Tag> : <Tag color="green">已生效</Tag>}
            </Space>
          }
          description={`${item.source === 'suggested' ? '提出' : '添加'}：${displayText(item.proposedByName ?? '成员', 40)}${item.mine ? '（我）' : ''} · ${time(item.createdAt)}${item.confirmedAt !== null && item.source === 'suggested' ? ` · 确认于 ${time(item.confirmedAt)}` : ''}`}
        />
      ) : (
        <Space.Compact style={{ width: '100%' }}>
          <Input value={editing} maxLength={MEMORY_MAX_CHARS} onChange={(e) => setEditing(e.target.value)} aria-label="修改记忆" />
          <Button type="primary" onClick={() => void save()}>保存</Button>
          <Button onClick={() => setEditing(undefined)}>取消</Button>
        </Space.Compact>
      )}
    </List.Item>
  );
}

/** `extra`: an additional action per item (spec 056 P1: "建议为空间记忆" on personal items). */
export function MemoryList({ scope, spaceId, canManage, title, extra }: { scope: MemoryScope; spaceId?: string; canManage: boolean; title?: string; extra?: ExtraAction }) {
  const qc = useQueryClient();
  const key = memoryKey(scope, spaceId);
  const items = useQuery({ queryKey: key, queryFn: () => memoryApi.list(scope, spaceId), retry: false });
  const [draft, setDraft] = useState('');
  const changed = () => {
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: ['memory', 'summary'] });
  };
  const add = async () => {
    const created = await attempt(() => memoryApi.create(scope, draft, spaceId));
    if (created !== undefined) {
      void message.success(created.status === 'confirmed' ? '已添加，新会话生效' : '已提出，等待确认');
      setDraft('');
      changed();
    }
  };
  const list = items.data ?? [];
  const pending = list.filter((i) => i.status === 'candidate').length;
  return (
    <div data-testid={`memory-list-${scope}`}>
      <Typography.Title level={5} style={{ marginTop: 0 }}>
        {title ?? '记忆条目'}
        {pending > 0 ? <Tag color="orange" style={{ marginLeft: 8 }} data-testid="memory-pending">待确认 {pending}</Tag> : null}
      </Typography.Title>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
        已生效的条目会在新建会话时追加到 AGENTS.md 的"记忆"小节，可能随对话发往云端模型：每条一行、不超过 {MEMORY_MAX_CHARS} 字，不得包含患者 / 客户等个人信息（证件号、手机号、病历号会被拒绝），只用合成数据。
      </Typography.Paragraph>
      {items.isError ? <Alert type="error" showIcon message="读取失败" style={{ marginBottom: 8 }} /> : null}
      <Space.Compact style={{ width: '100%', marginBottom: 8 }}>
        <Input value={draft} maxLength={MEMORY_MAX_CHARS} showCount onChange={(e) => setDraft(e.target.value)} placeholder="例如：本科室随访电话统一称'随访专线'" aria-label="新记忆" onPressEnter={() => draft.trim() !== '' && void add()} />
        <Button type="primary" disabled={draft.trim() === ''} onClick={() => void add()}>{canManage ? '添加' : '提出候选'}</Button>
      </Space.Compact>
      <List size="small" bordered loading={items.isLoading} dataSource={list} locale={{ emptyText: '暂无记忆' }} renderItem={(item) => <Item item={item} onChanged={changed} {...(extra === undefined ? {} : { extra })} />} />
    </div>
  );
}
