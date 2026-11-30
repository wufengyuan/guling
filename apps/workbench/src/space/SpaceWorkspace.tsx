// Spec 057 P0-3 (H-41–H-44, design D3 step 1): a space's collaboration view, after the prototype's three columns —
// members grouped by org unit | activity capsules, the group chat, the plugin dock (placeholder) and 「进入本空间资料库」 |
// activity records (replay) and favourites. Display only: the server decides who may see, post, invite, close or summarise.
// Shares and summaries send (session, turn) only; message bodies render through the restricted Markdown renderer.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Empty, Form, Input, Modal, Radio, Select, Spin, Tag, Tooltip, message } from 'antd';
import { useMemo, useState, type ReactNode } from 'react';
import { ACTIVITY_KIND_TEXT, ACTIVITY_ROLE_TEXT, activities, activityPurpose, groupPeople, type Activity, type ActivityKind, type ActivityMessage, type SpacePerson } from '../api/activities.ts';
import { ApiError, type Me, type Session } from '../api/client.ts';
import { SafeMarkdown } from '../components/SafeMarkdown.tsx';
import { formatDateTime } from '../components/time.ts';
import { displayTitle } from '../text/sessionTitle.ts';

const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
const short = (iso: string) => formatDateTime(iso).replace(/:\d\d$/, '');

export interface SpaceWorkspaceProps {
  me: Me;
  spaceId: string;
  /** The member's sessions (the share picker lists the ones in this space). */
  sessions: Session[];
  onOpenSession(id: string): void;
  onLibrary(): void;
}

function Person({ p }: { p: SpacePerson }) {
  const off = p.status !== 'active';
  return (
    <div className={`gl-sp-person${off ? ' is-off' : ''}`} data-testid="space-person">
      <span className="gl-avatar">{[...p.displayName][0] ?? '·'}</span>
      <span className="gl-sp-person-text">
        <span>{p.displayName}</span>
        <span className="gl-meta">{[p.title, p.orgUnitName].filter(Boolean).join(' · ') || '—'}{off ? ' · 已停用' : ''}</span>
      </span>
    </div>
  );
}

/** Checkboxes of people grouped by org unit (only active ones can be picked). */
function PeoplePicker({ people, value, onChange, disabled, exclude = [] }: { people: SpacePerson[]; value: string[]; onChange(v: string[]): void; disabled?: boolean; exclude?: string[] }) {
  const groups = groupPeople(people.filter((p) => !exclude.includes(p.memberId)));
  if (groups.length === 0) return <div className="gl-meta">没有可邀请的成员</div>;
  return (
    <Checkbox.Group value={value} onChange={(v) => onChange(v as string[])} disabled={disabled} style={{ display: 'block', maxHeight: 260, overflow: 'auto' }}>
      {groups.map((g) => (
        <div key={g.unit} style={{ marginBottom: 6 }}>
          <div className="gl-meta">{g.unit}</div>
          {g.people.map((p) => (
            <Checkbox key={p.memberId} value={p.memberId} disabled={disabled === true || p.status !== 'active'} style={{ marginInlineStart: 0, marginRight: 12 }}>
              {p.displayName}
              {p.title ? <span className="gl-meta"> {p.title}</span> : null}
            </Checkbox>
          ))}
        </div>
      ))}
    </Checkbox.Group>
  );
}

