// Spec 043 AC1 / AC13: the "创作（仅你可见）" label of an authoring session (session header and session list).
import { Tooltip } from 'antd';
import { zh } from '../i18n/zh.ts';

export function AuthoringLabel({ compact = false }: { compact?: boolean }) {
  return (
    <Tooltip title={zh.authoring.labelHint}>
      <span className="gl-chip is-blue" data-testid="authoring-label">
        {compact ? '创作' : zh.authoring.label}
      </span>
    </Tooltip>
  );
}
