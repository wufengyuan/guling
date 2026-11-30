-- 0073：规格 057 P0-3（原型期，2026-11-30）：空间协作——活动与群聊第一步（设计 D3，决定 5）。
-- 活动属于一个空间，有 LEAD 与秘书长；成员只能从该空间的正式成员中邀请（服务判定只邀请状态正常的成员，触发器兜底"须是空间成员"）。
-- 群消息三类：text（成员发言）、share（成员把自己会话中的一轮 AI 回复分享到活动，内容由 server 从会话事件取出）、summary（秘书长
-- 在本人会话中让古灵汇总、确认后发回，同样由 server 从会话事件取出）。消息正文是临床讨论，按 L3 对待：只以租户列密钥加密存储
-- （body_enc，列 activity_messages.body，行键为消息 id，从第一次写入起就是密文，不在回填清单中），写入前经敏感标识检测。
-- 消息只增不改不删（只授予 select / insert）；作者须是该活动成员且活动未结束（触发器兜底，服务先判定）。
-- 只有活动成员能读写（服务判定，且须仍是该空间的正式成员）；只有 server（guling_app）读写，按租户 RLS。

create table space_activities (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  space_id uuid not null,
  title text not null check (length(title) between 1 and 60),
  kind text not null check (kind in ('mdt', 'qc', 'nursing', 'custom')),
  status text not null default 'open' check (status in ('open', 'closed')),
  lead_member_id uuid not null,
  secretary_member_id uuid not null,
  created_by uuid not null,
  summary_session_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz,
  unique (tenant_id, id),
  check ((status = 'closed') = (closed_at is not null)),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id) on delete cascade,
  foreign key (tenant_id, lead_member_id) references members (tenant_id, id),
  foreign key (tenant_id, secretary_member_id) references members (tenant_id, id),
  foreign key (tenant_id, created_by) references members (tenant_id, id)
);
create index space_activities_by_space on space_activities (tenant_id, space_id, created_at desc);
comment on table space_activities is '规格 057：空间活动（MDT、质控、护理质量等，有 LEAD 与秘书长）';
comment on column space_activities.id is 'L1 加密:否 活动 id';
comment on column space_activities.tenant_id is 'L1 加密:否 所属租户';
comment on column space_activities.space_id is 'L1 加密:否 所属空间';
comment on column space_activities.title is 'L2 加密:否 活动标题（≤ 60 字，写入前经敏感标识检测，界面提示勿填患者信息）';
comment on column space_activities.kind is 'L1 加密:否 类型（mdt / qc 质控 / nursing 护理质量 / custom 其他）';
comment on column space_activities.status is 'L1 加密:否 状态（open 进行中 / closed 已结束）';
comment on column space_activities.lead_member_id is 'L1 加密:否 LEAD（主持人）';
comment on column space_activities.secretary_member_id is 'L1 加密:否 秘书长（记录与「请古灵汇总」）';
comment on column space_activities.created_by is 'L1 加密:否 创建者';
comment on column space_activities.summary_session_id is 'L1 加密:否 秘书长最近一次「请古灵汇总」所用的本人会话（汇总在该会话中生成，确认后发回）';
comment on column space_activities.created_at is 'L1 加密:否 创建时间';
comment on column space_activities.updated_at is 'L1 加密:否 修改时间';
comment on column space_activities.closed_at is 'L1 加密:否 结束时间';
alter table space_activities enable row level security;
alter table space_activities force row level security;
create policy tenant_isolation on space_activities
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on space_activities to guling_app;
grant update (status, closed_at, summary_session_id, updated_at) on space_activities to guling_app;