function NewActivity({ spaceId, people, open, onClose, onCreated }: { spaceId: string; people: SpacePerson[]; open: boolean; onClose(): void; onCreated(a: Activity): void }) {
  const [form] = Form.useForm<{ title: string; kind: ActivityKind; leadMemberId?: string; secretaryMemberId?: string }>();
  const [members, setMembers] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const lead = Form.useWatch('leadMemberId', form);
  const secretary = Form.useWatch('secretaryMemberId', form);
  const ready = lead !== undefined && secretary !== undefined;
  const active = people.filter((p) => p.status === 'active').map((p) => ({ value: p.memberId, label: `${p.displayName}${p.orgUnitName ? `（${p.orgUnitName}）` : ''}` }));
  const submit = async (v: { title: string; kind: ActivityKind; leadMemberId: string; secretaryMemberId: string }) => {
    setBusy(true);
    setError(undefined);
    try {
      onCreated(await activities.create(spaceId, { title: v.title.trim(), kind: v.kind, leadMemberId: v.leadMemberId, secretaryMemberId: v.secretaryMemberId, memberIds: members }));
      form.resetFields();
      setMembers([]);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} title="新增活动" okText="发起并邀请" cancelText="取消" onCancel={onClose} okButtonProps={{ htmlType: 'submit', form: 'new-activity', loading: busy, disabled: !ready }} destroyOnHidden width={560}>
      {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} data-testid="new-activity-error" /> : null}
      <Form id="new-activity" form={form} layout="vertical" initialValues={{ kind: 'mdt' }} onFinish={(v) => void submit(v as never)}>
        <Form.Item label="活动名称" name="title" extra="请勿填写患者信息" rules={[{ required: true, whitespace: true, message: '请输入活动名称' }, { max: 60, message: '至多 60 个字符' }]}>
          <Input placeholder="如：心衰 MDT · 第 3 次讨论" aria-label="活动名称" />
        </Form.Item>
        <Form.Item label="类型" name="kind">
          <Select aria-label="活动类型" options={(Object.keys(ACTIVITY_KIND_TEXT) as ActivityKind[]).map((k) => ({ value: k, label: ACTIVITY_KIND_TEXT[k] }))} />
        </Form.Item>
        <div style={{ display: 'flex', gap: 12 }}>
          <Form.Item label="① LEAD（主持人）" name="leadMemberId" rules={[{ required: true, message: '请选择 LEAD' }]} style={{ flex: 1 }}>
            <Select showSearch optionFilterProp="label" placeholder="选择 LEAD" aria-label="LEAD" options={active} />
          </Form.Item>
          <Form.Item label="② 秘书长" name="secretaryMemberId" rules={[{ required: true, message: '请选择秘书长' }]} style={{ flex: 1 }}>
            <Select showSearch optionFilterProp="label" placeholder="选择秘书长" aria-label="秘书长" options={active} />
          </Form.Item>
        </div>
        <div style={{ fontWeight: 500, marginBottom: 6 }}>③ 邀请成员{ready ? null : <span className="gl-meta">（先选 LEAD 与秘书长）</span>}</div>
        <PeoplePicker people={people} value={members} onChange={setMembers} disabled={!ready} exclude={[lead, secretary].filter((x): x is string => x !== undefined)} />
        <p className="gl-meta" style={{ marginTop: 8 }}>只能邀请本空间的成员；你会自动加入活动。</p>
      </Form>
    </Modal>
  );
}

function ShareDialog({ activityId, sessions, open, onClose, onShared }: { activityId: string; sessions: Session[]; open: boolean; onClose(): void; onShared(): void }) {
  const [sessionId, setSessionId] = useState<string>();
  const [seq, setSeq] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const turns = useQuery({ queryKey: ['share-candidates', activityId, sessionId], queryFn: () => activities.shareCandidates(activityId, sessionId!), enabled: open && sessionId !== undefined, retry: false });
  const share = async () => {
    if (sessionId === undefined || seq === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      await activities.share(activityId, sessionId, seq);
      onShared();
      onClose();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} title="分享 AI 产出到活动" okText="分享" cancelText="取消" onOk={() => void share()} onCancel={onClose} okButtonProps={{ disabled: seq === undefined, loading: busy }} destroyOnHidden width={600}>
      <p className="gl-meta">从你在本空间、用途与活动一致的会话中选一条 AI 回复。分享的内容由服务器从会话记录中取出；回复中的患者标识保持为句柄。</p>
      {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} data-testid="share-error" /> : null}
      <Select
        style={{ width: '100%', marginBottom: 12 }}
        placeholder={sessions.length === 0 ? '本空间还没有你的会话' : '选择会话'}
        aria-label="选择会话"
        value={sessionId}
        onChange={(v: string) => {
          setSessionId(v);
          setSeq(undefined);
        }}
        options={sessions.map((s) => ({ value: s.id, label: `${displayTitle(s.title)} · ${short(s.createdAt)}` }))}
      />
      {turns.isFetching ? <Spin size="small" /> : null}
      {turns.error ? <Alert type="error" showIcon title={errText(turns.error)} /> : null}
      {turns.data !== undefined && turns.data.turns.length === 0 ? <div className="gl-meta">该会话没有已完成的回复</div> : null}
      <Radio.Group value={seq} onChange={(e) => setSeq(e.target.value as number)} style={{ display: 'block', maxHeight: 300, overflow: 'auto' }}>
        {(turns.data?.turns ?? []).map((t) => (
          <Radio key={t.seq} value={t.seq} style={{ display: 'flex', marginBottom: 8 }} data-testid="share-turn">
            <div style={{ fontWeight: 500 }}>{t.prompt || '（无提问文字）'}</div>
            <div className="gl-meta">{t.preview}</div>
          </Radio>
        ))}
      </Radio.Group>
    </Modal>
  );
}

