-- 0015：跨空间临时授权与紧急访问（规格 017，ADR-0022）。
-- 两张业务表带 tenant_id 与 RLS（force），外键全部为 (tenant_id, …) 复合；所有时间列只由 SQL now() 产生。
-- auth_tool_context 重建：成员关系 ∪ 有效授权 + 有效紧急访问，仍为每次工具调用一次查询（NFR-PERF-002）。
--
-- 关于 CHECK 中的时间运算：timestamptz + interval 是 STABLE（不是 IMMUTABLE）运算，因为含"天""月"的 interval
-- 依赖会话时区。本迁移的 interval 只含分钟或小时（make_interval(mins => …)、interval '24 hours'），结果与时区无关，
-- 因此用在 CHECK 中是确定的。以后不得在这些约束中引入天或月单位。

-- ── 授予角色的允许规则 ─────────────────────────────────────────
-- 格式与数量的允许规则，加内置特权角色（space_owner、developer）的排除兜底。逐元素循环：array_to_string 会跳过 NULL 元素。
create function valid_grant_roles(p_roles text[])
returns boolean
language plpgsql immutable set search_path = pg_catalog
as $$
declare
  r text;
begin
  if p_roles is null or pg_catalog.array_ndims(p_roles) is distinct from 1 then
    return false;
  end if;
  if pg_catalog.cardinality(p_roles) < 1 or pg_catalog.cardinality(p_roles) > 8 then
    return false;
  end if;
  foreach r in array p_roles loop
    if r is null or r !~ '^[a-z][a-z0-9_-]{1,31}$' or r in ('space_owner', 'developer') then
      return false;
    end if;
  end loop;
  return true;
end
$$;

-- ── 跨空间临时授权 ─────────────────────────────────────────────
create table space_grants (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  space_id uuid not null,
  member_id uuid not null,
  reason text not null check (char_length(reason) between 10 and 500),
  duration_minutes integer not null check (duration_minutes between 15 and 4320),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'ended')),
  end_reason text check (end_reason in ('withdrawn', 'relinquished', 'revoked', 'expired', 'request-expired', 'superseded')),
  roles text[],
  requested_at timestamptz not null default now(),
  request_expires_at timestamptz not null default (now() + interval '24 hours'),
  decided_by uuid,
  decided_at timestamptz,
  starts_at timestamptz,
  expires_at timestamptz,
  ended_at timestamptz,
  ended_by uuid,
  unique (tenant_id, id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, member_id) references members (tenant_id, id),
  foreign key (tenant_id, decided_by) references members (tenant_id, id),
  foreign key (tenant_id, ended_by) references members (tenant_id, id),
  constraint space_grants_request_window check (request_expires_at = requested_at + interval '24 hours'),
  constraint space_grants_not_self_decided check (decided_by is null or decided_by <> member_id),
  constraint space_grants_ended_consistent check ((status = 'ended') = (end_reason is not null) and (status = 'ended') = (ended_at is not null)),
  constraint space_grants_approved_complete check (status <> 'approved' or (roles is not null and decided_by is not null and decided_at is not null and starts_at is not null and expires_at is not null)),
  constraint space_grants_rejected_complete check (status <> 'rejected' or (decided_by is not null and decided_at is not null and starts_at is null)),
  constraint space_grants_duration_exact check (starts_at is null or expires_at = starts_at + make_interval(mins => duration_minutes)),
  constraint space_grants_window_pair check ((starts_at is null) = (expires_at is null)),
  constraint space_grants_roles_valid check (roles is null or valid_grant_roles(roles)),
  constraint space_grants_end_origin check (end_reason is null or (end_reason in ('withdrawn', 'request-expired') and starts_at is null) or (end_reason in ('relinquished', 'revoked', 'expired') and starts_at is not null) or end_reason = 'superseded')
);
comment on table space_grants is '跨空间临时授权（规格 017）：申请 → 目标空间负责人审批 → 限时生效 → 到期失效';
comment on column space_grants.id is 'L1 加密:否 授权标识';
comment on column space_grants.tenant_id is 'L1 加密:否 所属租户';
comment on column space_grants.space_id is 'L1 加密:否 目标空间';
comment on column space_grants.member_id is 'L1 加密:否 被授权人（申请人）';
comment on column space_grants.reason is 'L3 加密:否 申请理由（只返回给申请人与目标空间负责人；列级加密见步骤 4.3，R12）';
comment on column space_grants.duration_minutes is 'L1 加密:否 申请时长（分钟，15–4320）';
comment on column space_grants.status is 'L1 加密:否 pending / approved / rejected / ended';
comment on column space_grants.end_reason is 'L1 加密:否 结束原因：withdrawn / relinquished / revoked / expired / request-expired / superseded';
comment on column space_grants.roles is 'L1 加密:否 授予的空间角色（不含 space_owner、developer）';
comment on column space_grants.requested_at is 'L1 加密:否 申请时间（数据库时间）';
comment on column space_grants.request_expires_at is 'L1 加密:否 申请过期时间（申请时间 + 24 小时）';
comment on column space_grants.decided_by is 'L1 加密:否 处理人（目标空间负责人，不能是申请人）';
comment on column space_grants.decided_at is 'L1 加密:否 处理时间';
comment on column space_grants.starts_at is 'L1 加密:否 生效时间（批准时的数据库时间）';
comment on column space_grants.expires_at is 'L1 加密:否 到期时间（生效时间 + 申请时长）';
comment on column space_grants.ended_at is 'L1 加密:否 结束时间';
comment on column space_grants.ended_by is 'L1 加密:否 结束操作人（系统动作为空）';
create unique index space_grants_open on space_grants (tenant_id, space_id, member_id) where status in ('pending', 'approved');
create index space_grants_member on space_grants (tenant_id, member_id, status);
create index space_grants_space on space_grants (tenant_id, space_id, status);
create index space_grants_expiry on space_grants (expires_at) where status = 'approved';
create index space_grants_request_expiry on space_grants (request_expires_at) where status = 'pending';
alter table space_grants enable row level security;
alter table space_grants force row level security;
create policy tenant_isolation on space_grants
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on space_grants to guling_app;
grant update (status, end_reason, roles, decided_by, decided_at, starts_at, expires_at, ended_at, ended_by) on space_grants to guling_app;

