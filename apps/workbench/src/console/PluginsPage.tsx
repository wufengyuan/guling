// Spec 038 design 7: review submitted plugin drafts (non-author space owner; tenant admin as fallback) — full source as
// plain text with invisible characters escaped, manifest, check, advisories, diff against the current version — and
// the serving state of published plugins with retire / resume.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Descriptions, Empty, Input, List, Select, Space, Tag, Typography, message } from 'antd';
import { useState } from 'react';
import { admin } from '../api/admin.ts';
import { ApiError, api, type Plugin, type PluginBundle } from '../api/client.ts';
import { CheckResult } from '../factory/PluginsTab.tsx';

/** Invisible and bidi characters shown as \\u escapes (they never render as-is in a review). */
// eslint-disable-next-line no-control-regex -- the point is to find and show control characters
export const escapeInvisible = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f­​-‏‪-‮⁠-⁩﻿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

function Source({ bundle, base }: { bundle: PluginBundle; base?: PluginBundle | null }) {
  return (
    <Space orientation="vertical" style={{ width: '100%' }}>
      {Object.entries(bundle.files)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([path, text]) => {
          const before = base?.files[path];
          const state = base == null ? '' : before === undefined ? '新增' : before === text ? '未变' : '已修改';
          return (
            <div key={path}>
              <Typography.Text code>{path}</Typography.Text> {state ? <Tag>{state}</Tag> : null}
              {/* Plain text only (arc42 8.7a): never rendered as HTML or Markdown. */}
              <pre data-testid="plugin-source" style={{ whiteSpace: 'pre-wrap', maxHeight: 320, overflow: 'auto', background: 'rgba(0,0,0,0.03)', padding: 8, margin: 0 }}>
                {escapeInvisible(text)}
              </pre>
            </div>
          );
        })}
      {base
        ? Object.keys(base.files)
            .filter((p) => !(p in bundle.files))
            .map((p) => (
              <Tag key={p} color="red">
                已删除 {p}
              </Tag>
            ))
        : null}
    </Space>
  );
}

const SERVING: Record<Plugin['serving']['state'], string> = {
  online: '已上线',
  'pending-capacity': '等待上线',
  suspended: '已暂停',
  retired: '已停用',
  unpublished: '未发布',
  unavailable: '插件功能不可用',
};
const REASON: Record<string, string> = {
  'production-class-disabled': '生产运行容器尚未启用（Linux 主机实测 T001b 之前）',
  'no-free-runner': '没有空闲的生产运行容器',
  'reload-limit': '10 分钟内重新加载过多，已自动暂停',
  'plugins-unavailable': '插件运行容器自检未通过或监督进程不可用',
};

