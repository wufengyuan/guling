import { Badge, Button, Space } from 'antd';
import type { EndReason, StreamStatus } from '../events/stream.ts';
import { zh } from '../i18n/zh.ts';

const COLOR: Record<StreamStatus, 'processing' | 'success' | 'warning' | 'default'> = { connecting: 'processing', open: 'success', reconnecting: 'warning', closed: 'default' };

export function ConnectionBadge({ status, ended, onReconnect }: { status: StreamStatus; ended: EndReason | undefined; onReconnect?: () => void }) {
  const text = ended === 'session-ended' ? zh.connEnded : ended === 'forbidden' ? zh.forbidden : zh.conn[status];
  return (
    <Space size={6} data-testid="connection">
      <Badge status={COLOR[status]} text={<span className="gl-meta">{text}</span>} />
      {ended === 'disconnected' && onReconnect ? (
        <Button size="small" type="link" onClick={onReconnect}>
          {zh.reconnect}
        </Button>
      ) : null}
    </Space>
  );
}
