-- 0039：执行者会话（规格 024 批次 A，步骤 4.10a；ADR-0012 / ADR-0029 / ADR-0044，协调者决定 5–9）。设计"数据"一节原写 0024，
-- 已被占用，取 P2 中最后一个空号 0039。
-- 执行者只在执行者池中运行（实例类别 executor，按租户固定的专用执行者宿主 runtime-dsh-exec）：子会话的实例类别必须是 executor 且与父会话
-- 同租户，没有"父会话本实例"的例外（协调者决定 5）。本迁移：
--   sessions.parent_session_id（外键、检查、索引、触发器 sessions_child_matches_parent）与 sessions.turn_origin（AC23）；
--   executor_tasks（含 ledger_epoch、unverifiable_at、human_turn_id；RLS force、列级授权）；kernel_instances.executor_routing；
--   kernel_credentials_executor_placement 收紧为"执行者凭据只在 executor 类别实例、执行者实例只承载执行者凭据"；
--   数据平面的列级读：sessions.parent_session_id / turn_origin、model_catalog (tenant_id, name, egress, backend)、
--   kernel_instances.executor_routing；
--   auth_tool_context 在 0037 的定义上重建：执行者闸门（父会话活动、执行者运行中、截止时间、可核验、实例类别 executor、凭据—会话—实例一致）、
--   用途取自父会话、执行模型的目录行、纪元，另返回根会话的回合来源；
--   ops_executors_to_expire、ops_executors_unfinished（跨租户清扫，只授予 guling_app）；
--   sessions_to_purge 只返回根会话、purge_session 先删子会话（以 0017 的定义为基线）。
-- 新列与新表都不含 L3、不含 task 与输出，不在规格 020 的加密列清单中。

-- ── 父会话（ADR-0012）──────────────────────────────────────────────
alter table sessions add column parent_session_id uuid;
alter table sessions add constraint sessions_parent_fk foreign key (tenant_id, parent_session_id) references sessions (tenant_id, id);
alter table sessions add constraint sessions_parent_not_self check (parent_session_id is null or parent_session_id <> id);
comment on column sessions.parent_session_id is 'L1 加密:否 执行者子会话的父会话（规格 024；根会话为空；创建后不可改）';
create index sessions_children on sessions (tenant_id, parent_session_id) where parent_session_id is not null;
-- guling_app 已有表级 insert（0003）；不授予该列的 update（创建后不可改，触发器另行拒绝）。
grant select (parent_session_id) on sessions to guling_dataplane;

-- ── 回合来源（AC23，审查修订 H1）────────────────────────────────────
alter table sessions add column turn_origin text check (turn_origin in ('human', 'executor'));
comment on column sessions.turn_origin is 'L1 加密:否 进行中回合的来源：human（用户消息、审批结果）/ executor（执行者结果）；server 开回合时写入，只在 turn_id 非空时有意义';
grant update (turn_origin) on sessions to guling_app;
grant select (turn_origin) on sessions to guling_dataplane;

-- Defence in depth over the executor service (spec 024 AC2 / design 2): depth 1, same member, space and purpose as the
-- parent, the child on an executor-class instance of the same tenant (no same-instance exception, coordinator decision 5),
-- and no root session on an executor-class instance.
create function sessions_child_matches_parent() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  p record;
  cls text;
begin
  if tg_op = 'UPDATE' and new.parent_session_id is distinct from old.parent_session_id then
    raise exception 'parent session is immutable' using errcode = '42501';
  end if;
  select i.instance_class into cls from public.kernel_instances i where i.tenant_id = new.tenant_id and i.id = new.instance_id;
  if new.parent_session_id is null then
    if cls = 'executor' then
      raise exception 'executor-pool-root-session' using errcode = '42501';
    end if;
    return new;
  end if;
  select x.parent_session_id, x.member_id, x.space_id, x.purpose into p
  from public.sessions x where x.tenant_id = new.tenant_id and x.id = new.parent_session_id;
  if not found then
    raise exception 'executor-parent-missing' using errcode = '42501';
  end if;
  if p.parent_session_id is not null then
    raise exception 'executor-nested' using errcode = '42501';
  end if;
  if p.member_id <> new.member_id or p.space_id <> new.space_id or p.purpose <> new.purpose then
    raise exception 'executor-parent-mismatch' using errcode = '42501';
  end if;
  if cls is distinct from 'executor' then
    raise exception 'executor-not-in-pool' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function sessions_child_matches_parent() from public;
