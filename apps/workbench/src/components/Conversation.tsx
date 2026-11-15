import { Sender } from '@ant-design/x';
import { Alert, Empty, Switch } from 'antd';
import { useMemo, useState } from 'react';
import { ApiError, api, type Session } from '../api/client.ts';
import type { SessionEvent } from '../events/types.ts';
import { zh } from '../i18n/zh.ts';
import { reduceEvents } from '../timeline/model.ts';
import { HiddenEvents, MarkView, TurnView } from './Timeline.tsx';

/** AC5/AC6: the session record — turns, steps, notices — and the input. */
export function Conversation(props: { session: Session; events: SessionEvent[]; selectedTool: string | undefined; onSelectTool(id: string): void }) {
  const timeline = useMemo(() => reduceEvents(props.events), [props.events]);
  const [text, setText] = useState('');
  const [error, setError] = useState<string>();
  const [showAll, setShowAll] = useState(false);
  const readonly = timeline.ended || props.session.status === 'closed' || props.session.status === 'interrupted';
  const running = timeline.turns.some((t) => !t.done);
  // Turns and break-glass marks in event order (a mark after a turn's opening message follows that turn).
  const records = useMemo(
    () =>
      [...timeline.turns.map((turn) => ({ kind: 'turn' as const, seq: turn.seq, turn })), ...timeline.marks.map((mark) => ({ kind: 'mark' as const, seq: mark.seq, mark }))].toSorted(
        (a, b) => a.seq - b.seq,
      ),
    [timeline],
  );

  const send = async (value: string) => {
    if (value.trim() === '') return;
    setError(undefined);
    try {
      await api.send(props.session.id, value);
      setText('');
    } catch (e) {
      setError(e instanceof ApiError ? (e.status === 429 ? zh.queueFull : e.message) : String(e));
    }
  };
  const cancel = async () => {
    try {
      await api.cancel(props.session.id);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div style={{ flex: 1, overflow: 'auto', padding: '16px 8px' }} data-testid="conversation">
        {timeline.turns.length === 0 && !readonly ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.emptyConversation} /> : null}
        {records.map((r) =>
          r.kind === 'turn' ? (
            <TurnView key={`t${r.turn.seq}`} turn={r.turn} selectedTool={props.selectedTool} onSelectTool={props.onSelectTool} />
          ) : (
            <MarkView key={`m${r.mark.seq}`} mark={r.mark} />
          ),
        )}
        {timeline.notices.map((n) => (
          <div key={n.seq} className="gl-notice" data-testid="notice">
            {n.text}
          </div>
        ))}
        <div className="gl-meta" style={{ marginLeft: 24 }}>
          <Switch size="small" checked={showAll} onChange={setShowAll} /> {zh.showAll}
        </div>
        <HiddenEvents timeline={timeline} show={showAll} />
      </div>
      {error ? <Alert type="error" showIcon closable title={error} onClose={() => setError(undefined)} style={{ margin: '0 8px 8px' }} /> : null}
      {readonly ? (
        <Alert type="info" title={zh.readonly} style={{ margin: 8 }} data-testid="readonly" />
      ) : (
        <div style={{ padding: 8 }}>
          <Sender value={text} onChange={(v) => setText(v)} onSubmit={(v) => void send(v)} loading={running} onCancel={() => void cancel()} placeholder={zh.placeholder} />
        </div>
      )}
    </div>
  );
}
