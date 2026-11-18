-- 0024_personal_capabilities：个人实例能力与 profile 准备（规格 040，ADR-0045）。实例的能力策略与当前 profile 代、回合存活标记
-- turn_seen_at（模型回合门控与工具总线）、profile 准备记录（包源授权视图的唯一来源）、内核权限待办、包源服务角色 guling_pkgsrc。
-- 全部新函数固定 search_path，对 public 撤销执行后只授予所列角色（packages/db/test/personal-capabilities.isolation.test.ts 锁定）。
-- 本迁移不读取、不设置、不改写任何口令：guling_pkgsrc 缺失时以无口令创建。口令由 tools/stack 生成并以客户端计算的 SCRAM
-- 校验值写入（`alter role … password 'SCRAM-SHA-256$…'`），不经 OpenBao；授予 guling_bao 的 admin 只为与其他服务角色一致（安全审查 L7）。

-- ── 实例的能力策略与 profile 代 ──────────────────────────────────
alter table kernel_instances add column capability_policy text not null default 'baseline'
  check (capability_policy in ('baseline', 'personal', 'personal-no-local-tools'));
alter table kernel_instances add constraint kernel_instances_policy_personal_only check (instance_class = 'personal' or capability_policy = 'baseline');
alter table kernel_instances add column profile_generation integer check (profile_generation >= 1);
comment on column kernel_instances.capability_policy is 'L1 加密:否 组合策略：baseline（ADR-0014 安全基线；非个人实例只能为此值）/ personal / personal-no-local-tools（空间关闭本地工具）';
alter table kernel_instances add column executable_since_rebuild boolean not null default false;
comment on column kernel_instances.executable_since_rebuild is 'L1 加密:否 当前挂载代的准备记录中有可执行归档（自上次重建起粘滞，规格 040 AC13）；数据平面经 auth_tool_context 读取';
comment on column kernel_instances.profile_generation is 'L1 加密:否 当前挂载的 profile 代（成功准备的代号，≥ 1；未准备为空）';
-- guling_app already holds table-level UPDATE on kernel_instances (0003), which covers both new columns.

-- ── 回合存活标记（规格 040 AC14）──────────────────────────────────
alter table sessions add column turn_seen_at timestamptz;
update sessions set turn_seen_at = turn_started_at where turn_started_at is not null;
alter table sessions add constraint sessions_turn_seen_pair check ((turn_started_at is null) = (turn_seen_at is null));
comment on column sessions.turn_seen_at is 'L1 加密:否 回合存活标记（server 在回合中每 60 s 刷新；超过 120 s 未刷新即视为不在回合中）';
grant update (turn_seen_at) on sessions to guling_app;
-- The data plane reads every session column except the title (migration 0018 matrix); keep that true for the new column.
grant select (turn_seen_at) on sessions to guling_dataplane;

-- Every writer of turn_started_at (server, clear_all_turn_markers, host unpin / release) keeps turn_seen_at in step: a new or
-- cleared turn resets it; only a refresh changes turn_seen_at alone.
create function sessions_turn_seen_sync() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'INSERT' or new.turn_started_at is distinct from old.turn_started_at then
    new.turn_seen_at := new.turn_started_at;
  elsif new.turn_started_at is null then
    new.turn_seen_at := null;
  end if;
  return new;
end
$$;
revoke execute on function sessions_turn_seen_sync() from public;
create trigger sessions_turn_seen_sync before insert or update on sessions
  for each row execute function sessions_turn_seen_sync();

