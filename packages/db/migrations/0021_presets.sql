-- 0021：Agent 工厂 preset（规格 036，ADR-0041）与试跑底座的实例标记（ADR-0043，规格 036 先于 038 实施，由本迁移创建）。
-- preset 是会话的属性：说明（server 合并渲染进同级目录的一个 AGENTS.md）、工具收窄、按会话模型。没有任何 DSH patch 通路。
-- 草稿只属于作者（仓储查询按 author_id 过滤）；发布版本不可变；会话行快照不可改。所有新表带 tenant_id 并强制 RLS，只授予 guling_app。

-- ── 试跑池实例标记（ADR-0043）────────────────────────────────────
alter table kernel_instances add column trial boolean not null default false;
comment on column kernel_instances.trial is 'L0 加密:否 试跑池实例（pool = trial，只承载试跑会话；ADR-0043）';

-- ── preset 系列（只在首次发布时创建）─────────────────────────────
create table presets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  space_id uuid not null,
  name text not null check (name ~ '^[a-z0-9][a-z0-9_-]{0,47}$' and name <> 'default'),
  status text not null default 'active' check (status in ('active', 'retired')),
  current_revision_id uuid not null,
  end_sessions_requested boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  retired_at timestamptz,
  retired_by uuid,
  retire_reason text check (char_length(retire_reason) between 1 and 200),
  unique (tenant_id, id),
  unique (tenant_id, space_id, id),
  unique (tenant_id, space_id, name),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, retired_by) references members (tenant_id, id),
  check (not end_sessions_requested or status = 'retired'),
  check ((status = 'retired') = (retired_at is not null))
);
comment on column presets.id is 'L1 加密:否 preset 标识';
comment on column presets.tenant_id is 'L1 加密:否 所属租户';
comment on column presets.space_id is 'L1 加密:否 所属空间（preset 只在本空间可用）';
comment on column presets.name is 'L1 加密:否 名称（空间内唯一，批准时占用；不得为 default）';
comment on column presets.status is 'L1 加密:否 active / retired（停用后不能重新启用）';
comment on column presets.current_revision_id is 'L1 加密:否 当前发布版本';
comment on column presets.end_sessions_requested is 'L1 加密:否 停用时要求结束使用中的会话（只能由假变真，清扫器据此兜底关闭）';
comment on column presets.created_at is 'L1 加密:否 首次发布时间';
comment on column presets.updated_at is 'L1 加密:否 最近更新时间';
comment on column presets.retired_at is 'L1 加密:否 停用时间';
comment on column presets.retired_by is 'L1 加密:否 停用人';
comment on column presets.retire_reason is 'L1 加密:否 停用原因（经文本检查，不得含标识）';
create index presets_space on presets (tenant_id, space_id, status);
alter table presets enable row level security;
alter table presets force row level security;
create policy tenant_isolation on presets
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- ── 不可变的发布版本 ───────────────────────────────────────────
create table preset_revisions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  space_id uuid not null,
  preset_id uuid not null,
  revision integer not null check (revision > 0),
  title text not null check (char_length(title) between 1 and 40),
  description text not null check (char_length(description) <= 200),
  instructions text not null check (octet_length(instructions) <= 8192),
  tools text[] not null check (cardinality(tools) <= 64),
  routes jsonb not null check (jsonb_typeof(routes) = 'object'),
  content_hash bytea not null check (octet_length(content_hash) = 32),
  template_source jsonb,
  review_prompt_version text,
  authored_by uuid,
  approved_by uuid,
  approval_fallback boolean not null default false,
  source_draft_id uuid,
  published_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, preset_id, id),
  unique (tenant_id, space_id, id),
  unique (preset_id, revision),
  -- A revision lives in its preset's space (security review L2).
  foreign key (tenant_id, space_id, preset_id) references presets (tenant_id, space_id, id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, authored_by) references members (tenant_id, id),
  foreign key (tenant_id, approved_by) references members (tenant_id, id),
  check (authored_by is null or approved_by is null or authored_by <> approved_by)
);
comment on column preset_revisions.id is 'L1 加密:否 版本标识';
comment on column preset_revisions.tenant_id is 'L1 加密:否 所属租户';
comment on column preset_revisions.space_id is 'L1 加密:否 所属空间';
comment on column preset_revisions.preset_id is 'L1 加密:否 所属 preset';
comment on column preset_revisions.revision is 'L1 加密:否 版本号（该 preset 内递增）';
comment on column preset_revisions.title is 'L1 加密:否 标题（经指令通道检查，渲染进 AGENTS.md）';
comment on column preset_revisions.description is 'L1 加密:否 描述（经指令通道检查）';
comment on column preset_revisions.instructions is 'L1 加密:否 角色说明（经指令通道检查，渲染进 AGENTS.md 并发往模型；不是安全边界，R99）';
comment on column preset_revisions.tools is 'L1 加密:否 工具总线名（⊆ 发布时空间白名单并集；运行时再与成员角色白名单求交）';
comment on column preset_revisions.routes is 'L1 加密:否 编排 / 执行模型（目录虚拟名，按角色判定）';
comment on column preset_revisions.content_hash is 'L1 加密:否 内容杂凑（SHA-256，规范 JSON）';
comment on column preset_revisions.template_source is 'L1 加密:否 说明模板来源（规格 033 产物，5.4 恢复后使用）';
comment on column preset_revisions.review_prompt_version is 'L1 加密:否 监督复核提示词版本（4.4 恢复后使用）';
comment on column preset_revisions.authored_by is 'L1 加密:否 作者（删除权恢复后可置空）';
comment on column preset_revisions.approved_by is 'L1 加密:否 审核人（不得为作者；删除权恢复后可置空）';
comment on column preset_revisions.approval_fallback is 'L1 加密:否 由租户管理员兜底审核（空间没有作者以外的在职负责人）';
comment on column preset_revisions.source_draft_id is 'L1 加密:否 来源草稿';
comment on column preset_revisions.published_at is 'L1 加密:否 发布时间';
alter table preset_revisions enable row level security;
alter table preset_revisions force row level security;
create policy tenant_isolation on preset_revisions
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
-- presets 与当前版本互相引用：建 preset 与第一个版本在同一事务，提交时检查。
-- The current revision is a revision of THIS preset (security review L2).
alter table presets add constraint presets_current_revision_fk
  foreign key (tenant_id, id, current_revision_id) references preset_revisions (tenant_id, preset_id, id) deferrable initially deferred;

