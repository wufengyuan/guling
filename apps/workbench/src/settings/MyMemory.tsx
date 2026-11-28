// Spec 056 package C, P1: 设置 › 我的记忆. A member manages their personal memory items (appended to their own AGENTS.md
// level in every space; nobody else sees the content) and suggests items for the current space: a suggestion is a
// candidate the space owner confirms in the console. A space owner's own space items take effect at once.
import { useQueryClient } from '@tanstack/react-query';
import { Typography, message } from 'antd';
import type { Me } from '../api/client.ts';
import { memoryApi, memoryKey, type MemoryItem } from '../api/memory.ts';
import { MemoryList } from '../console/memory/MemoryList.tsx';
import { attempt } from '../console/shared.tsx';

export function MyMemory({ spaceId, me }: { spaceId: string; me?: Me }) {
  const qc = useQueryClient();
  const space = me?.spaces.find((s) => s.id === spaceId);
  const owner = space?.roles.includes('space_owner') === true;
  const suggest = async (item: MemoryItem) => {
    const created = await attempt(() => memoryApi.create('space', item.content, spaceId));
    if (created !== undefined) {
      void message.success(created.status === 'confirmed' ? '已添加为空间记忆' : '已建议，等待空间负责人确认');
      void qc.invalidateQueries({ queryKey: memoryKey('space', spaceId) });
    }
  };
  return (
    <div data-testid="settings-memory">
      <div className="gl-card">
        <MemoryList scope="member" canManage title="我的记忆" extra={{ label: '建议为空间记忆', onClick: (item) => void suggest(item) }} />
        <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
          个人记忆只属于你，在所有空间的新会话中生效；管理员只能看到条目数。
        </Typography.Paragraph>
      </div>
      <div className="gl-card">
        <MemoryList scope="space" spaceId={spaceId} canManage={owner} title={`${space?.name ?? '当前空间'}的记忆`} />
        <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
          {owner ? '你是该空间的负责人：添加的条目立即生效，成员的建议请在 控制台 › 记忆管理 中确认。' : '你提出的建议需要空间负责人确认后才会生效；确认前只有你、空间负责人与租户管理员能看到。'}
        </Typography.Paragraph>
      </div>
    </div>
  );
}