create table activity_members (
  tenant_id uuid not null,
  activity_id uuid not null,
  member_id uuid not null,
  role text not null check (role in ('lead', 'secretary', 'member')),
  invited_by uuid not null,
  invited_at timestamptz not null default now(),
  joined_at timestamptz,
  primary key (tenant_id, activity_id, member_id),
  foreign key (tenant_id, activity_id) references space_activities (tenant_id, id) on delete cascade,
  foreign key (tenant_id, member_id) references members (tenant_id, id),
  foreign key (tenant_id, invited_by) references members (tenant_id, id)
);
create index activity_members_by_member on activity_members (tenant_id, member_id);
comment on table activity_members is '规格 057：活动成员（LEAD、秘书长与受邀成员）';
comment on column activity_members.tenant_id is 'L1 加密:否 所属租户';
comment on column activity_members.activity_id is 'L1 加密:否 活动';
comment on column activity_members.member_id is 'L1 加密:否 成员（须是活动所在空间的成员）';
comment on column activity_members.role is 'L1 加密:否 活动角色（lead / secretary / member）';
comment on column activity_members.invited_by is 'L1 加密:否 邀请人';
comment on column activity_members.invited_at is 'L1 加密:否 邀请时间';
comment on column activity_members.joined_at is 'L1 加密:否 首次进入活动的时间';
alter table activity_members enable row level security;
alter table activity_members force row level security;
create policy tenant_isolation on activity_members
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on activity_members to guling_app;
grant update (joined_at) on activity_members to guling_app;

-- Backstop (the service checks first): an activity member must be a regular member of the activity's space.
create function activity_members_space_guard() returns trigger
language plpgsql as $$
begin
  if not exists (
    select 1 from space_activities a join space_members sm on sm.tenant_id = a.tenant_id and sm.space_id = a.space_id
     where a.tenant_id = new.tenant_id and a.id = new.activity_id and sm.member_id = new.member_id
  ) then
    raise exception 'activity member must belong to the activity''s space' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
create trigger activity_members_space_guard before insert on activity_members
  for each row execute function activity_members_space_guard();

create table activity_messages (
  id uuid primary key,
  tenant_id uuid not null,
  activity_id uuid not null,
  seq bigint generated always as identity,
  author_id uuid not null,
  kind text not null check (kind in ('text', 'share', 'summary')),
  body_enc bytea not null check (octet_length(body_enc) between 34 and 200050),
  source_session_id uuid,
  source_seq bigint check (source_seq is null or source_seq > 0),
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, activity_id, id),
  -- A shared reply and a summary name the session turn they came from; a member's own text names none.
  check ((kind = 'text') = (source_session_id is null and source_seq is null)),
  foreign key (tenant_id, activity_id) references space_activities (tenant_id, id) on delete cascade,
  foreign key (tenant_id, author_id) references members (tenant_id, id)
);
create index activity_messages_by_activity on activity_messages (tenant_id, activity_id, seq);
-- One summary session is published to its activity at most once.
create unique index activity_messages_summary_once on activity_messages (tenant_id, activity_id, source_session_id) where kind = 'summary';
comment on table activity_messages is '规格 057：活动群消息（正文加密，只增不改）';
comment on column activity_messages.id is 'L1 加密:否 消息 id（正文密文的行键）';
comment on column activity_messages.tenant_id is 'L1 加密:否 所属租户';
comment on column activity_messages.activity_id is 'L1 加密:否 活动';
comment on column activity_messages.seq is 'L1 加密:否 顺序号（轮询游标）';
comment on column activity_messages.author_id is 'L1 加密:否 发言成员（古灵汇总为确认发回的秘书长）';
comment on column activity_messages.kind is 'L1 加密:否 类型（text 发言 / share 分享 AI 产出 / summary 古灵汇总）';
comment on column activity_messages.body_enc is 'L3 加密:是 正文（租户列密钥加密；临床讨论可能含患者信息；写入前经敏感标识检测）';
comment on column activity_messages.source_session_id is 'L1 加密:否 来源会话（分享与汇总；只有其本人能打开）';
comment on column activity_messages.source_seq is 'L1 加密:否 来源轮次（该轮用户消息事件的序号）';
comment on column activity_messages.created_at is 'L1 加密:否 发送时间';
alter table activity_messages enable row level security;
alter table activity_messages force row level security;
create policy tenant_isolation on activity_messages
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on activity_messages to guling_app;

