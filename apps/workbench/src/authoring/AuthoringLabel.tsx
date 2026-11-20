// Spec 043 AC1 / AC13: the "创作（仅你可见）" label of an authoring session (session header and session list).
import { Tag, Tooltip } from 'antd';
import { zh } from '../i18n/zh.ts';

export function AuthoringLabel() {
  return (
    <Tooltip title={zh.authoring.labelHint}>
      <Tag color="volcano" data-testid="authoring-label">
        {zh.authoring.label}
      </Tag>
    </Tooltip>
  );
}