export function PluginsPage({ isAdmin, ownedSpaces }: { isAdmin: boolean; ownedSpaces: { id: string; name: string }[] }) {
  const qc = useQueryClient();
  const all = useQuery({ queryKey: ['admin', 'spaces'], queryFn: admin.spaces, enabled: isAdmin });
  const spaces = isAdmin ? (all.data ?? []).filter((s) => s.status === 'active') : ownedSpaces;
  const [picked, setSpaceId] = useState<string>();
  const spaceId = picked ?? spaces[0]?.id;
  const [pluginId, setPluginId] = useState<string>();
  const [note, setNote] = useState('');
  const reviews = useQuery({ queryKey: ['plugin-reviews', spaceId], queryFn: () => api.pluginReviews(spaceId!), enabled: spaceId !== undefined, retry: false });
  const review = useQuery({ queryKey: ['plugin-review', spaceId, pluginId], queryFn: () => api.pluginReview(spaceId!, pluginId!), enabled: spaceId !== undefined && pluginId !== undefined, retry: false });
  const published = useQuery({ queryKey: ['plugins', spaceId], queryFn: () => api.plugins(spaceId!), enabled: spaceId !== undefined, retry: false });
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      void message.success(ok);
      setPluginId(undefined);
      setNote('');
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      void qc.invalidateQueries({ queryKey: ['plugin-reviews', spaceId] });
      void qc.invalidateQueries({ queryKey: ['plugins', spaceId] });
    }
  };
  if (spaces.length === 0) return <Empty description="没有可管理的空间" />;
  const r = review.data;
  return (
    <Space orientation="vertical" style={{ width: '100%', padding: 16 }}>
      <Select value={spaceId} onChange={(v) => (setSpaceId(v), setPluginId(undefined))} options={spaces.map((s) => ({ value: s.id, label: s.name }))} style={{ minWidth: 240 }} aria-label="空间" />
      <Typography.Title level={5}>待审核的插件</Typography.Title>
      <List
        size="small"
        bordered
        dataSource={reviews.data ?? []}
        locale={{ emptyText: '没有待审核的插件' }}
        renderItem={(x) => (
          <List.Item actions={[<Button key="open" size="small" data-testid={`plugin-review-${x.name}`} onClick={() => setPluginId(x.pluginId)}>审阅</Button>]}>
            <Space>
              <Typography.Text>{x.name}</Typography.Text>
              <Tag>{x.kind === 'new' ? '首次发布' : '更新'}</Tag>
              {x.fallback ? <Tag color="purple">兜底审核</Tag> : null}
            </Space>
          </List.Item>
        )}
      />
      {r ? (
        <Space orientation="vertical" style={{ width: '100%' }} data-testid="plugin-review">
          <Descriptions size="small" column={2} bordered>
            <Descriptions.Item label="插件">{r.name}</Descriptions.Item>
            <Descriptions.Item label="标题">{r.title}</Descriptions.Item>
            <Descriptions.Item label="杂凑">
              <Typography.Text code>{r.bundleHash.slice(0, 16)}</Typography.Text>
            </Descriptions.Item>
            <Descriptions.Item label="作者声明">{r.syntheticOnly ? '只含合成或参考数据' : '未声明'}</Descriptions.Item>
          </Descriptions>
          <Alert type="info" showIcon title="请审阅全部源码：插件以只读方式在隔离沙箱中运行，结果按级别与标识规则检查；审核人对源码的语义与数据声明负责。" />
          {r.check ? <CheckResult check={r.check} /> : null}
          {r.bundle ? <Source bundle={r.bundle} base={r.current?.bundle ?? null} /> : null}
          <Space>
            <Button type="primary" data-testid="plugin-approve" onClick={() => void act(() => api.approvePlugin(spaceId!, r.pluginId, r.bundleHash), '已批准并发布')}>
              批准
            </Button>
            <Input placeholder="退回意见" value={note} onChange={(e) => setNote(e.target.value)} style={{ width: 320 }} />
            <Button danger disabled={note.trim() === ''} onClick={() => void act(() => api.rejectPlugin(spaceId!, r.pluginId, note), '已退回')}>
              退回
            </Button>
          </Space>
        </Space>
      ) : null}
      <Typography.Title level={5}>已发布的插件</Typography.Title>
      <List
        size="small"
        bordered
        dataSource={(published.data ?? []).filter((p) => p.currentVersion !== null)}
        locale={{ emptyText: '没有已发布的插件' }}
        renderItem={(p) => (
          <List.Item
            actions={[
              p.status === 'retired' || p.status === 'suspended' ? (
                <Button key="resume" size="small" onClick={() => void act(() => api.resumePlugin(spaceId!, p.id), '已重新启用')}>
                  重新启用
                </Button>
              ) : (
                <Button key="retire" size="small" danger onClick={() => void act(() => api.retirePlugin(spaceId!, p.id), '已停用')}>
                  停用
                </Button>
              ),
            ]}
          >
            <Space orientation="vertical" size={0}>
              <Space>
                <Typography.Text>{p.name}</Typography.Text>
                <Tag>v{p.currentVersion!.version}</Tag>
                <Tag color={p.serving.state === 'online' ? 'green' : 'orange'} data-testid={`plugin-serving-${p.name}`}>
                  {SERVING[p.serving.state]}
                </Tag>
              </Space>
              {p.serving.reason ? <Typography.Text type="secondary">{REASON[p.serving.reason] ?? p.serving.reason}</Typography.Text> : null}
              <Typography.Text type="secondary">写入角色白名单后成员会话可调用：{`${p.name}_<工具名>`}</Typography.Text>
            </Space>
          </List.Item>
        )}
      />
    </Space>
  );
}