-- ── 紧急访问 ───────────────────────────────────────────────────
create table break_glass (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  session_id uuid not null,
  space_id uuid not null,
  member_id uuid not null,
  reason text not null check (char_length(reason) between 10 and 500),
  minutes integer not null check (minutes between 1 and 240),
  cap_set_by_self boolean not null default false,
  started_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ended_at timestamptz,
  end_reason text check (end_reason in ('user', 'expired', 'session-closed', 'disabled', 'cap-lowered')),
  review_status text not null default 'pending' check (review_status in ('pending', 'appropriate', 'inappropriate')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text check (review_note is null or char_length(review_note) <= 500),
  unique (tenant_id, id),
  foreign key (tenant_id, session_id, space_id, member_id) references sessions (tenant_id, id, space_id, member_id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, member_id) references members (tenant_id, id),
  foreign key (tenant_id, reviewed_by) references members (tenant_id, id),
  constraint break_glass_window check (expires_at > started_at and expires_at = started_at + make_interval(mins => minutes)),
  constraint break_glass_ended_pair check ((ended_at is null) = (end_reason is null)),
  constraint break_glass_not_self_reviewed check (reviewed_by is null or reviewed_by <> member_id),
  constraint break_glass_review_complete check (review_status = 'pending' or (reviewed_by is not null and reviewed_at is not null and ended_at is not null))
);
comment on table break_glass is '紧急访问（规格 017）：限时把本会话读操作的数据范围由 own 提升为 space，结束后由审计员审查整个会话';
comment on column break_glass.id is 'L1 加密:否 紧急访问标识';
comment on column break_glass.tenant_id is 'L1 加密:否 所属租户';
comment on column break_glass.session_id is 'L1 加密:否 会话（只对该会话生效）';
comment on column break_glass.space_id is 'L1 加密:否 会话所在空间';
comment on column break_glass.member_id is 'L1 加密:否 发起人（会话本人，不持有 auditor 角色）';
comment on column break_glass.reason is 'L3 加密:否 紧急访问理由（只返回给发起人与审计员；列级加密见步骤 4.3，R12）';
comment on column break_glass.minutes is 'L1 加密:否 申请时长（分钟，1–240，不超过空间上限）';
comment on column break_glass.cap_set_by_self is 'L1 加密:否 发起前 24 小时内上限由发起人本人修改（由 space.config 审计事件推导）';
comment on column break_glass.started_at is 'L1 加密:否 开始时间（数据库时间）';
comment on column break_glass.expires_at is 'L1 加密:否 到期时间（开始时间 + 申请时长）';
comment on column break_glass.ended_at is 'L1 加密:否 结束时间';
comment on column break_glass.end_reason is 'L1 加密:否 结束原因：user / expired / session-closed / disabled / cap-lowered';
comment on column break_glass.review_status is 'L1 加密:否 事后审查：pending / appropriate / inappropriate';
comment on column break_glass.reviewed_by is 'L1 加密:否 审查人（审计员，不能是发起人）';
comment on column break_glass.reviewed_at is 'L1 加密:否 审查时间';
comment on column break_glass.review_note is 'L3 加密:否 审查说明（只返回给发起人与审计员；列级加密见步骤 4.3，R12）';
create unique index break_glass_open on break_glass (tenant_id, session_id) where ended_at is null;
create index break_glass_member on break_glass (tenant_id, member_id, space_id, started_at desc);
create index break_glass_review on break_glass (tenant_id, review_status, started_at desc);
create index break_glass_space on break_glass (tenant_id, space_id, started_at desc);
create index break_glass_expiry on break_glass (expires_at) where ended_at is null;
alter table break_glass enable row level security;
alter table break_glass force row level security;
create policy tenant_isolation on break_glass
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on break_glass to guling_app;
grant update (ended_at, end_reason, review_status, reviewed_by, reviewed_at, review_note) on break_glass to guling_app;

-- 职责分离的数据库兜底：持有租户 auditor 角色的成员不能发起紧急访问（应用层另有检查，409 break-glass-auditor）。
-- 找不到发起人（例如没有租户上下文）同样拒绝：失败即拒绝。
create function break_glass_initiator_not_auditor()
returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  roles text[];
begin
  select m.tenant_roles into roles from public.members m where m.tenant_id = new.tenant_id and m.id = new.member_id;
  if not found or 'auditor' = any(roles) then
    raise exception 'break-glass initiator must not hold the auditor role' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger break_glass_initiator_not_auditor before insert on break_glass for each row execute function break_glass_initiator_not_auditor();

-- ── 工具总线的单次上下文查询（重建，规格 017）─────────────────────
-- 与 0010 相同的闸门，另：成员关系改为 space_members ∪ 有效授权（数据库时间判定）；有效紧急访问只对非执行者会话、
-- 本会话本人本空间生效，并返回数据库计算的已持续秒数。regular_member 只取自 space_members。
drop function auth_tool_context(text);
create function auth_tool_context(p_credential_hash text)
returns table (
  tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid, purpose text,
  space_roles text[], config jsonb, regular_member boolean, grant_id uuid,
  break_glass_id uuid, break_glass_minutes integer, break_glass_elapsed_s double precision
)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return query
  select c.tenant_id, c.member_id, c.space_id, c.session_id, c.instance_id, c.parent_session_id, ss.purpose,
         coalesce(sm.roles, '{}'::text[]) || coalesce(g.roles, '{}'::text[]), s.config,
         sm.member_id is not null, g.id,
         bg.id, bg.minutes, bg.elapsed::double precision
  from public.kernel_credentials c
  join public.members m on m.tenant_id = c.tenant_id and m.id = c.member_id
  join public.spaces s on s.tenant_id = c.tenant_id and s.id = c.space_id
  join public.tenants t on t.id = c.tenant_id
  join public.sessions ss on ss.tenant_id = c.tenant_id and ss.id = c.session_id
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
grant execute on function auth_tool_context(text) to guling_app;

-- ── 清扫（跨租户，只返回定位字段；处理时再以租户上下文读取）──────────
-- 到期授权（expired）与超时未处理的申请（request-expired）。
create function ops_space_grants_to_expire(p_limit integer)
returns table (tenant_id uuid, id uuid, kind text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select x.tenant_id, x.id, x.kind from (
    select g.tenant_id, g.id, 'expired'::text as kind, g.expires_at as due from public.space_grants g
    where g.status = 'approved' and g.expires_at <= pg_catalog.now()
    union all
    select g.tenant_id, g.id, 'request-expired'::text, g.request_expires_at from public.space_grants g
    where g.status = 'pending' and g.request_expires_at <= pg_catalog.now()
  ) x
  order by x.due
  limit least(greatest(p_limit, 1), 1000)
$$;
revoke execute on function ops_space_grants_to_expire(integer) from public;
grant execute on function ops_space_grants_to_expire(integer) to guling_app;

-- 应结束的紧急访问：到期、空间上限（归一化后）为 0、已持续时间达到当前上限、或会话已不再进行。
-- 上限归一化与应用层一致：不是 0–240 的整数即为 0。
create function break_glass_cap(p_config jsonb)
returns integer
language sql immutable set search_path = pg_catalog
as $$
  select case
    when pg_catalog.jsonb_typeof(p_config -> 'breakGlassMaxMinutes') = 'number'
      and (p_config ->> 'breakGlassMaxMinutes') ~ '^[0-9]{1,3}$'
      and (p_config ->> 'breakGlassMaxMinutes')::integer between 0 and 240
    then (p_config ->> 'breakGlassMaxMinutes')::integer
    else 0
  end
$$;

create function ops_break_glass_to_end(p_limit integer)
returns table (tenant_id uuid, id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select bg.tenant_id, bg.id
  from public.break_glass bg
  join public.spaces s on s.tenant_id = bg.tenant_id and s.id = bg.space_id
  join public.sessions ss on ss.tenant_id = bg.tenant_id and ss.id = bg.session_id
  where bg.ended_at is null
    and (bg.expires_at <= pg_catalog.now()
      or public.break_glass_cap(s.config) = 0
      or extract(epoch from pg_catalog.now() - bg.started_at) >= 60 * public.break_glass_cap(s.config)
      or ss.status not in ('starting', 'active'))
  order by bg.expires_at
  limit least(greatest(p_limit, 1), 1000)
$$;
revoke execute on function ops_break_glass_to_end(integer) from public;
grant execute on function ops_break_glass_to_end(integer) to guling_app;
