import { Sender } from '@ant-design/x';
import { useQuery } from '@tanstack/react-query';
import { Alert, Empty, Switch, message } from 'antd';
import { useMemo, useState, type KeyboardEvent } from 'react';
import { ApiError, api, type Session } from '../api/client.ts';
import { market, type SessionSkill } from '../api/market.ts';
import type { SessionEvent } from '../events/types.ts';
import { zh } from '../i18n/zh.ts';
import { reduceEvents } from '../timeline/model.ts';
import { useRevealView } from '../reveal/context.tsx';
import { HiddenEvents, MarkView, TurnView, type TurnExtras } from './Timeline.tsx';

const MENU_MAX = 50;

/** Spec 042 AC10: the `/` menu's filter — name prefix first, then description match. */
export function filterSkills(skills: readonly SessionSkill[], query: string): SessionSkill[] {
  const q = query.toLowerCase();
  const prefix = skills.filter((s) => s.name.toLowerCase().startsWith(q));
  const rest = skills.filter((s) => !s.name.toLowerCase().startsWith(q) && (s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)));
  return [...prefix, ...rest].slice(0, MENU_MAX);
}

/** AC5/AC6: the session record — turns, steps, notices — and the input. */
export function Conversation(props: { session: Session; events: SessionEvent[]; selectedTool: string | undefined; onSelectTool(id: string): void; onSkillsLoaded?: (skills: SessionSkill[]) => void } & TurnExtras) {
  const timeline = useMemo(() => reduceEvents(props.events), [props.events]);
  const reveal = useRevealView();
  const [text, setText] = useState('');
  const [error, setError] = useState<string>();
  const [showAll, setShowAll] = useState(false);
  const [active, setActive] = useState(0);
  const readonly = timeline.ended || props.session.status === 'closed' || props.session.status === 'interrupted';
  const running = timeline.turns.some((t) => !t.done);
  const personal = props.session.instanceClass === 'personal';
  // Spec 042 AC10: the session's skills (personal instances only; the list is the member's own).
  const skills = useQuery({ queryKey: ['skills', props.session.id], queryFn: () => market.skills(props.session.id), enabled: personal, staleTime: 30_000 });
  const slash = /^\/([^\s]*)$/.exec(text);
  const menu = slash === null || readonly ? undefined : filterSkills(skills.data?.skills ?? [], slash[1]!);
  // Turns and break-glass marks in event order (a mark after a turn's opening message follows that turn).
  const records = useMemo(
    () =>
      [...timeline.turns.map((turn) => ({ kind: 'turn' as const, seq: turn.seq, turn })), ...timeline.marks.map((mark) => ({ kind: 'mark' as const, seq: mark.seq, mark }))].toSorted(
        (a, b) => a.seq - b.seq,
      ),
    [timeline],
  );

  const send = async (raw: string) => {
    if (raw.trim() === '') return;
    setError(undefined);
    // Spec 023 AC11: values shown on this page go back to their handles before sending (convenience, not a control).
    const swapped = reveal?.store.replaceInText(raw) ?? { text: raw, replaced: false };
    const value = swapped.text;
    try {
      await api.send(props.session.id, value);
      if (swapped.replaced) void message.info(zh.reveal.replaced);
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
  // T001 E2: DSH expands a leading `/name` itself, so the menu inserts exactly that.
  const pick = (s: SessionSkill) => {
    setText(`/${s.name} `);
    setActive(0);
  };
  const onKeyDownCapture = (e: KeyboardEvent) => {
    if (menu === undefined || menu.length === 0) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : menu.length - 1)) % menu.length);
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      pick(menu[Math.min(active, menu.length - 1)]!);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div style={{ flex: 1, overflow: 'auto', padding: '16px 8px' }} data-testid="conversation">
        {personal ? (
          <div className="gl-meta" data-testid="reply-notice" style={{ marginLeft: 24 }}>
            {zh.wb.replyNotice}
          </div>
        ) : null}
        {timeline.turns.length === 0 && !readonly ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.emptyConversation} /> : null}
        {records.map((r) =>
          r.kind === 'turn' ? (
            <TurnView
              key={`t${r.turn.seq}`}
              turn={r.turn}
              selectedTool={props.selectedTool}
              onSelectTool={props.onSelectTool}
              {...(props.titles === undefined ? {} : { titles: props.titles })}
              {...(props.onOpenSkill === undefined ? {} : { onOpenSkill: props.onOpenSkill })}
              {...(props.renderPermission === undefined ? {} : { renderPermission: props.renderPermission })}
              {...(props.renderTrial === undefined ? {} : { renderTrial: props.renderTrial })}
            />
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
        <div style={{ padding: 8, position: 'relative' }} onKeyDownCapture={onKeyDownCapture}>
          {menu !== undefined ? (
            <div className="gl-skill-menu" role="listbox" aria-label="skill" data-testid="skill-menu">
              {menu.length === 0 ? <div className="gl-meta">{zh.wb.skills.menuEmpty}</div> : null}
              {menu.map((s, i) => (
                <div
                  key={`${s.source}:${s.plugin ?? ''}:${s.name}`}
                  role="option"
                  aria-selected={i === active}
                  className={`gl-skill-option${i === active ? ' is-active' : ''}`}
                  data-testid="skill-option"
                  onMouseDown={(e) => (e.preventDefault(), pick(s))}
                >
                  <span className="gl-mono">/{s.name}</span> <span className="gl-meta">{s.description}</span>{' '}
                  <span className="gl-meta">{s.source === 'plugin' ? s.plugin : zh.wb.skills.source[s.source]}</span>
                </div>
              ))}
              {skills.data?.partial ? <div className="gl-meta">{zh.wb.skills.partial}</div> : null}
            </div>
          ) : null}
          <Sender value={text} onChange={(v) => setText(v)} onSubmit={(v) => void send(v)} loading={running} onCancel={() => void cancel()} placeholder={zh.placeholder} />
        </div>
      )}
    </div>
  );
}
