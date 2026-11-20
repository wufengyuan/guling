import { Button, Empty, Popconfirm, Tag } from 'antd';
import { AuthoringLabel } from '../authoring/AuthoringLabel.tsx';
import type { Session } from '../api/client.ts';
import { zh } from '../i18n/zh.ts';
import { useNow } from './time.ts';

const TAG: Record<string, string> = { starting: 'processing', active: 'green', interrupted: 'orange', closed: 'default' };

/** Sessions of the current space (the API returns the latest 100 across all spaces; AC3). */
export function SessionList(props: { sessions: Session[]; spaceId: string; selectedId: string | undefined; onSelect(id: string): void; onClose(id: string): void }) {
  const mine = props.sessions.filter((s) => s.spaceId === props.spaceId);
  const now = useNow(15_000);
  if (mine.length === 0) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.pickSession} />;
  return (
    <div role="list">
      {mine.map((s) => (
        <div
          key={s.id}
          role="listitem"
          tabIndex={0}
          className={`gl-session${s.id === props.selectedId ? ' is-selected' : ''}`}
          onClick={() => props.onSelect(s.id)}
          onKeyDown={(e) => e.key === 'Enter' && props.onSelect(s.id)}
        >
          <div className="gl-session-title" data-testid="session-title">
            {/* Spec 017 AC15: a session in break-glass carries a red mark. */}
            {s.breakGlass && Date.parse(s.breakGlass.expiresAt) > now ? <span className="gl-session-dot" role="img" aria-label={zh.breakGlass.activeDot} title={zh.breakGlass.activeDot} data-testid="session-break-glass" /> : null}
            {s.title ?? zh.untitled}
          </div>
          <div className="gl-meta" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Tag color={TAG[s.status]}>{zh.status[s.status]}</Tag>
            <Tag data-testid="session-purpose">{zh.purpose[s.purpose]}</Tag>
            {s.kind === 'authoring' ? <AuthoringLabel /> : null}
            {s.trial ? (
              <Tag color="orange" data-testid="session-trial">
                {zh.preset.trialTag}
              </Tag>
            ) : null}
            <span>{new Date(s.createdAt).toLocaleString('zh-CN', { hour12: false })}</span>
            {s.status === 'active' || s.status === 'starting' ? (
              <Popconfirm title={zh.close} onConfirm={() => props.onClose(s.id)} onPopupClick={(e) => e.stopPropagation()}>
                <Button size="small" type="link" style={{ marginLeft: 'auto' }} onClick={(e) => e.stopPropagation()}>
                  {zh.close}
                </Button>
              </Popconfirm>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}
