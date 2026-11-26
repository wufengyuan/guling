import { Sender } from '@ant-design/x';
import { useQuery } from '@tanstack/react-query';
import { Alert, Dropdown, Empty, Switch, Tooltip, message } from 'antd';
import { useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { ApiError, api, type Session } from '../api/client.ts';
import { market, type SessionSkill } from '../api/market.ts';
import type { SessionEvent } from '../events/types.ts';
import { zh } from '../i18n/zh.ts';
import { reduceEvents } from '../timeline/model.ts';
import { useRevealView } from '../reveal/context.tsx';
import { HiddenEvents, MarkView, TurnView, type TurnExtras } from './Timeline.tsx';
import { IconPlus, IconShield } from './icons.tsx';
import { IMAGE_TYPES, ImageChips, imageFilesOf, usePendingImages } from './ComposerImages.tsx';
import { QueuedChips, useSendQueue, type QueuedMessage } from './SendQueue.tsx';

/**
 * Spec 042 2026-11-23 (DSH composer): "+" (insert a skill; attachments later), the permission mode, the model of the
 * session's route, and the round send button (Sender's own).
 */
function ComposerFoot(p: { personal: boolean; onSkill(): void; onImage(): void; model?: { name: string; egress: boolean }; permissionMode?: string }) {
  return (
    <div className="gl-composer-foot" data-testid="composer-foot">
      <Dropdown
        trigger={['click']}
        menu={{
          items: [
            { key: 'skill', label: '插入 skill', disabled: !p.personal, onClick: p.onSkill },
            // Spec 052: images (paste and drop work too).
            { key: 'image', label: '添加图片', onClick: p.onImage },
          ],
        }}
      >
        <button type="button" className="gl-round-btn" aria-label="添加" data-testid="composer-plus">
          <IconPlus size={16} />
        </button>
      </Dropdown>
      <Tooltip title={p.personal ? '工具在你的个人实例沙箱中运行，文件改动只在你的工作区内' : '只使用古灵登记的工具，写操作需要审批'}>
        <span className="gl-chip" data-testid="permission-mode">
          <IconShield size={12} />
          {p.permissionMode ?? (p.personal ? '工作区内修改' : '写操作需审批')}
        </span>
      </Tooltip>
      <span style={{ flex: 1 }} />
      {p.model !== undefined ? (
        <Tooltip title={p.model.egress ? '该模型可能在域外，请求经出域网关复核' : '域内模型，请求不离开本单位'}>
          <span className="gl-meta" data-testid="composer-model">
            {p.model.name} · {p.model.egress ? zh.preset.mayEgress : zh.preset.inDomain}
          </span>
        </Tooltip>
      ) : null}
    </div>
  );
}

const MENU_MAX = 50;

/** Spec 052: let files be dropped on the composer. */
const onDragOver = (e: DragEvent) => {
  if ([...e.dataTransfer.types].includes('Files')) e.preventDefault();
};

/** Spec 042 AC10: the `/` menu's filter — name prefix first, then description match. */
export function filterSkills(skills: readonly SessionSkill[], query: string): SessionSkill[] {
  const q = query.toLowerCase();
  const prefix = skills.filter((s) => s.name.toLowerCase().startsWith(q));
  const rest = skills.filter((s) => !s.name.toLowerCase().startsWith(q) && (s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)));
  return [...prefix, ...rest].slice(0, MENU_MAX);
}

/**
 * AC5/AC6: the session record — turns, steps, notices — and the input. Spec 042 2026-11-23: the `/` menu is a popover
 * (name, description, plugin title), the composer is DSH-style with a status line; `trace` (the header's "轨迹" tab) shows
 * every event; without it the "显示全部事件" switch stays in the record. `welcome` is shown before the first turn.
 */