create function preset_revisions_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'preset revisions are immutable' using errcode = 'P0001';
  end if;
  -- Only the person columns may be cleared (member erasure, spec 032 when step 5.3 resumes).
  if (new.authored_by is not null and new.authored_by is distinct from old.authored_by)
     or (new.approved_by is not null and new.approved_by is distinct from old.approved_by)
     or row(new.id, new.tenant_id, new.space_id, new.preset_id, new.revision, new.title, new.description, new.instructions, new.tools, new.routes,
            new.content_hash, new.template_source, new.review_prompt_version, new.approval_fallback, new.source_draft_id, new.published_at)
        is distinct from
        row(old.id, old.tenant_id, old.space_id, old.preset_id, old.revision, old.title, old.description, old.instructions, old.tools, old.routes,
            old.content_hash, old.template_source, old.review_prompt_version, old.approval_fallback, old.source_draft_id, old.published_at) then
    raise exception 'preset revisions are immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger preset_revisions_immutable before update or delete on preset_revisions for each row execute function preset_revisions_immutable();

create function presets_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.status = 'retired' and new.status <> 'retired' then
    raise exception 'a retired preset cannot be re-activated' using errcode = 'P0001';
  end if;
  if old.end_sessions_requested and not new.end_sessions_requested then
    raise exception 'end_sessions_requested only goes from false to true' using errcode = 'P0001';
  end if;
  if new.name is distinct from old.name or new.space_id is distinct from old.space_id or new.tenant_id is distinct from old.tenant_id then
    raise exception 'preset identity is immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger presets_guard before update on presets for each row execute function presets_guard();