function InviteDialog({ activityId, people, memberIds, open, onClose, onDone }: { activityId: string; people: SpacePerson[]; memberIds: string[]; open: boolean; onClose(): void; onDone(): void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const invite = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const r = await activities.invite(activityId, picked);
      void message.success(`已邀请 ${r.added} 人`);
      setPicked([]);
      onDone();
      onClose();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} title="邀请成员" okText="邀请" cancelText="取消" onOk={() => void invite()} onCancel={onClose} okButtonProps={{ disabled: picked.length === 0, loading: busy }} destroyOnHidden>
      {error ? <Alert type="error" showIcon title={error} style={{ marginBottom: 12 }} /> : null}
      <PeoplePicker people={people} value={picked} onChange={setPicked} exclude={memberIds} />
    </Modal>
  );
}

/** The secretary's 「请古灵汇总」: runs in their own session; the result is posted only after they confirm. */
function SummaryBar({ activity, onOpenSession, onPublished }: { activity: Activity; onOpenSession(id: string): void; onPublished(): void }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const summary = useQuery({ queryKey: ['activity-summary', activity.id], queryFn: () => activities.summary(activity.id), refetchInterval: (q) => (q.state.data?.state === 'running' ? 4000 : false) });
  const s = summary.data;
  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await fn();
      if (done) void message.success(done);
      await qc.invalidateQueries({ queryKey: ['activity-summary', activity.id] });
    } catch (e) {
      void message.error(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const open = activity.status === 'open';
  return (
    <div className="gl-sp-summary" data-testid="summary-bar">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ fontWeight: 500 }}>古灵汇总</span>
        <span className="gl-meta">在你的会话中生成，确认后才发回活动</span>
        <span style={{ flex: 1 }} />
        {s !== undefined && s.state !== 'none' && s.sessionId ? (
          <Button size="small" type="link" onClick={() => onOpenSession(s.sessionId!)} data-testid="summary-open-session">
            打开会话
          </Button>
        ) : null}
        {open ? (
          <Button size="small" onClick={() => void act(() => activities.requestSummary(activity.id), '已请古灵汇总')} loading={busy && s?.state !== 'ready'} disabled={s?.state === 'running'} data-testid="summary-request">
            {s?.state === 'ready' || s?.state === 'failed' ? '重新汇总' : '请古灵汇总'}
          </Button>
        ) : null}
      </div>
      {s?.state === 'running' ? <div className="gl-meta" data-testid="summary-running"><Spin size="small" /> 古灵正在汇总…</div> : null}
      {s?.state === 'failed' ? <Alert type="warning" showIcon title={s.reason === 'tools-used' ? '汇总过程中调用了工具，为防止工作区内容混入，不能发回活动；请打开会话检查后重新汇总。' : '这次汇总没有完成（可能被出域网关拒绝或会话已结束），可打开会话查看原因后重新汇总。'} data-testid="summary-failed" /> : null}
      {s?.state === 'ready' ? (
        <div className="gl-sp-preview" data-testid="summary-preview">
          <SafeMarkdown text={s.text ?? ''} breaks />
          {open ? (
            <Button type="primary" size="small" loading={busy} onClick={() => void act(async () => (await activities.publishSummary(activity.id), onPublished()), '已发回活动')} data-testid="summary-publish">
              确认发回活动
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function MessageItem({ m, onStar }: { m: ActivityMessage; onStar(): void }) {
  return (
    <div className={`gl-sp-msg${m.kind === 'summary' ? ' is-summary' : ''}`} data-testid="activity-message" data-kind={m.kind}>
      <div className="gl-sp-msg-head">
        <span className="gl-avatar">{m.kind === 'summary' ? '灵' : ([...m.authorName][0] ?? '·')}</span>
        <span style={{ fontWeight: 500 }}>{m.kind === 'summary' ? '古灵汇总' : m.authorName}</span>
        {m.kind === 'share' ? <Tag color="blue">分享的 AI 产出</Tag> : null}
        {m.kind === 'summary' ? <span className="gl-meta">由秘书长 {m.authorName} 确认发回</span> : null}
        <span className="gl-meta">{short(m.createdAt)}</span>
        <span style={{ flex: 1 }} />
        <Tooltip title={m.favorite ? '取消收藏' : '收藏'}>
          <button type="button" className={`gl-sp-star${m.favorite ? ' is-on' : ''}`} onClick={onStar} aria-label={m.favorite ? '取消收藏' : '收藏'} data-testid="message-star">
            {m.favorite ? '★' : '☆'}
          </button>
        </Tooltip>
      </div>
      <div className="gl-sp-msg-body">{m.kind === 'text' ? <div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div> : <SafeMarkdown text={m.body} breaks />}</div>
    </div>
  );
}

/** Messages after `after` (all pages): polling asks only for what is new (security review M4). */
async function messagesAfter(id: string, after0: number): Promise<ActivityMessage[]> {
  const out: ActivityMessage[] = [];
  for (let after = after0; ; ) {
    const page = (await activities.messages(id, after)).messages;
    out.push(...page);
    if (page.length < 200) return out;
    after = page.at(-1)!.seq;
  }
}

export function SpaceWorkspace({ me, spaceId, sessions, onOpenSession, onLibrary }: SpaceWorkspaceProps) {
  const qc = useQueryClient();
  const space = me.spaces.find((s) => s.id === spaceId);
  const [collapsed, setCollapsed] = useState(false);
  const [picked, setSelected] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const people = useQuery({ queryKey: ['space-people', spaceId], queryFn: () => activities.people(spaceId), retry: false });
  const list = useQuery({ queryKey: ['activities', spaceId], queryFn: () => activities.list(spaceId), retry: false, refetchInterval: 30_000 });
  const favorites = useQuery({ queryKey: ['activity-favorites', spaceId], queryFn: () => activities.favorites(spaceId), retry: false });
  const all = list.data?.activities ?? [];
  // The first open activity is shown when nothing is picked (or the pick disappeared).
  const current = all.find((a) => a.id === picked) ?? all.find((a) => a.status === 'open') ?? all[0];
  const selected = current?.id;
  const detail = useQuery({ queryKey: ['activity', selected], queryFn: () => activities.get(selected!), enabled: selected !== undefined, retry: false });
  const messages = useQuery({
    queryKey: ['activity-messages', selected],
    queryFn: async () => {
      const prev = qc.getQueryData<ActivityMessage[]>(['activity-messages', selected]) ?? [];
      return [...prev, ...(await messagesAfter(selected!, prev.at(-1)?.seq ?? 0))];
    },
    enabled: selected !== undefined,
    retry: false,
    refetchInterval: current?.status === 'open' ? 5000 : false,
  });
  const names = useMemo(() => new Map((people.data?.people ?? []).map((p) => [p.memberId, p.displayName])), [people.data]);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['activities', spaceId] });
    void qc.invalidateQueries({ queryKey: ['activity', selected] });
    void qc.invalidateQueries({ queryKey: ['activity-messages', selected] });
    void qc.invalidateQueries({ queryKey: ['activity-favorites', spaceId] });
  };
  const myId = me.member.id;
  const canLead = current !== undefined && (current.leadMemberId === myId || current.secretaryMemberId === myId);
  const isSecretary = current !== undefined && current.secretaryMemberId === myId;
  const open = current?.status === 'open';
  const send = async () => {
    if (current === undefined || text.trim() === '') return;
    setSending(true);
    try {
      await activities.post(current.id, text);
      setText('');
      void qc.invalidateQueries({ queryKey: ['activity-messages', current.id] });
    } catch (e) {
      void message.error(errText(e));
    } finally {
      setSending(false);
    }
  };
  const star = async (on: boolean, messageId?: string) => {
    if (current === undefined) return;
    try {
      await (messageId === undefined ? activities.favorite(current.id, on) : activities.favoriteMessage(current.id, messageId, on));
      if (messageId !== undefined) qc.setQueryData<ActivityMessage[]>(['activity-messages', current.id], (old) => old?.map((m) => (m.id === messageId ? { ...m, favorite: on } : m)));
      void qc.invalidateQueries({ queryKey: ['activities', spaceId] });
      void qc.invalidateQueries({ queryKey: ['activity-favorites', spaceId] });
    } catch (e) {
      void message.error(errText(e));
    }
  };
  if (people.error || list.error) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', flex: 1 }} data-testid="space-workspace-error">
        <Empty description={errText(people.error ?? list.error)} />
      </div>
    );
  }
  const record = (a: Activity) => (
    <button type="button" key={a.id} className={`gl-sp-record${a.id === selected ? ' is-active' : ''}`} onClick={() => setSelected(a.id)} data-testid="activity-record">
      <span>
        {a.title}
        {a.favorite ? ' ★' : ''}
      </span>
      <span className="gl-meta">
        {short(a.createdAt)} · LEAD {names.get(a.leadMemberId) ?? '—'} · {a.memberCount ?? 0} 人
      </span>
    </button>
  );
  const dock: ReactNode = (
    <div className="gl-sp-dock" data-testid="plugin-dock">
      {['进入 MDT', '病历质控', '知识库', '收藏', '更多'].map((x) => (
        <Tooltip key={x} title="插件坞：即将提供">
          <Button size="small" disabled>
            {x}
          </Button>
        </Tooltip>
      ))}
      <span style={{ flex: 1 }} />
      <Button size="small" type="primary" onClick={onLibrary} data-testid="space-library">
        进入本空间资料库
      </Button>
    </div>
  );
  return (
    <div className={`gl-sp${collapsed ? ' is-collapsed' : ''}`} data-testid="space-workspace">
      <aside className="gl-sp-col gl-sp-left" data-testid="space-members">
        <div className="gl-sp-col-head">
          {collapsed ? null : <span>成员 · {space?.name ?? ''}</span>}
          <button type="button" className="gl-icon-btn" onClick={() => setCollapsed((v) => !v)} aria-label={collapsed ? '展开成员栏' : '收起成员栏'}>
            {collapsed ? '›' : '‹'}
          </button>
        </div>
        {collapsed ? null : (
          <div className="gl-sp-scroll">
            <div className="gl-meta" style={{ margin: '0 0 6px' }}>按组织架构</div>
            {people.isLoading ? <Spin size="small" /> : null}
            {groupPeople(people.data?.people ?? []).map((g) => (
              <div key={g.unit} data-testid="space-people-group">
                <div className="gl-sp-group">{g.unit}</div>
                {g.people.map((p) => <Person key={p.memberId} p={p} />)}
              </div>
            ))}
          </div>
        )}
      </aside>
      <section className="gl-sp-mid">
        <div className="gl-sp-capsules" data-testid="activity-capsules">
          {all.filter((a) => a.status === 'open' || a.id === selected).map((a) => (
            <button type="button" key={a.id} className={`gl-sp-capsule${a.id === selected ? ' is-active' : ''}`} onClick={() => setSelected(a.id)} data-testid="activity-capsule">
              {a.title}
              {a.status === 'closed' ? '（已结束）' : ''}
            </button>
          ))}
          <button type="button" className="gl-sp-capsule is-new" onClick={() => setCreating(true)} data-testid="new-activity">
            + 新增活动
          </button>
        </div>
        <div className="gl-sp-chat">
          {current === undefined ? (
            <div className="gl-meta" style={{ margin: 'auto', textAlign: 'center' }} data-testid="activity-empty">
              {list.isLoading ? <Spin size="small" /> : '选择上方活动胶囊进入活动，或「新增活动」：先选 LEAD 与秘书长，再邀请本空间成员。'}
            </div>
          ) : (
            <>
              <div className="gl-sp-chat-head" data-testid="activity-head">
                <span style={{ fontWeight: 600 }}>{current.title}</span>
                <span className="gl-chip is-blue">{ACTIVITY_KIND_TEXT[current.kind]}</span>
                <span className="gl-chip">LEAD {names.get(current.leadMemberId) ?? '—'}</span>
                <span className="gl-chip">秘书长 {names.get(current.secretaryMemberId) ?? '—'}</span>
                <Tooltip title={(detail.data?.members ?? []).map((m) => `${m.displayName}（${ACTIVITY_ROLE_TEXT[m.role]}）`).join('、')}>
                  <span className="gl-chip">成员 {detail.data?.members.length ?? current.memberCount ?? 0} 人</span>
                </Tooltip>
                {open ? null : <Tag>已结束 · 回放</Tag>}
                <span style={{ flex: 1 }} />
                <Button size="small" type="text" onClick={() => void star(!current.favorite)} data-testid="activity-star" aria-label={current.favorite ? '取消收藏活动' : '收藏活动'}>
                  {current.favorite ? '★' : '☆'}
                </Button>
                {canLead && open ? (
                  <>
                    <Button size="small" onClick={() => setInviting(true)} data-testid="activity-invite">
                      邀请
                    </Button>
                    <Button
                      size="small"
                      danger
                      onClick={() =>
                        Modal.confirm({
                          title: '结束该活动？',
                          content: '结束后不能再发言、分享或邀请，记录仍可回放。',
                          okText: '结束',
                          cancelText: '取消',
                          onOk: async () => {
                            try {
                              await activities.close(current.id);
                              refresh();
                            } catch (e) {
                              void message.error(errText(e));
                            }
                          },
                        })
                      }
                      data-testid="activity-close"
                    >
                      结束活动
                    </Button>
                  </>
                ) : null}
              </div>
              <div className="gl-sp-messages" data-testid="activity-messages">
                {messages.isLoading ? <Spin size="small" /> : null}
                {messages.error ? <Alert type="error" showIcon title={errText(messages.error)} /> : null}
                {messages.data !== undefined && messages.data.length === 0 ? <div className="gl-meta">还没有发言。可以发言，或把你会话中的 AI 产出分享到这里。</div> : null}
                {(messages.data ?? []).map((m) => <MessageItem key={m.id} m={m} onStar={() => void star(!m.favorite, m.id)} />)}
              </div>
              {isSecretary ? <SummaryBar activity={current} onOpenSession={onOpenSession} onPublished={refresh} /> : null}
            </>
          )}
        </div>
        {current !== undefined && open ? (
          <div className="gl-sp-composer">
            <Input.TextArea
              value={text}
              onChange={(e) => setText(e.target.value)}
              autoSize={{ minRows: 2, maxRows: 6 }}
              maxLength={4000}
              placeholder={`在「${space?.name ?? ''}」内发言：Enter 发送，Shift+Enter 换行（请勿填写真实患者信息）`}
              aria-label="活动发言"
              onPressEnter={(e) => {
                if (e.shiftKey || e.nativeEvent.isComposing) return;
                e.preventDefault();
                void send();
              }}
            />
            <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
              <Button size="small" onClick={() => setSharing(true)} data-testid="share-ai-output">
                分享 AI 产出
              </Button>
              <span style={{ flex: 1 }} />
              <Button size="small" type="primary" loading={sending} disabled={text.trim() === ''} onClick={() => void send()} data-testid="activity-send">
                发送
              </Button>
            </div>
          </div>
        ) : null}
        {dock}
      </section>
      <aside className="gl-sp-col gl-sp-right" data-testid="activity-records">
        <div className="gl-sp-col-head">
          <span>活动记录</span>
        </div>
        <div className="gl-sp-scroll">
          <div className="gl-sp-group">进行中</div>
          {all.filter((a) => a.status === 'open').map(record)}
          {all.some((a) => a.status === 'open') ? null : <div className="gl-meta">暂无</div>}
          <div className="gl-sp-group">既往活动</div>
          {all.filter((a) => a.status === 'closed').map(record)}
          {all.some((a) => a.status === 'closed') ? null : <div className="gl-meta">暂无</div>}
          <div className="gl-sp-group">收藏内容</div>
          {(favorites.data?.messages ?? []).map((m) => (
            <button type="button" key={m.id} className="gl-sp-record" onClick={() => setSelected(m.activityId)} data-testid="favorite-message">
              <span>收藏：{m.kind === 'summary' ? '古灵汇总 · ' : ''}{m.body.replace(/\s+/g, ' ').slice(0, 40)}</span>
              <span className="gl-meta">
                {m.activityTitle} · {short(m.createdAt)}
              </span>
            </button>
          ))}
          {(favorites.data?.messages.length ?? 0) === 0 ? <div className="gl-meta">在消息右侧点 ☆ 收藏</div> : null}
        </div>
      </aside>
      <NewActivity
        spaceId={spaceId}
        people={people.data?.people ?? []}
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(a) => {
          setCreating(false);
          setSelected(a.id);
          void qc.invalidateQueries({ queryKey: ['activities', spaceId] });
        }}
      />
      {current !== undefined ? (
        <>
          <ShareDialog activityId={current.id} sessions={sessions.filter((s) => s.spaceId === spaceId && s.purpose === activityPurpose(current.kind))} open={sharing} onClose={() => setSharing(false)} onShared={refresh} />
          <InviteDialog activityId={current.id} people={people.data?.people ?? []} memberIds={(detail.data?.members ?? []).map((m) => m.memberId)} open={inviting} onClose={() => setInviting(false)} onDone={refresh} />
        </>
      ) : null}
    </div>
  );
}