export function Conversation(props: { session: Session; events: SessionEvent[]; selectedTool: string | undefined; onSelectTool(id: string): void; onSkillsLoaded?: (skills: SessionSkill[]) => void; trace?: boolean; welcome?: string; banner?: ReactNode; hideDomainOnlyNotice?: boolean; model?: { name: string; egress: boolean }; permissionMode?: string; composerDock?: ReactNode } & TurnExtras) {
  const timeline = useMemo(() => reduceEvents(props.events), [props.events]);
  const reveal = useRevealView();
  const [text, setText] = useState('');
  const [error, setError] = useState<string>();
  const [showAllLocal, setShowAll] = useState(false);
  const showAll = props.trace ?? showAllLocal;
  const [active, setActive] = useState(0);
  // Spec 052: images waiting to be sent with the next message.
  const pending = usePendingImages();
  const fileInput = useRef<HTMLInputElement>(null);
  const addImages = (files: readonly File[]) => {
    const problems = pending.add(files);
    if (problems.length > 0) void message.warning(problems.join('；'));
  };
  const onPasteCapture = (e: ClipboardEvent) => {
    const files = imageFilesOf(e.clipboardData);
    if (files.length === 0) return;
    e.preventDefault();
    addImages(files);
  };
  const onDrop = (e: DragEvent) => {
    const files = imageFilesOf(e.dataTransfer);
    if (files.length === 0) return;
    e.preventDefault();
    addImages(files);
  };
  const readonly = timeline.ended || props.session.status === 'closed' || props.session.status === 'interrupted';
  const running = timeline.turns.some((t) => !t.done);
  const personal = props.session.instanceClass === 'personal';
  const lastUsage = timeline.turns.toReversed().find((t) => t.usage?.used !== undefined && t.usage.size)?.usage;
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
    if (raw.trim() === '' && pending.images.length === 0) return;
    setError(undefined);
    // Spec 023 AC11: values shown on this page go back to their handles before sending (convenience, not a control).
    const swapped = reveal?.store.replaceInText(raw) ?? { text: raw, replaced: false };
    const value = swapped.text;
    try {
      const images = await pending.payload();
      // 2026-11-26 (DSH): while a turn runs, the message waits in the queue ("排队中") and goes after the turn.
      if (running) queue.add(value, images);
      else await api.send(props.session.id, value, images);
      if (swapped.replaced) void message.info(zh.reveal.replaced);
      setText('');
      pending.clear();
    } catch (e) {
      setError(e instanceof ApiError ? (e.status === 429 ? zh.queueFull : e.message) : String(e));
    }
  };
  const queue = useSendQueue({
    running,
    turns: timeline.turns.length,
    dispatch: async (m: QueuedMessage) => {
      try {
        await api.send(props.session.id, m.text, m.images);
        return true;
      } catch (e) {
        setError(e instanceof ApiError ? (e.status === 429 ? zh.queueFull : e.message) : String(e));
        return false;
      }
    },
  });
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
    // Spec 052: a message of images only (the send button needs text; Enter sends it).
    if ((menu === undefined || menu.length === 0) && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && text.trim() === '' && pending.images.length > 0) {
      e.preventDefault();
      e.stopPropagation();
      void send('');
      return;
    }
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
      {props.banner}
      <div style={{ flex: 1, overflow: 'auto' }} data-testid="conversation">
        <div className="gl-conv">
        {personal ? (
          <div className="gl-meta" data-testid="reply-notice" style={{ marginBottom: 8 }}>
            {zh.wb.replyNotice}
          </div>
        ) : null}
        {props.welcome !== undefined && timeline.turns.length === 0 ? (
          <div className="gl-card" data-testid="welcome" style={{ lineHeight: 1.8 }}>
            {props.welcome}
          </div>
        ) : null}
        {timeline.turns.length === 0 && !readonly && props.welcome === undefined ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh.emptyConversation} /> : null}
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
              sessionId={props.session.id}
            />
          ) : (
            <MarkView key={`m${r.mark.seq}`} mark={r.mark} />
          ),
        )}
        {/* Spec 042 2026-11-23 (P1-7): the domain-only notice is the header chip; it is not repeated in the record. */}
        {timeline.notices.filter((n) => !(props.hideDomainOnlyNotice === true && n.type === 'session.domain-only')).map((n) => (
          <div key={n.seq} className="gl-notice" data-testid="notice">
            {n.text}
          </div>
        ))}
        {props.trace === undefined ? (
          <div className="gl-meta">
            <Switch size="small" checked={showAll} onChange={setShowAll} /> {zh.showAll}
          </div>
        ) : null}
        <HiddenEvents timeline={timeline} show={showAll} />
        </div>
      </div>
      {error ? <Alert type="error" showIcon closable title={error} onClose={() => setError(undefined)} style={{ margin: '0 8px 8px' }} /> : null}
      {readonly ? (
        <Alert type="info" title={zh.readonly} style={{ margin: 8 }} data-testid="readonly" />
      ) : (
        <div className="gl-composer" onKeyDownCapture={onKeyDownCapture} onPasteCapture={onPasteCapture} onDragOver={onDragOver} onDrop={onDrop}>
          <input
            ref={fileInput}
            type="file"
            accept={IMAGE_TYPES.join(',')}
            multiple
            hidden
            data-testid="composer-image-input"
            onChange={(e) => {
              addImages([...(e.target.files ?? [])]);
              e.target.value = '';
            }}
          />
          {menu !== undefined ? (
            <div className="gl-skill-menu" role="listbox" aria-label="skill" data-testid="skill-menu">
              <div className="gl-skill-menu-head">
                <span>skill{slash?.[1] ? ` · 筛选 “${slash[1]}”` : ''}</span>
                <span>↑↓ 选择 · Enter 插入</span>
              </div>
              {menu.length === 0 ? <div className="gl-meta" style={{ padding: '4px 10px' }}>{(skills.data?.skills ?? []).length === 0 ? zh.wb.skills.menuEmpty : '没有匹配的 skill'}</div> : null}
              {menu.map((s, i) => (
                <div
                  key={`${s.source}:${s.plugin ?? ''}:${s.name}`}
                  role="option"
                  aria-selected={i === active}
                  className={`gl-skill-option${i === active ? ' is-active' : ''}`}
                  data-testid="skill-option"
                  onMouseEnter={() => setActive(i)}
                  onMouseDown={(e) => (e.preventDefault(), pick(s))}
                >
                  <span className="gl-skill-name">/{s.name}</span> <span className="gl-skill-desc">{s.description}</span>{' '}
                  <span className="gl-skill-from">{s.source === 'plugin' ? (props.titles?.get(s.plugin ?? '') ?? s.plugin) : zh.wb.skills.source[s.source]}</span>
                </div>
              ))}
              {skills.data?.partial ? <div className="gl-meta" style={{ padding: '4px 10px' }}>{zh.wb.skills.partial}</div> : null}
            </div>
          ) : null}
          {/* Spec 051 revision: plugins' composer decorations (`conversation.composer.dock`), each in its own sandboxed frame. */}
          {props.composerDock ? <div className="gl-composer-dock" data-testid="composer-dock" style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, alignItems: 'flex-end' }}>{props.composerDock}</div> : null}
          <QueuedChips queue={queue.queue} onRemove={queue.remove} />
          <Sender
            value={text}
            onChange={(v) => setText(v)}
            onSubmit={(v) => void send(v)}
            // 2026-11-26 (DSH): with text typed during a turn the button sends (queues); with an empty input it stops.
            loading={running && text.trim() === '' && pending.images.length === 0}
            onCancel={() => void cancel()}
            placeholder={zh.placeholder}
            header={pending.images.length > 0 ? <ImageChips images={pending.images} onRemove={pending.remove} /> : undefined}
            autoSize={{ minRows: 2, maxRows: 8 }}
            // Spec 042 2026-11-23 (DSH composer): "+" (insert a skill; attachments later), the permission mode, the model
            // of the session's route, and the round send button (Sender's own).
            footer={<ComposerFoot personal={personal} onSkill={() => setText('/')} onImage={() => fileInput.current?.click()} {...(props.model === undefined ? {} : { model: props.model })} {...(props.permissionMode === undefined ? {} : { permissionMode: props.permissionMode })} />}
          />
          {timeline.turns.length > 0 ? (
            <div className="gl-status-line" data-testid="status-line">
              {zh.shell.rounds(timeline.turns.length)}
              {lastUsage?.used !== undefined ? ` · ${lastUsage.used.toLocaleString('zh-CN')} tok` : ''}
              {lastUsage?.used !== undefined && lastUsage.size ? ` · ${zh.shell.context(Math.round((lastUsage.used / lastUsage.size) * 100))}` : ''}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