-- ── 草稿（作者独享、可变）────────────────────────────────────────
create table preset_drafts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  space_id uuid not null,
  author_id uuid not null,
  preset_id uuid,
  name text check (name ~ '^[a-z0-9][a-z0-9_-]{0,47}$' and name <> 'default'),
  title text not null check (char_length(title) between 1 and 40),
  description text not null check (char_length(description) <= 200),
  instructions text not null check (octet_length(instructions) <= 8192),
  tools text[] not null check (cardinality(tools) <= 64),
  routes jsonb not null check (jsonb_typeof(routes) = 'object'),
  content_hash bytea not null check (octet_length(content_hash) = 32),
  template_source jsonb,
  status text not null default 'editing' check (status in ('editing', 'submitted', 'published')),
  submitted_hash bytea check (octet_length(submitted_hash) = 32),
  review_prompt_version text,
  review_note text check (char_length(review_note) between 1 and 500),
  reviewed_by uuid,
  published_revision_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  submitted_at timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, author_id) references members (tenant_id, id),
  foreign key (tenant_id, reviewed_by) references members (tenant_id, id),
  -- A revision draft targets a preset of its own space (security review L2).
  foreign key (tenant_id, space_id, preset_id) references presets (tenant_id, space_id, id) on delete set null (preset_id),
  foreign key (tenant_id, published_revision_id) references preset_revisions (tenant_id, id) on delete set null (published_revision_id),
  -- A new preset carries a name, a revision its preset id; never both (the service requires one).
  check (preset_id is null or name is null),
  check ((status = 'submitted') = (submitted_hash is not null))
);
comment on column preset_drafts.id is 'L1 加密:否 草稿标识';
comment on column preset_drafts.tenant_id is 'L1 加密:否 所属租户';
comment on column preset_drafts.space_id is 'L1 加密:否 所属空间';
comment on column preset_drafts.author_id is 'L1 加密:否 作者（草稿只对作者可见可选）';
comment on column preset_drafts.preset_id is 'L1 加密:否 修订的已发布 preset（新 preset 为空）';
comment on column preset_drafts.name is 'L1 加密:否 新 preset 的名称（不占用，批准时查重）';
comment on column preset_drafts.title is 'L1 加密:否 标题（经指令通道检查）';
comment on column preset_drafts.description is 'L1 加密:否 描述（经指令通道检查）';
comment on column preset_drafts.instructions is 'L1 加密:否 角色说明（经指令通道检查；不得含标识与句柄）';
comment on column preset_drafts.tools is 'L1 加密:否 工具总线名';
comment on column preset_drafts.routes is 'L1 加密:否 编排 / 执行模型';
comment on column preset_drafts.content_hash is 'L1 加密:否 当前内容杂凑';
comment on column preset_drafts.template_source is 'L1 加密:否 说明模板来源（5.4 恢复后使用）';
comment on column preset_drafts.status is 'L1 加密:否 editing / submitted / published';
comment on column preset_drafts.submitted_hash is 'L1 加密:否 提交时的内容杂凑（批准须一致）';
comment on column preset_drafts.review_prompt_version is 'L1 加密:否 监督复核提示词版本（4.4 恢复后使用）';
comment on column preset_drafts.review_note is 'L1 加密:否 退回意见（经文本检查；只对作者与审核人可见）';
comment on column preset_drafts.reviewed_by is 'L1 加密:否 最近审核人';
comment on column preset_drafts.published_revision_id is 'L1 加密:否 批准后产生的版本';
comment on column preset_drafts.created_at is 'L1 加密:否 创建时间';
comment on column preset_drafts.updated_at is 'L1 加密:否 最近修改时间';
comment on column preset_drafts.submitted_at is 'L1 加密:否 提交时间';
create index preset_drafts_author on preset_drafts (tenant_id, author_id, space_id);
create index preset_drafts_review on preset_drafts (tenant_id, space_id, status);
alter table preset_drafts enable row level security;
alter table preset_drafts force row level security;
create policy tenant_isolation on preset_drafts
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create function preset_drafts_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.author_id is distinct from old.author_id or new.space_id is distinct from old.space_id or new.tenant_id is distinct from old.tenant_id then
    raise exception 'draft ownership is immutable' using errcode = 'P0001';
  end if;
  -- A submitted draft's content is frozen (what the reviewer sees is what gets published; security review L1); a
  -- published draft is read-only (the author's history); only foreign keys may clear its references.
  if old.status = 'submitted' and row(new.title, new.description, new.instructions, new.tools, new.routes, new.content_hash, new.name)
       is distinct from row(old.title, old.description, old.instructions, old.tools, old.routes, old.content_hash, old.name) then
    raise exception 'a submitted draft is frozen' using errcode = 'P0001';
  end if;
  if old.status = 'published' and row(new.title, new.description, new.instructions, new.tools, new.routes, new.content_hash, new.status, new.submitted_hash, new.name)
       is distinct from row(old.title, old.description, old.instructions, old.tools, old.routes, old.content_hash, old.status, old.submitted_hash, old.name) then
    raise exception 'a published draft is read-only' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger preset_drafts_guard before update on preset_drafts for each row execute function preset_drafts_guard();

-- ── 会话快照（建会话时写入，之后不可改）────────────────────────────
alter table sessions add column preset_kind text check (preset_kind in ('published', 'draft'));
alter table sessions add column preset_revision_id uuid;
alter table sessions add column preset_draft_id uuid;
alter table sessions add column preset_hash bytea check (octet_length(preset_hash) = 32);
alter table sessions add column preset_tools text[] check (cardinality(preset_tools) <= 64);
alter table sessions add column preset_routes jsonb check (jsonb_typeof(preset_routes) = 'object');
alter table sessions add constraint sessions_preset_kind check (
  case preset_kind
    when 'published' then preset_revision_id is not null and preset_hash is not null and preset_tools is not null and preset_routes is not null
    when 'draft' then preset_revision_id is null and preset_hash is not null and preset_tools is not null and preset_routes is not null
    else preset_revision_id is null and preset_draft_id is null and preset_hash is null and preset_tools is null and preset_routes is null
  end);
-- The bound revision belongs to the session's space (security review L2).
alter table sessions add constraint sessions_preset_revision_fk foreign key (tenant_id, space_id, preset_revision_id) references preset_revisions (tenant_id, space_id, id);
alter table sessions add constraint sessions_preset_draft_fk foreign key (tenant_id, preset_draft_id) references preset_drafts (tenant_id, id) on delete set null (preset_draft_id);
comment on column sessions.preset_kind is 'L1 加密:否 preset 种类：published / draft（草稿试跑）；默认会话为空';
comment on column sessions.preset_revision_id is 'L1 加密:否 绑定的发布版本（建会话时）';
comment on column sessions.preset_draft_id is 'L1 加密:否 试跑的草稿（草稿删除后置空；不保存草稿标题）';
comment on column sessions.preset_hash is 'L1 加密:否 合并渲染的 AGENTS.md 字节的杂凑（同级目录 <member>~p<前 32 位十六进制> 的定位键）';
comment on column sessions.preset_tools is 'L1 加密:否 preset 工具集合快照（工具总线在 PDP 之后按它收窄）';
comment on column sessions.preset_routes is 'L1 加密:否 preset 模型快照';
create index sessions_preset_revision on sessions (tenant_id, preset_revision_id) where preset_revision_id is not null;
create index sessions_preset_draft on sessions (tenant_id, preset_draft_id) where preset_draft_id is not null;

create function sessions_preset_snapshot() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if row(new.preset_kind, new.preset_revision_id, new.preset_hash, new.preset_tools, new.preset_routes)
       is distinct from row(old.preset_kind, old.preset_revision_id, old.preset_hash, old.preset_tools, old.preset_routes)
     or (new.preset_draft_id is not null and new.preset_draft_id is distinct from old.preset_draft_id) then
    raise exception 'a session''s preset snapshot is immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger sessions_preset_snapshot before update on sessions for each row execute function sessions_preset_snapshot();

-- ── 授权（只授予 server；data-plane 只经 auth_tool_context 读到快照）────
grant select, insert on presets to guling_app;
grant update (status, current_revision_id, end_sessions_requested, updated_at, retired_at, retired_by, retire_reason) on presets to guling_app;
grant select, insert on preset_revisions to guling_app;
grant select, insert, delete on preset_drafts to guling_app;
grant update (title, description, instructions, tools, routes, content_hash, status, submitted_hash, review_note, reviewed_by, published_revision_id, updated_at, submitted_at) on preset_drafts to guling_app;
grant insert (preset_kind, preset_revision_id, preset_draft_id, preset_hash, preset_tools, preset_routes) on sessions to guling_app;
-- The data plane's session read keeps "every column but the title" (spec 019 AC9).
grant select (preset_kind, preset_revision_id, preset_draft_id, preset_hash, preset_tools, preset_routes) on sessions to guling_dataplane;

-- ── 工具总线的单次上下文查询（重建，规格 036 AC4 / AC6）───────────
-- 与 0015 相同的闸门，另返回：根会话（执行者凭据取父会话）的 preset 种类与工具快照、实例是否为试跑池实例（ADR-0043 的一致性核对）、
-- 会话成员是否仍持有 preset.author（本空间正式成员关系中的 developer / space_owner；试跑会话每次调用复核）。
drop function auth_tool_context(text);
create function auth_tool_context(p_credential_hash text)
returns table (
  tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid, purpose text,
  space_roles text[], config jsonb, regular_member boolean, grant_id uuid,
  break_glass_id uuid, break_glass_minutes integer, break_glass_elapsed_s double precision,
  preset_kind text, preset_tools text[], instance_trial boolean, preset_author boolean
)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return query
  select c.tenant_id, c.member_id, c.space_id, c.session_id, c.instance_id, c.parent_session_id, ss.purpose,
         coalesce(sm.roles, '{}'::text[]) || coalesce(g.roles, '{}'::text[]), s.config,
         sm.member_id is not null, g.id,
         bg.id, bg.minutes, bg.elapsed::double precision,
         rs.preset_kind, rs.preset_tools, ki.trial,
         coalesce(sm.roles && array['developer', 'space_owner']::text[], false)
  from public.kernel_credentials c
  join public.members m on m.tenant_id = c.tenant_id and m.id = c.member_id
  join public.spaces s on s.tenant_id = c.tenant_id and s.id = c.space_id
  join public.tenants t on t.id = c.tenant_id
  join public.sessions ss on ss.tenant_id = c.tenant_id and ss.id = c.session_id
  join public.kernel_instances ki on ki.tenant_id = c.tenant_id and ki.id = c.instance_id
  -- The preset snapshot of the ROOT session: an executor credential (parent_session_id set, step 4.10) inherits it.
  join public.sessions rs on rs.tenant_id = c.tenant_id and rs.id = coalesce(c.parent_session_id, c.session_id)
  left join public.space_members sm
    on sm.tenant_id = c.tenant_id and sm.space_id = c.space_id and sm.member_id = c.member_id
  left join lateral (
    select g.id, g.roles from public.space_grants g
    where g.tenant_id = c.tenant_id and g.space_id = c.space_id and g.member_id = c.member_id
      and g.status = 'approved' and g.starts_at <= pg_catalog.now() and g.expires_at > pg_catalog.now()
    limit 1) g on true
  left join lateral (
    select bg.id, bg.minutes, extract(epoch from pg_catalog.now() - bg.started_at) as elapsed
    from public.break_glass bg
    where bg.tenant_id = c.tenant_id and bg.session_id = c.session_id and bg.member_id = c.member_id
      and bg.space_id = c.space_id and c.parent_session_id is null
      and bg.ended_at is null and bg.expires_at > pg_catalog.now()
    limit 1) bg on true
  where c.credential_hash = p_credential_hash and c.revoked_at is null and c.expires_at > pg_catalog.now()
    and m.status = 'active' and s.status = 'active' and t.status = 'active'
    and ss.status in ('starting', 'active') and ss.expires_at > pg_catalog.now()
    and (sm.member_id is not null or g.id is not null);
end
$$;
revoke execute on function auth_tool_context(text) from public;
grant execute on function auth_tool_context(text) to guling_dataplane;

-- ── 清扫（规格 036 AC6 / AC10）：只返回租户 id；之后逐租户在 RLS 下查询（不使用绕过 RLS 的角色）──
-- 存在要求结束会话的已停用 preset、活动的草稿试跑会话（作者可能已失去角色），或近 7 天有 preset 会话（同级目录待清理）的租户。
create function preset_sweep_tenants()
returns table (tenant_id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select p.tenant_id from public.presets p where p.end_sessions_requested
  union
  select ss.tenant_id from public.sessions ss
   where ss.preset_kind is not null and (ss.status in ('starting', 'active', 'interrupted') or ss.updated_at > pg_catalog.now() - interval '7 days')
$$;
revoke execute on function preset_sweep_tenants() from public;
grant execute on function preset_sweep_tenants() to guling_app;
