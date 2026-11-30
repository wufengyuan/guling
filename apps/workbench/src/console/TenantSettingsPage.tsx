import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Radio, Typography, message } from 'antd';
import { useState } from 'react';
import { ApiError, api, request, type Me } from '../api/client.ts';
import { RetentionSetting } from './RetentionSetting.tsx';

type WorkbenchNav = NonNullable<Me['tenant']>['workbenchNav'];

/**
 * Spec 057 P0 part 2: the tenant's workbench navigation style. 医院版 = top bar (campus, search, bell, identity) and the
 * 「医院版导航」; DSH 式 stays the default. Tenant admins switch it; the current value comes with /api/me.
 */
function WorkbenchNavSetting({ canEdit }: { canEdit: boolean }) {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ['me'], queryFn: () => api.me(), staleTime: 60_000 });
  const [saving, setSaving] = useState(false);
  const current = me.data?.tenant?.workbenchNav;
  const save = async (workbenchNav: WorkbenchNav) => {
    setSaving(true);
    try {
      await request('PUT', '/api/admin/tenant/navigation', { workbenchNav });
      await qc.invalidateQueries({ queryKey: ['me'] });
      void message.success(workbenchNav === 'hospital' ? '已切换为医院版导航' : '已切换为 DSH 式导航');
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="gl-card" data-testid="workbench-nav-setting">
      <div style={{ fontWeight: 600, marginBottom: 4 }}>工作台导航</div>
      <div className="gl-meta" style={{ marginBottom: 10 }}>医院版导航：顶栏（院区、搜索、消息、医生身份）与「新建任务 · 我的患者 · 重点关注 · 定时任务 · 资料库 · 更多 · 空间 · 任务历史」侧栏。只改变界面排列，不改变任何权限。</div>
      {current === undefined ? (
        <span className="gl-meta">{me.isLoading ? '读取中…' : '暂时无法读取当前设置'}</span>
      ) : (
        <Radio.Group value={current} disabled={!canEdit || saving} onChange={(e) => void save(e.target.value as WorkbenchNav)} name="workbench-nav">
          <Radio value="standard">DSH 式（默认）</Radio>
          <Radio value="hospital">医院版导航</Radio>
        </Radio.Group>
      )}
    </div>
  );
}

/** Tenant-level settings (spec 018 AC10: session retention; spec 057: workbench navigation). The server decides every write. */
export function TenantSettingsPage({ canEdit }: { canEdit: boolean }) {
  return (
    <div>
      <Typography.Title level={4} className="gl-serif" style={{ marginTop: 0 }}>
        租户设置
      </Typography.Title>
      <WorkbenchNavSetting canEdit={canEdit} />
      <RetentionSetting canEdit={canEdit} />
    </div>
  );
}