create trigger sessions_child_matches_parent before insert or update of parent_session_id, instance_id, member_id, space_id, purpose on sessions
  for each row execute function sessions_child_matches_parent();

-- ── 实例的执行者形态 ──────────────────────────────────────────────
alter table kernel_instances add column executor_routing text not null default 'none' check (executor_routing in ('per-session', 'shared', 'none'));
comment on column kernel_instances.executor_routing is 'L1 加密:否 执行者形态（per-session / shared / none）：server 登记实例时按适配器能力 executorModelRouting(caps) 写入（规格 024 AC1）';
-- guling_app already holds table-level update on kernel_instances (0003).
grant select (executor_routing) on kernel_instances to guling_dataplane;

-- ── 执行者（规格 024 设计"数据"）────────────────────────────────────
create table executor_tasks (
  id uuid primary key,
  tenant_id uuid not null,
  parent_session_id uuid not null,
  child_session_id uuid not null,
  number integer not null check (number between 1 and 20),
  member_id uuid not null,
  space_id uuid not null,
  routing text not null check (routing in ('per-session', 'shared')),
  model text not null check (model ~ '^[a-z0-9][a-z0-9._-]{1,63}$'),
  in_domain_at_start boolean not null,
  parent_route_in_domain_at_start boolean not null,
  tools text[] check (tools is null or cardinality(tools) between 1 and 20),
  human_turn_id uuid,
  status text not null default 'starting' check (status in ('starting', 'running', 'sealing', 'completed', 'failed', 'expired', 'cancelled', 'interrupted')),
  end_reason text check (end_reason is null or end_reason ~ '^[a-z][a-z0-9:-]{1,63}$'),
  deadline_at timestamptz not null default (now() + interval '10 minutes'),
  l3_served_at timestamptz,
  ledger_epoch text check (ledger_epoch is null or ledger_epoch ~ '^[0-9a-f]{32}$'),
  unverifiable_at timestamptz,
  seal_mode text check (seal_mode is null or seal_mode in ('A', 'B', 'B2', 'C')),
  replaced integer check (replaced is null or replaced >= 0),
  truncated boolean,
  rows integer check (rows is null or rows between 0 and 50),
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  unique (tenant_id, id),
  unique (tenant_id, child_session_id),
  unique (tenant_id, parent_session_id, number),
  foreign key (tenant_id, parent_session_id) references sessions (tenant_id, id),
  foreign key (tenant_id, child_session_id) references sessions (tenant_id, id),
  check ((l3_served_at is null) = (ledger_epoch is null))
);
comment on table executor_tasks is '执行者元数据（规格 024）：不含 task、输出与任何业务内容';
comment on column executor_tasks.id is 'L1 加密:否 执行者标识（= data-plane 预先生成的 executorId，幂等键）';
comment on column executor_tasks.tenant_id is 'L1 加密:否 所属租户（RLS 键）';
comment on column executor_tasks.parent_session_id is 'L1 加密:否 父会话';
comment on column executor_tasks.child_session_id is 'L1 加密:否 子会话（唯一）';
comment on column executor_tasks.number is 'L1 加密:否 父会话内编号（1–20）';
comment on column executor_tasks.member_id is 'L1 加密:否 成员（冗余，供限额与清扫）';
comment on column executor_tasks.space_id is 'L1 加密:否 空间（冗余，供路由变化时查找）';
comment on column executor_tasks.routing is 'L1 加密:否 执行者形态：per-session / shared（池实例缺省模型）';
comment on column executor_tasks.model is 'L1 加密:否 执行模型名（目录名或 guling-default）';
comment on column executor_tasks.in_domain_at_start is 'L1 加密:否 创建时执行模型的域内判定（只用于显示与审计，判定不依赖它）';
comment on column executor_tasks.parent_route_in_domain_at_start is 'L1 加密:否 创建时父会话路由是否全部在域内（只决定执行者说明的措辞）';
comment on column executor_tasks.tools is 'L1 加密:否 委派时给出的工具子集（总线工具名，≤ 20）';
comment on column executor_tasks.human_turn_id is 'L1 加密:否 发起委派的人工回合（父会话 turn_id；每人工回合委派上限，AC23）';
comment on column executor_tasks.status is 'L1 加密:否 starting / running / sealing / completed / failed / expired / cancelled / interrupted';
comment on column executor_tasks.end_reason is 'L1 加密:否 结束原因码（sealed、seal-refused:<码>、kernel-error、deadline、route-changed、user-cancel、parent-ended 等）';
comment on column executor_tasks.deadline_at is 'L1 加密:否 截止时间（创建后 10 分钟，硬性；即子会话凭据的到期时间）';
comment on column executor_tasks.l3_served_at is 'L1 加密:否 首次交出 L3 的时间（数据平面写入，与 tool.called 同事务）';
comment on column executor_tasks.ledger_epoch is 'L1 加密:否 首次交出 L3 时数据平面进程的纪元（128 位随机值的十六进制）';
comment on column executor_tasks.unverifiable_at is 'L1 加密:否 纪元不一致被标记为不可核验的时间';
comment on column executor_tasks.seal_mode is 'L1 加密:否 封装方式 A / B / B2 / C';
comment on column executor_tasks.replaced is 'L1 加密:否 封装时替换的高敏值个数';
comment on column executor_tasks.truncated is 'L1 加密:否 结果是否被截断';
comment on column executor_tasks.rows is 'L1 加密:否 方式 C 的行数';
comment on column executor_tasks.created_at is 'L1 加密:否 创建时间';
comment on column executor_tasks.ended_at is 'L1 加密:否 结束时间';
create index executor_tasks_running_parent on executor_tasks (tenant_id, parent_session_id) where status in ('starting', 'running', 'sealing');
create index executor_tasks_running_member on executor_tasks (tenant_id, member_id) where status in ('starting', 'running', 'sealing');
create index executor_tasks_running_model on executor_tasks (tenant_id, model) where status in ('starting', 'running');
create index executor_tasks_running_space on executor_tasks (tenant_id, space_id) where status in ('starting', 'running');
create index executor_tasks_human_turn on executor_tasks (tenant_id, parent_session_id, human_turn_id) where human_turn_id is not null;
create index executor_tasks_deadline on executor_tasks (deadline_at) where status in ('starting', 'running');
alter table executor_tasks enable row level security;
alter table executor_tasks force row level security;
create policy tenant_isolation on executor_tasks
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on executor_tasks to guling_app;
grant update (status, end_reason, seal_mode, replaced, truncated, rows, ended_at) on executor_tasks to guling_app;
-- The data plane: read; only the three ledger columns are writable (AC17 group 11).
grant select on executor_tasks to guling_dataplane;
grant update (l3_served_at, ledger_epoch, unverifiable_at) on executor_tasks to guling_dataplane;