-- Backstop (the service checks first): the author is a member of the activity and the activity is still open.
create function activity_messages_author_guard() returns trigger
language plpgsql as $$
begin
  if not exists (
    select 1 from space_activities a join activity_members am on am.tenant_id = a.tenant_id and am.activity_id = a.id
     where a.tenant_id = new.tenant_id and a.id = new.activity_id and a.status = 'open' and am.member_id = new.author_id
  ) then
    raise exception 'activity message author must be a member of an open activity' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;
create trigger activity_messages_author_guard before insert on activity_messages
  for each row execute function activity_messages_author_guard();

-- 「请古灵汇总」 sessions (security review H1 / M3): every session opened for a summary is listed here for good. The tool bus
-- and the kernel permission handler refuse every tool call of a listed session (the summary turn reads only the prompt);
-- the reply is publishable only when the session's first user message is the server's prompt (it carries this request's
-- random nonce, which nothing else in the session can know before that message).
create table activity_summary_sessions (
  tenant_id uuid not null,
  session_id uuid not null,
  activity_id uuid not null,
  requested_by uuid not null,
  prompt_nonce text not null check (prompt_nonce ~ '^n_[A-Za-z0-9_-]{12}$'),
  created_at timestamptz not null default now(),
  primary key (tenant_id, session_id),
  foreign key (tenant_id, activity_id) references space_activities (tenant_id, id) on delete cascade,
  foreign key (tenant_id, requested_by) references members (tenant_id, id)
);
comment on table activity_summary_sessions is '规格 057：秘书长「请古灵汇总」所用的本人会话（这些会话的工具调用一律拒绝）';
comment on column activity_summary_sessions.tenant_id is 'L1 加密:否 所属租户';
comment on column activity_summary_sessions.session_id is 'L1 加密:否 汇总所在的秘书长本人会话';
comment on column activity_summary_sessions.activity_id is 'L1 加密:否 活动';
comment on column activity_summary_sessions.requested_by is 'L1 加密:否 请求汇总的秘书长';
comment on column activity_summary_sessions.prompt_nonce is 'L1 加密:否 server 发出的汇总提示词中的随机标记（核对会话首条消息就是该提示词）';
comment on column activity_summary_sessions.created_at is 'L1 加密:否 请求时间';
alter table activity_summary_sessions enable row level security;
alter table activity_summary_sessions force row level security;
create policy tenant_isolation on activity_summary_sessions
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on activity_summary_sessions to guling_app;
-- The data plane's tool bus only checks whether a session is listed (column grant; nothing else of the row).
grant select (tenant_id, session_id) on activity_summary_sessions to guling_dataplane;

create table activity_favorites (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  member_id uuid not null,
  activity_id uuid not null,
  message_id uuid,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, member_id) references members (tenant_id, id),
  foreign key (tenant_id, activity_id) references space_activities (tenant_id, id) on delete cascade,
  -- A favourite message belongs to the favourite's activity (not checked while message_id is null).
  foreign key (tenant_id, activity_id, message_id) references activity_messages (tenant_id, activity_id, id) on delete cascade
);
create unique index activity_favorites_activity on activity_favorites (tenant_id, member_id, activity_id) where message_id is null;
create unique index activity_favorites_message on activity_favorites (tenant_id, member_id, message_id) where message_id is not null;
comment on table activity_favorites is '规格 057：成员收藏的活动（★）与活动消息（收藏内容）';
comment on column activity_favorites.id is 'L1 加密:否 收藏 id';
comment on column activity_favorites.tenant_id is 'L1 加密:否 所属租户';
comment on column activity_favorites.member_id is 'L1 加密:否 收藏的成员（只对本人可见）';
comment on column activity_favorites.activity_id is 'L1 加密:否 活动';
comment on column activity_favorites.message_id is 'L1 加密:否 消息（空 = 收藏整个活动）';
comment on column activity_favorites.created_at is 'L1 加密:否 收藏时间';
alter table activity_favorites enable row level security;
alter table activity_favorites force row level security;
create policy tenant_isolation on activity_favorites
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on activity_favorites to guling_app;
