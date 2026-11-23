import { Popconfirm } from 'antd';
import { AuthoringLabel } from '../authoring/AuthoringLabel.tsx';
import type { Session } from '../api/client.ts';
import { zh } from '../i18n/zh.ts';
import { displayTitle, relativeAge } from '../text/sessionTitle.ts';
import { IconClose } from './icons.tsx';
import { useNow } from './time.ts';

/**
 * Sessions of the current space (the API returns the latest 100 across all spaces; AC3), DSH-style (spec 042 2026-11-23):
 * title and relative age; a green dot marks a session in progress; other statuses are shown in words; the purpose only
 * when it differs from the space's default; "关闭会话" is a hover icon (never truncated).
 */
export function SessionList(props: { sessions: Session[]; spaceId: string; selectedId: string | undefined; onSelect(id: string): void; onClose(id: string): void; defaultPurpose?: string; filter?: string }) {
  const q = (props.filter ?? '').trim().toLowerCase();
  const mine = props.sessions.filter((s) => s.spaceId === props.spaceId && (q === '' || displayTitle(s.title).toLowerCase().includes(q)));
  const now = useNow(15_000);
  if (mine.length === 0) return <div className="gl-meta" style={{ padding: '6px 8px 6px 26px' }}>{q === '' ? zh.pickSession : '没有匹配的会话'}</div>;
  return (
    <div role="list">
      {mine.map((s) => {
        const live = s.status === 'active' || s.status === 'starting';
        return (
          <div
            key={s.id}
            role="listitem"
            tabIndex={0}
            title={`${displayTitle(s.title)} · ${zh.purpose[s.purpose]} · ${zh.status[s.status]}`}
            className={`gl-session${s.id === props.selectedId ? ' is-selected' : ''}${live ? '' : ' is-ended'}`}
            onClick={() => props.onSelect(s.id)}
            onKeyDown={(e) => e.key === 'Enter' && props.onSelect(s.id)}
          >
            {s.status === 'active' ? <span className="gl-running-dot" role="img" aria-label={zh.status.active} data-testid="session-active" /> : null}
            <span className="gl-session-title" data-testid="session-title">
              {/* Spec 017 AC15: a session in break-glass carries a red mark. */}
              {s.breakGlass && Date.parse(s.breakGlass.expiresAt) > now ? <span className="gl-session-dot" role="img" aria-label={zh.breakGlass.activeDot} title={zh.breakGlass.activeDot} data-testid="session-break-glass" /> : null}
              {displayTitle(s.title)}
            </span>
            <span className="gl-session-tags">
              {s.kind === 'authoring' ? <AuthoringLabel compact /> : null}
              {s.trial ? (
                <span className="gl-chip" data-testid="session-trial">
                  {zh.preset.trialTag}
                </span>
              ) : null}
              {props.defaultPurpose === undefined || s.purpose !== props.defaultPurpose ? (
                <span className="gl-chip" data-testid="session-purpose">
                  {zh.purpose[s.purpose]}
                </span>
              ) : null}
              {s.status !== 'active' ? (
                <span className="gl-meta" data-testid="session-status">
                  {zh.status[s.status]}
                </span>
              ) : null}
            </span>
            <span className="gl-session-age">{relativeAge(s.createdAt, now)}</span>
            {live ? (
              <Popconfirm title={zh.close} onConfirm={() => props.onClose(s.id)} onPopupClick={(e) => e.stopPropagation()}>
                <button type="button" className="gl-icon-btn gl-session-close" aria-label={zh.close} title={zh.close} onClick={(e) => e.stopPropagation()}>
                  <IconClose size={14} />
                </button>
              </Popconfirm>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
