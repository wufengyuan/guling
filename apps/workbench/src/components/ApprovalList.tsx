import { Alert, Button, Checkbox, Empty, Input, Space, Tag, message } from 'antd';
import { useState } from 'react';
import { ApiError, api, type Approval, type BreakGlassReport, type Session, type SpaceGrant } from '../api/client.ts';
import { zh } from '../i18n/zh.ts';
import { formatDateTime, formatMinutes, useNow } from './time.ts';

export function ApprovalCard({ a, now, onDone }: { a: Approval; now: number; onDone(): void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const minutes = Math.floor((Date.parse(a.expiresAt) - now) / 60_000);
  const decide = async (action: 'answer' | 'reject' | 'approve' | 'allow-once', answer?: string) => {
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
      {/* Spec 036 AC11: which agent asks, before a write is approved. Plain text. */}
      {a.agent ? (
        <div className="gl-meta" data-testid="todo-agent">
          {a.agent.trial ? zh.preset.todoTrial(a.agent.title) : zh.preset.todoAgent(a.agent.title, a.agent.revision)}
        </div>
      ) : null}
      <div style={{ whiteSpace: 'pre-wrap', margin: '4px 0' }}>{a.question}</div>
      {a.sensitiveHint ? <Alert type="warning" showIcon title={zh.sensitive} style={{ marginBottom: 8 }} data-testid="sensitive" /> : null}
      {a.kind === 'kernel-permission' ? (
        // Spec 040 AC10: a native permission request of the personal instance; its content is reported by the instance.
        <Space style={{ marginTop: 6 }} wrap data-testid="kernel-permission">
          <Tag color="purple">{zh.kernelPermission.tool(a.toolName ?? a.title)}</Tag>
          <Tag title={zh.kernelPermission.reportedHint}>{zh.kernelPermission.reported}</Tag>
          <Button type="primary" size="small" disabled={busy} onClick={() => void decide('allow-once')}>
            {zh.kernelPermission.allowOnce}
          </Button>
          <Button size="small" danger disabled={busy} onClick={() => void decide('reject')}>
            {zh.reject}
          </Button>
          <span className="gl-meta">{zh.remaining(minutes)}</span>
        </Space>
      ) : a.kind === 'write' ? (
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

const heading = (text: string) => (
  <div className="gl-serif" style={{ margin: '8px 0 6px', color: 'var(--ink)' }}>
    {text}
  </div>
);

/** Spec 017 AC8: an owner approves (choosing roles from the server's allowed set) or rejects a grant request. */
function GrantCard({ g, now, onDone }: { g: SpaceGrant; now: number; onDone(): void }) {
  const candidates = g.grantableRoles ?? [];
  const [roles, setRoles] = useState<string[]>(candidates.length === 1 ? candidates : []);
  const [busy, setBusy] = useState(false);
  const minutes = Math.floor((Date.parse(g.requestExpiresAt) - now) / 60_000);
  const decide = async (action: 'approve' | 'reject') => {
    setBusy(true);
    try {
      await api.decideGrant(g.id, action, action === 'approve' ? roles : undefined);
    } catch (e) {
      void message.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(false);
      onDone(); // a 409 means someone (or the timeout) already settled it
    }
  };
  return (
    <div className="gl-todo" data-testid="grant-todo">
      <div className="gl-by">{zh.grant.todoBy}</div>
      <div style={{ margin: '4px 0' }}>
        <strong>{g.memberDisplayName}</strong>
        <span className="gl-meta">（{g.memberLogin}）</span> 申请进入 <strong>{g.spaceName}</strong>
      </div>
      {g.reason ? <div style={{ whiteSpace: 'pre-wrap', margin: '4px 0' }}>{g.reason}</div> : null}
      <div className="gl-meta">{zh.grant.requested(formatMinutes(g.durationMinutes))}；批准后立即生效，到期自动失效</div>
      {candidates.length > 0 ? (
        <div style={{ margin: '6px 0' }}>
          <span className="gl-meta">{zh.grant.roles}：</span>
          <Checkbox.Group aria-label={zh.grant.roles} value={roles} options={candidates.map((r) => ({ label: r, value: r }))} onChange={(v) => setRoles(v as string[])} />
        </div>
      ) : (
        <Alert type="warning" showIcon title="该空间的工具白名单中没有可授予的角色，只能拒绝" style={{ margin: '6px 0' }} />
      )}
      <Space style={{ marginTop: 6 }}>
        <Button type="primary" size="small" disabled={busy || roles.length === 0} onClick={() => void decide('approve')}>
          {zh.grant.approve}
        </Button>
        <Button size="small" danger disabled={busy} onClick={() => void decide('reject')}>
          {zh.reject}
        </Button>
        <span className="gl-meta">{zh.remaining(minutes)}</span>
      </Space>
    </div>
  );
}

/** Spec 017 AC16: a break-glass awaiting review; the review itself happens in the console. */
function ReviewCard({ r, onOpen }: { r: BreakGlassReport; onOpen(): void }) {
  return (
    <div className="gl-todo" data-testid="review-todo">
      <div className="gl-by">{zh.review.todoBy}</div>
      <div style={{ margin: '4px 0' }}>
        <strong>{r.memberDisplayName}</strong>
        <span className="gl-meta">（{r.memberLogin}）</span> · {r.spaceName}
      </div>
      <div className="gl-meta">
        开始于 {formatDateTime(r.startedAt)}，申请 {formatMinutes(r.minutes)}
      </div>
      <Space style={{ marginTop: 6 }}>
        <Tag color="red">待审查</Tag>
        <Button size="small" type="primary" onClick={onOpen}>
          {zh.review.open}
        </Button>
      </Space>
    </div>
  );
}

/** AC8 + spec 017 AC17: session to-dos grouped by session, then grant requests (owners), then break-glass reviews (auditors). */
export function ApprovalList(props: {
  approvals: Approval[];
  sessions: Session[];
  onChanged(): void;
  grants?: SpaceGrant[];
  onGrantsChanged?(): void;
  reviews?: BreakGlassReport[];
  onOpenReview?(): void;
}) {
  const { approvals, sessions, onChanged } = props;
  const grants = props.grants ?? [];
  const reviews = props.reviews ?? [];
  const now = useNow(30_000);
  if (approvals.length === 0 && grants.length === 0 && reviews.length === 0) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.noTodos} />;
  const groups = new Map<string, Approval[]>();
  for (const a of approvals) groups.set(a.sessionId, [...(groups.get(a.sessionId) ?? []), a]);
  const titleOf = (id: string) => sessions.find((s) => s.id === id)?.title ?? (sessions.some((s) => s.id === id) ? zh.untitled : zh.sessionLabel(id));
  return (
    <div>
      {[...groups].map(([sessionId, items]) => (
        <div key={sessionId} data-testid="todo-group">
          {heading(titleOf(sessionId))}
          {items.map((a) => (
            <ApprovalCard key={a.id} a={a} now={now} onDone={onChanged} />
          ))}
        </div>
      ))}
      {grants.length > 0 ? (
        <div data-testid="grant-group">
          {heading(zh.grant.todoBy)}
          {grants.map((g) => (
            <GrantCard key={g.id} g={g} now={now} onDone={props.onGrantsChanged ?? onChanged} />
          ))}
        </div>
      ) : null}
      {reviews.length > 0 ? (
        <div data-testid="review-group">
          {heading(zh.review.todoBy)}
          {reviews.map((r) => (
            <ReviewCard key={r.id} r={r} onOpen={props.onOpenReview ?? (() => undefined)} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
