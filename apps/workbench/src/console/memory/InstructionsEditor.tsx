// Spec 056 package C: the existing 偏好与约定 text of a scope (rendered as that level's AGENTS.md; spec 003 / 005), edited
// through `/api/instructions/{scope}/{scopeId}`. The server checks the content (≤ 16 KB, no identifiers) and audits.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Input, Space, Typography, message } from 'antd';
import { useState } from 'react';
import { memoryApi, type InstructionScope } from '../../api/memory.ts';
import { attemptOk } from '../shared.tsx';

/** Keyed by the caller per scope id: a different space starts from its own saved text. */
export function InstructionsEditor({ scope, scopeId, canEdit }: { scope: InstructionScope; scopeId: string; canEdit: boolean }) {
  const qc = useQueryClient();
  const key = ['instructions', scope, scopeId];
  const text = useQuery({ queryKey: key, queryFn: () => memoryApi.instructions(scope, scopeId), retry: false });
  const [value, setValue] = useState<string>();
  const current = value ?? text.data?.content ?? '';
  const dirty = value !== undefined && value !== (text.data?.content ?? '');
  const save = async () => {
    if (await attemptOk(() => memoryApi.putInstructions(scope, scopeId, current))) {
      void message.success('已保存，新会话生效');
      setValue(undefined);
      void qc.invalidateQueries({ queryKey: key });
    }
  };
  return (
    <div data-testid={`instructions-${scope}`} style={{ marginBottom: 16 }}>
      <Typography.Title level={5} style={{ marginTop: 0 }}>偏好与约定</Typography.Title>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
        渲染为{scope === 'tenant' ? '租户' : scope === 'space' ? '空间' : '个人'}级 AGENTS.md，所有新会话都会带上；不超过 16 KB，不得包含个人信息。
      </Typography.Paragraph>
      {text.isError ? <Alert type="error" showIcon message="读取失败" style={{ marginBottom: 8 }} /> : null}
      <Input.TextArea value={current} onChange={(e) => setValue(e.target.value)} autoSize={{ minRows: 3, maxRows: 12 }} readOnly={!canEdit} disabled={text.isLoading || text.isError} aria-label="偏好与约定" />
      {canEdit ? (
        <Space style={{ marginTop: 8 }}>
          <Button type="primary" disabled={!dirty} onClick={() => void save()}>保存</Button>
          <Button disabled={!dirty} onClick={() => setValue(undefined)}>撤销修改</Button>
        </Space>
      ) : null}
    </div>
  );
}