-- ── 域内判定所需的目录列（AC6）──────────────────────────────────────
grant select (tenant_id, name, egress, backend) on model_catalog to guling_dataplane;

-- ── 执行者放置约束（收紧，ADR-0044 / 协调者决定 5）────────────────────
-- An executor credential only on an executor-class instance of its tenant, for a session whose parent is the credential's
-- parent; an executor-class instance only ever holds executor credentials. The error text of the personal / authoring case is
-- kept (spec 039 tests and the data plane's `executor-in-personal-instance`).
create or replace function kernel_credentials_executor_placement() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  cls text;
  sp uuid;
begin
  select i.instance_class into cls from public.kernel_instances i where i.tenant_id = new.tenant_id and i.id = new.instance_id;
  if new.parent_session_id is not null then
    if not found or cls in ('personal', 'authoring') then
      raise exception 'executor-in-personal-instance' using errcode = '42501';
    end if;
    if cls <> 'executor' then
      raise exception 'executor-not-in-pool' using errcode = '42501';
    end if;
    select s.parent_session_id into sp from public.sessions s where s.tenant_id = new.tenant_id and s.id = new.session_id;
    if sp is distinct from new.parent_session_id then
      raise exception 'executor-credential-session-mismatch' using errcode = '42501';
    end if;
  elsif cls = 'executor' then
    raise exception 'executor-pool-root-session' using errcode = '42501';
  end if;
  return new;
end
$$;
drop trigger kernel_credentials_executor_placement on kernel_credentials;
create trigger kernel_credentials_executor_placement before insert or update of instance_id, parent_session_id, session_id on kernel_credentials
  for each row execute function kernel_credentials_executor_placement();

-- ── 工具总线的上下文查询（重建，基线 0037）────────────────────────────
drop function auth_tool_context(text);

create function auth_tool_context(p_credential_hash text)
returns table (
  tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid, purpose text,
  space_roles text[], config jsonb, regular_member boolean, grant_id uuid,
  break_glass_id uuid, break_glass_minutes integer, break_glass_elapsed_s double precision,
  preset_kind text, preset_tools text[], instance_trial boolean, preset_author boolean,
  plugin_drafts jsonb,
  instance_class text, host_id text, domain_only boolean, turn_active boolean, executable_since_rebuild boolean,
  session_kind text,
  kernel_version text, composition_hash bytea, turn_started_at timestamptz,
  instance_evaluation boolean,
  executor_id uuid, executor_tools text[], executor_model text, executor_model_egress boolean, executor_model_backend text,
  executor_l3_served boolean, executor_ledger_epoch text, executor_routing text, turn_origin text, preset_routes jsonb
)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return query
  select c.tenant_id, c.member_id, c.space_id, c.session_id, c.instance_id, c.parent_session_id, rs.purpose,
         coalesce(sm.roles, '{}'::text[]) || coalesce(g.roles, '{}'::text[]), s.config,
         sm.member_id is not null, g.id,
         bg.id, bg.minutes, bg.elapsed::double precision,
         rs.preset_kind, rs.preset_tools, ki.trial,
         coalesce(sm.roles && array['developer', 'space_owner']::text[], false),
         rs.plugin_drafts,
         ki.instance_class, ki.host_id, ki.domain_only,
         coalesce(ss.turn_started_at > pg_catalog.now() - interval '30 minutes'
                  and ss.turn_seen_at > pg_catalog.now() - interval '120 seconds', false),
         ki.executable_since_rebuild,
         ss.session_kind,
         ki.kernel_version, ki.composition_hash, ss.turn_started_at,
         false,
         e.id, e.tools, e.model, mc.egress, mc.backend,
         e.l3_served_at is not null, e.ledger_epoch, ki.executor_routing,
         case when ss.turn_id is not null then coalesce(ss.turn_origin, 'human') end,
         rs.preset_routes
  from public.kernel_credentials c
  join public.members m on m.tenant_id = c.tenant_id and m.id = c.member_id
  join public.spaces s on s.tenant_id = c.tenant_id and s.id = c.space_id
  join public.tenants t on t.id = c.tenant_id
  join public.sessions ss on ss.tenant_id = c.tenant_id and ss.id = c.session_id
  join public.kernel_instances ki on ki.tenant_id = c.tenant_id and ki.id = c.instance_id
  -- The ROOT session: the session itself, or the executor's parent (purpose, preset snapshot and plugin drafts come from it).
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
  -- Executor gate (spec 024 AC4, coordinator decision 5 / review M4): only joined for executor credentials.
  left join lateral (
    select x.id, x.tools, x.model, x.l3_served_at, x.ledger_epoch
    from public.executor_tasks x
    where c.parent_session_id is not null
      and x.tenant_id = c.tenant_id and x.child_session_id = c.session_id and x.parent_session_id = c.parent_session_id
      and x.status = 'running' and x.deadline_at > pg_catalog.now() and x.unverifiable_at is null
    limit 1) e on true
  left join public.model_catalog mc on c.parent_session_id is not null and mc.tenant_id = c.tenant_id and mc.name = e.model
  where c.credential_hash = p_credential_hash and public.credential_hash_ok(c.hash_alg, c.created_at) and c.revoked_at is null and c.expires_at > pg_catalog.now()
    and m.status = 'active' and s.status = 'active' and t.status = 'active'
    and ss.status in ('starting', 'active') and ss.expires_at > pg_catalog.now()
    and (sm.member_id is not null or g.id is not null)
    and (
      (c.parent_session_id is null and ki.instance_class <> 'executor')
      or (c.parent_session_id is not null
          and e.id is not null
          and ss.parent_session_id = c.parent_session_id and ss.instance_id = c.instance_id
          and rs.status = 'active' and rs.expires_at > pg_catalog.now() and rs.parent_session_id is null
          and rs.member_id = c.member_id and rs.space_id = c.space_id
          and ki.instance_class = 'executor' and ki.tenant_id = c.tenant_id)
    );
end
$$;

revoke execute on function auth_tool_context(text) from public;
grant execute on function auth_tool_context(text) to guling_dataplane;

-- ── 清扫（跨租户，只返回标识，只授予 guling_app）──────────────────────
create function ops_executors_to_expire(p_limit integer)
returns table (tenant_id uuid, id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select x.tenant_id, x.id from public.executor_tasks x
  where x.status in ('starting', 'running') and x.deadline_at <= pg_catalog.now()
  order by x.deadline_at
  limit least(greatest(coalesce(p_limit, 1), 1), 500)
$$;
revoke execute on function ops_executors_to_expire(integer) from public;
grant execute on function ops_executors_to_expire(integer) to guling_app;

create function ops_executors_unfinished(p_limit integer)
returns table (tenant_id uuid, id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select x.tenant_id, x.id from public.executor_tasks x
  where x.status in ('starting', 'running', 'sealing')
  order by x.created_at
  limit least(greatest(coalesce(p_limit, 1), 1), 1000)
$$;
revoke execute on function ops_executors_unfinished(integer) from public;
grant execute on function ops_executors_unfinished(integer) to guling_app;

-- ── 会话保留期（规格 018，基线 0017）：只认根会话；先删子会话 ──────────────
create or replace function sessions_to_purge(p_limit integer)
returns table (id uuid)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  t record;
  days integer;
begin
  if tid is null then
    raise exception 'sessions_to_purge requires a tenant context';
  end if;
  select x.session_retention_days, x.session_pending_retention_days, x.session_purge_not_before into t from public.tenants x where x.id = tid;
  days := public.tenant_effective_retention(t.session_retention_days, t.session_pending_retention_days, t.session_purge_not_before);
  if days is null or (t.session_purge_not_before is not null and t.session_purge_not_before > now()) then
    return;
  end if;
  return query
    select s.id from public.sessions s
    where s.tenant_id = tid and s.parent_session_id is null and s.status in ('closed', 'interrupted') and s.closed_at is not null
      and s.closed_at < now() - make_interval(days => days)
    order by s.closed_at
    limit least(greatest(coalesce(p_limit, 1), 1), 500);
end
$$;

create or replace function purge_session(p_session uuid, p_max_lag_days integer)
returns table (outcome text, events bigint, max_seq bigint, approvals bigint, tool_writes bigint, break_glass bigint, checkpoint_seq bigint)
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  t record;
  s record;
  days integer;
  n_events bigint;
  top bigint;
  covered bigint;
  cover_cp bigint;
  first_cp bigint;
  archived_cp bigint;
  archived_cutoff timestamptz;
  latest_status text;
  n_approvals bigint;
  n_writes bigint;
  n_bg bigint;
  n_cred bigint;
  lag integer := least(greatest(coalesce(p_max_lag_days, 1), 1), 30);
begin
  if tid is null then
    raise exception 'purge_session requires a tenant context';
  end if;
  select x.session_retention_days, x.session_pending_retention_days, x.session_purge_not_before into t from public.tenants x where x.id = tid;
  days := public.tenant_effective_retention(t.session_retention_days, t.session_pending_retention_days, t.session_purge_not_before);
  -- Spec 024 AC12: only root sessions are purged (a child goes with its parent).
  select x.id, x.space_id, x.member_id, x.status, x.created_at, x.closed_at into s from public.sessions x where x.tenant_id = tid and x.id = p_session and x.parent_session_id is null for update;
  if not found then
    return query select 'not-found'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 1. Ended, retention on, expired.
  if s.status not in ('closed', 'interrupted') or s.closed_at is null then
    return query select 'not-ended'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 2. Cooling period.
  if t.session_purge_not_before is not null and t.session_purge_not_before > now() then
    return query select 'cooling'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  if days is null then
    return query select 'retention-off'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  if s.closed_at >= now() - make_interval(days => days) then
    return query select 'not-expired'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 3. Open to-dos and writes; an executor of the session that has not ended (spec 024).
  if exists (select 1 from public.approvals a where a.tenant_id = tid and a.session_id = p_session and a.status = 'pending')
     or exists (select 1 from public.tool_writes w join public.approvals a on a.tenant_id = w.tenant_id and a.id = w.approval_id
                where w.tenant_id = tid and a.session_id = p_session and w.status in ('awaiting', 'approved', 'executing', 'unknown'))
     or exists (select 1 from public.executor_tasks e where e.tenant_id = tid and e.parent_session_id = p_session and e.status in ('starting', 'running', 'sealing'))
     or exists (select 1 from public.sessions c where c.tenant_id = tid and c.parent_session_id = p_session and c.status in ('starting', 'active')) then
    return query select 'pending'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 4. Break-glass access still running or not yet reviewed (spec 017).
  if exists (select 1 from public.break_glass b where b.tenant_id = tid and b.session_id = p_session and (b.ended_at is null or b.review_status = 'pending')) then
    return query select 'review-pending'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  if exists (select 1 from public.audit_break_acks a where a.tenant_id = tid and a.kind = 'session' and a.session_id = p_session) then
    return query select 'acknowledged'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 5. Covered by leaves and by an archived checkpoint whose cutoff is not before the end.
  select count(*), max(e.seq) into n_events, top from public.session_events e where e.tenant_id = tid and e.session_id = p_session;
  select max(l.to_seq) into covered from public.audit_checkpoint_leaves l where l.tenant_id = tid and l.session_id = p_session;
  if top is not null and (covered is null or covered < top) then
    return query select 'not-covered'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  first_cp := 0;
  if top is not null then
    select min(l.checkpoint_seq) into first_cp from public.audit_checkpoint_leaves l where l.tenant_id = tid and l.session_id = p_session and l.to_seq >= top;
  end if;
  select min(c.seq) into cover_cp from public.audit_checkpoints c where c.tenant_id = tid and c.cutoff >= s.closed_at and c.seq >= first_cp;
  if cover_cp is null then
    return query select 'not-covered'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  select max(r.checkpoint_seq) into archived_cp from (
    select x.checkpoint_seq from public.audit_archive_receipts x where x.tenant_id = tid
    group by x.checkpoint_seq having count(distinct x.part) = max(x.parts)) r;
  if archived_cp is null or archived_cp < cover_cp then
    return query select 'not-archived'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 6. Archive lag.
  select c.cutoff into archived_cutoff from public.audit_checkpoints c where c.tenant_id = tid and c.seq = archived_cp;
  if archived_cutoff <= now() - make_interval(days => lag) then
    return query select 'lagging'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 7. Unresolved breaks.
  select c.status into latest_status from public.audit_checkpoints c where c.tenant_id = tid order by c.seq desc limit 1;
  if latest_status is distinct from 'ok' then
    return query select 'chain-broken'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- Delete, every statement filtered by tenant. Spec 024 AC12: the executors first (their records, the child sessions'
  -- credentials and the child sessions; the children's disclosures go with them by cascade). Children write no events.
  perform set_config('guling.purging_session', p_session::text, true);
  delete from public.executor_tasks e where e.tenant_id = tid and e.parent_session_id = p_session;
  delete from public.kernel_credentials k using public.sessions c
    where k.tenant_id = tid and c.tenant_id = tid and c.parent_session_id = p_session and k.session_id = c.id;
  delete from public.sessions c where c.tenant_id = tid and c.parent_session_id = p_session;
  delete from public.tool_writes w using public.approvals a
    where w.tenant_id = tid and a.tenant_id = tid and a.id = w.approval_id and a.session_id = p_session;
  get diagnostics n_writes = row_count;
  delete from public.approvals a where a.tenant_id = tid and a.session_id = p_session;
  get diagnostics n_approvals = row_count;
  delete from public.break_glass b where b.tenant_id = tid and b.session_id = p_session;
  get diagnostics n_bg = row_count;
  delete from public.kernel_credentials k where k.tenant_id = tid and k.session_id = p_session;
  get diagnostics n_cred = row_count;
  delete from public.session_events e where e.tenant_id = tid and e.session_id = p_session;
  delete from public.sessions x where x.tenant_id = tid and x.id = p_session;
  perform set_config('guling.purging_session', '', true);
  insert into public.audit_events (tenant_id, type, actor, target, payload) values (tid, 'session.purged', 'system', p_session::text,
    '{"after":{"approvals":' || n_approvals || ',"breakGlass":' || n_bg || ',"checkpointSeq":' || cover_cp || ',"closedAt":' || public.audit_iso(s.closed_at)
    || ',"createdAt":' || public.audit_iso(s.created_at) || ',"credentials":' || n_cred || ',"events":' || n_events || ',"maxSeq":' || coalesce(top, 0)
    || ',"memberId":"' || s.member_id || '","retentionDays":' || days || ',"sessionId":"' || p_session || '","spaceId":"' || s.space_id || '","toolWrites":' || n_writes || '},"before":null}');
  return query select 'purged'::text, n_events, coalesce(top, 0), n_approvals, n_writes, n_bg, cover_cp;
end
$$;
