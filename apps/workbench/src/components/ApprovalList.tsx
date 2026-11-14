import { Alert, Button, Empty, Input, Space, Tag, message } from 'antd';
import { useEffect, useState } from 'react';
import { ApiError, api, type Approval, type Session } from '../api/client.ts';
import { zh } from '../i18n/zh.ts';

/** Current time, refreshed every 30 s (render stays pure). */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

function ApprovalCard({ a, now, onDone }: { a: Approval; now: number; onDone(): void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const minutes = Math.floor((Date.parse(a.expiresAt) - now) / 60_000);
  const decide = async (action: 'answer' | 'reject' | 'approve', answer?: string) => {
    setBusy(true);
    try {
      await api.decide(a.id, action, answer);
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
      onDone(); // refresh in every case: a 409 means someone (or the timeout) already settled it
    }
  };
  return (
    <div className="gl-todo" data-testid="todo">
      <div className="gl-by">{zh.byAgent}</div>
      <div style={{ whiteSpace: 'pre-wrap', margin: '4px 0' }}>{a.question}</div>
      {a.sensitiveHint ? <Alert type="warning" showIcon title={zh.sensitive} style={{ marginBottom: 8 }} data-testid="sensitive" /> : null}
      {a.kind === 'write' ? (
        // Spec 010 AC8: the write runs only after this approval; its result arrives in the session.
        <Space style={{ marginTop: 6 }}>
          <Tag color="orange">{zh.writeApproval}</Tag>
          <Button type="primary" size="small" disabled={busy} onClick={() => void decide('approve')}>
            {zh.approve}
          </Button>
          <Button size="small" danger disabled={busy} onClick={() => void decide('reject')}>
            {zh.reject}
          </Button>
          <span className="gl-meta">{zh.remaining(minutes)}</span>
        </Space>
      ) : (
        <>
          {a.options.length > 0 ? (
            <Space wrap style={{ marginBottom: 6 }}>
              {a.options.map((o) => (
                <Button key={o} size="small" disabled={busy} onClick={() => void decide('answer', o)}>
                  {o}
                </Button>
              ))}
            </Space>
          ) : null}
          <Input.TextArea value={text} maxLength={2000} autoSize={{ minRows: 2, maxRows: 6 }} placeholder={zh.answerPlaceholder} onChange={(e) => setText(e.target.value)} />
          <Space style={{ marginTop: 6 }}>
            <Button type="primary" size="small" disabled={busy || text.trim() === ''} onClick={() => void decide('answer', text.trim())}>
              {zh.submitAnswer}
            </Button>
            <Button size="small" danger disabled={busy} onClick={() => void decide('reject')}>
              {zh.reject}
            </Button>
            <span className="gl-meta">{zh.remaining(minutes)}</span>
          </Space>
        </>
      )}
    </div>
  );
}

/** AC8: pending to-dos across spaces, grouped by session. */
export function ApprovalList({ approvals, sessions, onChanged }: { approvals: Approval[]; sessions: Session[]; onChanged(): void }) {
  const now = useNow();
  if (approvals.length === 0) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.noTodos} />;
  const groups = new Map<string, Approval[]>();
  for (const a of approvals) groups.set(a.sessionId, [...(groups.get(a.sessionId) ?? []), a]);
  const titleOf = (id: string) => sessions.find((s) => s.id === id)?.title ?? (sessions.some((s) => s.id === id) ? zh.untitled : zh.sessionLabel(id));
  return (
    <div>
      {[...groups].map(([sessionId, items]) => (
        <div key={sessionId} data-testid="todo-group">
          <div className="gl-serif" style={{ margin: '8px 0 6px', color: 'var(--ink)' }}>
            {titleOf(sessionId)}
          </div>
          {items.map((a) => (
            <ApprovalCard key={a.id} a={a} now={now} onDone={onChanged} />
          ))}
        </div>
      ))}
    </div>
  );
}