-- ── profile 准备记录（规格 040 AC5；包源授权视图的唯一来源）──────
create table profile_preparations (
  id uuid primary key,
  tenant_id uuid not null,
  instance_id text not null,
  generation integer not null check (generation >= 1),
  attempt smallint not null check (attempt >= 1),
  kernel_version text not null check (length(kernel_version) between 1 and 64),
  capability_policy text not null check (capability_policy in ('baseline', 'personal', 'personal-no-local-tools')),
  composition_hash bytea not null check (octet_length(composition_hash) = 32),
  plugins jsonb not null check (jsonb_typeof(plugins) = 'array' and jsonb_array_length(plugins) <= 64),
  served jsonb check (served is null or (jsonb_typeof(served) = 'array' and jsonb_array_length(served) <= 2000)),
  lock_diff jsonb check (lock_diff is null or jsonb_typeof(lock_diff) = 'object'),
  row_list_sha256 bytea check (octet_length(row_list_sha256) = 32),
  row_diff jsonb check (row_diff is null or jsonb_typeof(row_diff) = 'object'),
  rebuilt boolean not null default false,
  rebuild_reason text check (rebuild_reason in ('executable-left', 'verify-failed', 'mount-type-mismatch', 'kernel-changed')),
  quarantine jsonb check (quarantine is null or jsonb_typeof(quarantine) = 'object'),
  outcome text not null default 'preparing' check (outcome in ('preparing', 'ok', 'failed', 'refused')),
  failure_code text check (failure_code in ('prepare-failed', 'verify-failed', 'verify-timeout', 'row-mismatch', 'build-not-approved', 'not-traceable',
    'reference-missing', 'timeout', 'workspace-op-failed', 'quarantine-fallback-failed', 'mount-type-mismatch', 'plugin-set-unavailable', 'host-error')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  duration_ms integer check (duration_ms >= 0),
  unique (tenant_id, instance_id, generation, attempt),
  check (rebuilt or rebuild_reason is null),
  check ((outcome = 'preparing') = (finished_at is null)),
  check (outcome in ('preparing', 'ok') or failure_code is not null),
  foreign key (tenant_id, instance_id) references kernel_instances (tenant_id, id) on delete cascade
);
comment on column profile_preparations.id is 'L1 加密:否 准备记录标识';
comment on column profile_preparations.tenant_id is 'L1 加密:否 所属租户';
comment on column profile_preparations.instance_id is 'L1 加密:否 个人实例';
comment on column profile_preparations.generation is 'L1 加密:否 profile 代号（≥ 1；只做核对的记录取当前挂载的代号）';
comment on column profile_preparations.attempt is 'L1 加密:否 同一代号下的尝试序号（准备 1–2，重建后的重新准备记为新代号的 1；只做核对的启动取该代号下一个空号）';
comment on column profile_preparations.kernel_version is 'L1 加密:否 内核版本';
comment on column profile_preparations.capability_policy is 'L1 加密:否 该次组合的能力策略';
comment on column profile_preparations.composition_hash is 'L1 加密:否 该次组合的 SHA-256';
comment on column profile_preparations.plugins is 'L1 加密:否 插件集：[{ sha256, name, version, executable }]（executable 为自上次重建起的粘滞值），≤ 64 项';
comment on column profile_preparations.served is 'L1 加密:否 中继记录的取得的包（[{ name, version }]，≤ 2000 项）';
comment on column profile_preparations.lock_diff is 'L1 加密:否 取得的包与各归档锁文件并集的差异（只有计数与包名@版本）';
comment on column profile_preparations.row_list_sha256 is 'L1 加密:否 核对得到的实际行清单的 SHA-256';
comment on column profile_preparations.row_diff is 'L1 加密:否 行清单与期望不等时的计数（多、少、所属包不同、启用状态不同）';
comment on column profile_preparations.rebuilt is 'L1 加密:否 本次是否重建了 DSH_HOME、HOME 与 DSH_AGENTS_HOME';
comment on column profile_preparations.rebuild_reason is 'L1 加密:否 重建原因：executable-left / verify-failed / mount-type-mismatch / kernel-changed';
comment on column profile_preparations.quarantine is 'L1 加密:否 工作区隔离结果 { dir, moved, gitConfigs, removedKeys, fallbackDirs }（只有计数与目录名，不含工作区路径）';
comment on column profile_preparations.outcome is 'L1 加密:否 preparing / ok / failed / refused（只能由 preparing 变为终态）';
comment on column profile_preparations.failure_code is 'L1 加密:否 失败原因码（不含输出原文）';
comment on column profile_preparations.started_at is 'L1 加密:否 开始时间（包源据此判断授权是否超时）';
comment on column profile_preparations.finished_at is 'L1 加密:否 结束时间';
comment on column profile_preparations.duration_ms is 'L1 加密:否 耗时（毫秒，NFR-PERF-006）';
create index profile_preparations_instance on profile_preparations (tenant_id, instance_id, started_at desc);
alter table profile_preparations enable row level security;
alter table profile_preparations force row level security;
create policy tenant_isolation on profile_preparations
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on profile_preparations to guling_app;
grant update (served, lock_diff, row_list_sha256, row_diff, rebuilt, rebuild_reason, quarantine, outcome, failure_code, finished_at, duration_ms)
  on profile_preparations to guling_app;

create function profile_preparations_outcome_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.outcome <> 'preparing' then
    raise exception 'profile preparation is final' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function profile_preparations_outcome_guard() from public;
create trigger profile_preparations_outcome_guard before update on profile_preparations
  for each row execute function profile_preparations_outcome_guard();

-- ── 内核权限待办（规格 040 AC10）──────────────────────────────────
alter table approvals drop constraint approvals_kind_check;
alter table approvals add constraint approvals_kind_check check (kind in ('question', 'write', 'kernel-permission'));
alter table approvals add column kernel_tool_call_id text check (kernel_tool_call_id ~ '^[\x20-\x7e]{1,128}$');
alter table approvals add column kernel_input_sha256 bytea check (octet_length(kernel_input_sha256) = 32);
alter table approvals add constraint approvals_kernel_permission_fields check (
  (kind = 'kernel-permission') = (kernel_tool_call_id is not null) and (kernel_tool_call_id is null) = (kernel_input_sha256 is null));
comment on column approvals.kind is 'L1 加密:否 question（向用户提问）/ write（写操作审批，步骤 3.1）/ kernel-permission（DSH 原生权限请求，规格 040）';
comment on column approvals.kernel_tool_call_id is 'L1 加密:否 内核权限请求的 toolCallId（可打印 ASCII，≤ 128；只有 kernel-permission）';
comment on column approvals.kernel_input_sha256 is 'L1 加密:否 请求时冻结的工具参数（规范化 JSON）的 SHA-256；与 kernel_tool_call_id 同为空或同非空';
-- guling_app inserts approvals column by column since 0019; it reads the whole table (0005). The data plane gets no
-- read on the two new columns.
grant insert (kernel_tool_call_id, kernel_input_sha256) on approvals to guling_app;
-- Security review L1: kernel permission requests expire through their own waiter (KernelPermissionService), never through
-- the generic sweeper (which would leave the turn waiting until its own timer).
create or replace function ops_approvals_to_expire(p_limit integer)
returns table (tenant_id uuid, id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select a.tenant_id, a.id from public.approvals a
  where a.status = 'pending' and a.expires_at <= pg_catalog.now() and a.kind <> 'kernel-permission'
  order by a.expires_at
  limit least(greatest(p_limit, 1), 1000)
$$;
revoke execute on function ops_approvals_to_expire(integer) from public;
grant execute on function ops_approvals_to_expire(integer) to guling_app;
-- Security re-review N2: kernel permission rows past their deadline whose waiter is gone (server restart) are expired by
-- KernelPermissionService.sweepOverdue at startup and every minute. Returns identifiers only (L0).
create function ops_kernel_permissions_overdue(p_limit integer)
returns table (tenant_id uuid, id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select a.tenant_id, a.id from public.approvals a
  where a.status = 'pending' and a.kind = 'kernel-permission' and a.expires_at <= pg_catalog.now()
  order by a.expires_at
  limit least(greatest(p_limit, 1), 1000)
$$;
revoke execute on function ops_kernel_permissions_overdue(integer) from public;
grant execute on function ops_kernel_permissions_overdue(integer) to guling_app;

-- ── 包源服务角色（规格 040 第 5.1 节）─────────────────────────────
do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'guling_pkgsrc') then
    create role guling_pkgsrc login nosuperuser nocreatedb nocreaterole nobypassrls noinherit;
  end if;
  alter role guling_pkgsrc login nosuperuser nocreatedb nocreaterole nobypassrls noinherit;
  execute format('grant connect on database %I to guling_pkgsrc', current_database());
  alter role guling_pkgsrc set search_path = public;
end
$$;
-- OpenBao rotates the password through guling_bao (same form as 0018).
grant guling_pkgsrc to guling_bao with admin true, inherit false, set false;
grant execute on function auth_stamp_host(text) to guling_pkgsrc;

-- The authorised view of one preparation: the archives of the instance's `preparing` record for that generation, only when
-- the instance is a personal instance on exactly this host, the host is pinned to the instance's (active) tenant. The
-- package source also compares started_at with PERSONAL_PREPARE_TIMEOUT_MS; this function caps it at 600 s.
create function auth_pkg_instance(p_instance_id text, p_host text, p_generation integer)
returns table (tenant_id uuid, view text[], started_at timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select i.tenant_id,
         coalesce((select array_agg(distinct e->>'sha256' order by e->>'sha256') from jsonb_array_elements(pp.plugins) e), '{}'::text[]),
         pp.started_at
  from public.kernel_instances i
  join public.tenants t on t.id = i.tenant_id
  join public.runtime_host_pins h on h.host_id = i.host_id and h.tenant_id = i.tenant_id
  join lateral (
    select p.plugins, p.started_at from public.profile_preparations p
    where p.tenant_id = i.tenant_id and p.instance_id = i.id and p.generation = p_generation and p.outcome = 'preparing'
      and p.started_at > pg_catalog.now() - interval '600 seconds'
    order by p.attempt desc limit 1) pp on true
  where i.id = p_instance_id and i.host_id = p_host and i.instance_class = 'personal' and t.status = 'active'
$$;
revoke execute on function auth_pkg_instance(text, text, integer) from public;
grant execute on function auth_pkg_instance(text, text, integer) to guling_pkgsrc;

-- ── 模型网关：按实例的回合窗口（规格 040 AC14，R103 复议）─────────
drop function auth_model_instance(text);
create function auth_model_instance(p_instance_id text, p_grace_seconds integer)
returns table (tenant_id uuid, egress_allowed boolean, trial boolean, instance_class text, domain_only boolean, host_id text, turn_window_open boolean)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_grace_seconds is null or p_grace_seconds < 0 or p_grace_seconds > 300 then
    raise exception 'grace-out-of-range' using errcode = '22023';
  end if;
  return query
    select i.tenant_id, t.egress_allowed, i.trial, i.instance_class, i.domain_only, i.host_id,
           exists (select 1 from public.sessions s
                   where s.tenant_id = i.tenant_id and s.instance_id = i.id
                     and s.turn_started_at > pg_catalog.now() - interval '30 minutes'
                     and s.turn_seen_at > pg_catalog.now() - interval '120 seconds')
           or coalesce(i.last_turn_ended_at > pg_catalog.now() - pg_catalog.make_interval(secs => p_grace_seconds), false)
    from public.kernel_instances i join public.tenants t on t.id = i.tenant_id
    where i.id = p_instance_id and i.status in ('starting', 'ready', 'draining') and t.status = 'active';
end
$$;
revoke execute on function auth_model_instance(text, integer) from public;
grant execute on function auth_model_instance(text, integer) to guling_gateway;

-- ── 工具总线：turn_active 另要求 turn_seen_at 在 120 s 内 ─────────
drop function auth_tool_context(text);
create function auth_tool_context(p_credential_hash text)
returns table (
  tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid, purpose text,
  space_roles text[], config jsonb, regular_member boolean, grant_id uuid,
  break_glass_id uuid, break_glass_minutes integer, break_glass_elapsed_s double precision,
  preset_kind text, preset_tools text[], instance_trial boolean, preset_author boolean,
  plugin_drafts jsonb,
  instance_class text, host_id text, domain_only boolean, turn_active boolean, executable_since_rebuild boolean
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
         coalesce(sm.roles && array['developer', 'space_owner']::text[], false),
         rs.plugin_drafts,
         ki.instance_class, ki.host_id, ki.domain_only,
         coalesce(ss.turn_started_at > pg_catalog.now() - interval '30 minutes'
                  and ss.turn_seen_at > pg_catalog.now() - interval '120 seconds', false),
         ki.executable_since_rebuild
  from public.kernel_credentials c
  join public.members m on m.tenant_id = c.tenant_id and m.id = c.member_id
  join public.spaces s on s.tenant_id = c.tenant_id and s.id = c.space_id
  join public.tenants t on t.id = c.tenant_id
  join public.sessions ss on ss.tenant_id = c.tenant_id and ss.id = c.session_id
  join public.kernel_instances ki on ki.tenant_id = c.tenant_id and ki.id = c.instance_id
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
