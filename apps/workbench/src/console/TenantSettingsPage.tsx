import { Typography } from 'antd';
import { RetentionSetting } from './RetentionSetting.tsx';

/** Tenant-level settings (spec 018 AC10: session retention). The server decides every write. */
export function TenantSettingsPage({ canEdit }: { canEdit: boolean }) {
  return (
    <div>
      <Typography.Title level={4} className="gl-serif" style={{ marginTop: 0 }}>
        租户设置
      </Typography.Title>
      <RetentionSetting canEdit={canEdit} />
    </div>
  );
}
