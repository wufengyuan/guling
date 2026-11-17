-- 0023_personal_instances：个人实例（规格 039，ADR-0044）。实例类别与个人键、组合哈希与只限域内标志、宿主固定与标注公钥登记、
-- 回合标记、执行者放置约束、租户的个人实例设置。规格 023 / 024 原计划的 0023 / 0024 在恢复时顺延重新编号。
-- 全部新函数固定 search_path，对 public 撤销执行后只授予所列角色（packages/db/test/personal-instances.isolation.test.ts 锁定）。

-- ── 实例类别与个人键 ──────────────────────────────────────────────
alter table kernel_instances add column instance_class text not null default 'space'
  check (instance_class in ('space', 'trial', 'personal', 'executor'));
update kernel_instances set instance_class = 'trial' where trial;
alter table kernel_instances add constraint kernel_instances_trial_class check (trial = (instance_class = 'trial'));
alter table kernel_instances add column host_id text check (host_id ~ '^[a-z0-9][a-z0-9-]{2,62}$');
alter table kernel_instances add column member_id uuid;
alter table kernel_instances add column space_id uuid;
alter table kernel_instances add column purpose text check (purpose in ('clinical', 'qc_audit', 'research'));
alter table kernel_instances add column composition_hash bytea check (octet_length(composition_hash) = 32);
alter table kernel_instances add column pending_composition boolean not null default false;
alter table kernel_instances add column domain_only boolean not null default false;
alter table kernel_instances add column executable_content boolean not null default false;
alter table kernel_instances add column last_turn_ended_at timestamptz;
alter table kernel_instances add column data_retained boolean not null default false;
alter table kernel_instances add column data_quota_mib integer check (data_quota_mib between 64 and 65536);
alter table kernel_instances add constraint kernel_instances_member_fk foreign key (tenant_id, member_id) references members (tenant_id, id);
alter table kernel_instances add constraint kernel_instances_space_fk foreign key (tenant_id, space_id) references spaces (tenant_id, id);
alter table kernel_instances add constraint kernel_instances_personal_key_complete check (case
  when instance_class = 'personal' then member_id is not null and space_id is not null and purpose is not null
  else member_id is null and space_id is null and purpose is null end);
alter table kernel_instances add constraint kernel_instances_personal_host check (
  instance_class <> 'personal' or (host_id is not null and composition_hash is not null));
comment on column kernel_instances.instance_class is 'L1 加密:否 实例类别：space（共享，只剩存量）/ trial（试跑池）/ personal（个人实例）/ executor（预留，4.10）';
comment on column kernel_instances.host_id is 'L1 加密:否 个人宿主 id（personal 时非空；插入后不可修改）';
comment on column kernel_instances.member_id is 'L1 加密:否 个人实例所属成员（个人键之一）';
comment on column kernel_instances.space_id is 'L1 加密:否 个人实例所属空间（个人键之一）';
comment on column kernel_instances.purpose is 'L1 加密:否 个人实例的用途（个人键之一）';
comment on column kernel_instances.composition_hash is 'L1 加密:否 组合哈希（SHA-256：内核版本、profile、能力策略、插件集、只限域内标志）';
comment on column kernel_instances.pending_composition is 'L1 加密:否 组合已变化，空闲后以新组合重启';
comment on column kernel_instances.domain_only is 'L1 加密:否 只限域内（涉及患者数据且含可执行内容，启动时计算）';
comment on column kernel_instances.executable_content is 'L1 加密:否 有效插件集含可执行内容（9.1 恒为否）';
comment on column kernel_instances.last_turn_ended_at is 'L1 加密:否 最近一次回合结束时间（空闲判定）';
comment on column kernel_instances.data_retained is 'L1 加密:否 已停止且宿主上保留数据';
comment on column kernel_instances.data_quota_mib is 'L1 加密:否 实例数据配额（MiB，64–65536）';
create unique index kernel_instances_personal_key on kernel_instances (tenant_id, member_id, space_id, purpose)
  where instance_class = 'personal' and status in ('starting', 'ready', 'draining');
create index kernel_instances_personal_host on kernel_instances (host_id, status) where instance_class = 'personal';

create function kernel_instances_identity_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.instance_class is distinct from old.instance_class or new.member_id is distinct from old.member_id
     or new.space_id is distinct from old.space_id or new.purpose is distinct from old.purpose
     or new.host_id is distinct from old.host_id then
    raise exception 'kernel instance identity is immutable' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function kernel_instances_identity_immutable() from public;
create trigger kernel_instances_identity_immutable before update on kernel_instances
  for each row execute function kernel_instances_identity_immutable();

-- ── 回合标记 ──────────────────────────────────────────────────────
alter table sessions add column turn_id uuid;
alter table sessions add column turn_started_at timestamptz;
alter table sessions add constraint sessions_turn_pair check ((turn_id is null) = (turn_started_at is null));
comment on column sessions.turn_id is 'L1 加密:否 进行中的回合（server 在 prompt 开始时写入，结束、取消或出错时清除）';
comment on column sessions.turn_started_at is 'L1 加密:否 回合开始时间（超过 30 分钟视为不在回合中）';
grant update (turn_id, turn_started_at) on sessions to guling_app;
-- The data plane reads every session column except the title (migration 0018 matrix); keep that true for the new columns.
grant select (turn_id, turn_started_at) on sessions to guling_dataplane;

create function clear_all_turn_markers() returns integer
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare n integer;
begin
  update public.sessions set turn_id = null, turn_started_at = null where turn_id is not null;
  get diagnostics n = row_count;
  return n;
end
$$;
revoke execute on function clear_all_turn_markers() from public;
grant execute on function clear_all_turn_markers() to guling_app;

-- ── 租户的个人实例设置 ────────────────────────────────────────────
alter table tenants add column personal_instance_max integer check (personal_instance_max between 1 and 1000);
alter table tenants add column personal_instance_member_max integer not null default 3 check (personal_instance_member_max between 1 and 20);
alter table tenants add column personal_idle_minutes integer not null default 30 check (personal_idle_minutes between 5 and 240);
alter table tenants add column personal_disk_quota_mib integer check (personal_disk_quota_mib between 256 and 65536);
comment on column tenants.personal_instance_max is 'L1 加密:否 每租户同时运行的个人实例上限（null 取平台缺省）';
comment on column tenants.personal_instance_member_max is 'L1 加密:否 每成员同时运行的个人实例上限（1–20）';
comment on column tenants.personal_idle_minutes is 'L1 加密:否 个人实例空闲停止时长（分钟，5–240）';
comment on column tenants.personal_disk_quota_mib is 'L1 加密:否 个人实例数据配额（MiB，null 取平台缺省）';

create function set_tenant_personal_settings(p_tenant_max integer, p_member_max integer, p_idle_minutes integer, p_disk_quota_mib integer, p_actor uuid)
returns void
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  t record;
begin
  if tid is null then raise exception 'set_tenant_personal_settings requires a tenant context'; end if;
  if (p_tenant_max is not null and (p_tenant_max < 1 or p_tenant_max > 1000)) or p_member_max is null or p_member_max < 1 or p_member_max > 20
     or p_idle_minutes is null or p_idle_minutes < 5 or p_idle_minutes > 240
     or (p_disk_quota_mib is not null and (p_disk_quota_mib < 256 or p_disk_quota_mib > 65536)) then
    raise exception 'personal-settings-invalid' using errcode = '22023';
  end if;
  select x.personal_instance_max, x.personal_instance_member_max, x.personal_idle_minutes, x.personal_disk_quota_mib into t
    from public.tenants x where x.id = tid for no key update;
  if not found then raise exception 'tenant not found'; end if;
  if not exists (select 1 from public.members m where m.tenant_id = tid and m.id = p_actor and m.status = 'active' and 'tenant_admin' = any(m.tenant_roles)) then
    raise exception 'only an active tenant administrator may change the personal instance settings' using errcode = '42501';
  end if;
  update public.tenants set personal_instance_max = p_tenant_max, personal_instance_member_max = p_member_max,
    personal_idle_minutes = p_idle_minutes, personal_disk_quota_mib = p_disk_quota_mib where id = tid;
  insert into public.audit_events (tenant_id, type, actor, target, payload) values (tid, 'tenant.personal-settings-changed', p_actor::text, tid::text,
    pg_catalog.jsonb_build_object(
      'before', pg_catalog.jsonb_build_object('tenantMax', t.personal_instance_max, 'memberMax', t.personal_instance_member_max, 'idleMinutes', t.personal_idle_minutes, 'diskQuotaMiB', t.personal_disk_quota_mib),
      'after', pg_catalog.jsonb_build_object('tenantMax', p_tenant_max, 'memberMax', p_member_max, 'idleMinutes', p_idle_minutes, 'diskQuotaMiB', p_disk_quota_mib))::text);
end
$$;
revoke execute on function set_tenant_personal_settings(integer, integer, integer, integer, uuid) from public;
grant execute on function set_tenant_personal_settings(integer, integer, integer, integer, uuid) to guling_app;

-- Quota counts under the caller's RLS (invoker); the tenant argument must be the current tenant.
create function personal_instance_counts(p_tenant uuid, p_member uuid)
returns table (member_running integer, tenant_running integer)
language plpgsql stable security invoker set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_tenant is distinct from nullif(current_setting('app.tenant_id', true), '')::uuid then
    raise exception 'personal_instance_counts: tenant mismatch' using errcode = '42501';
  end if;
  return query
    select count(*) filter (where i.member_id = p_member)::integer, count(*)::integer
    from public.kernel_instances i
    where i.tenant_id = p_tenant and i.instance_class = 'personal' and i.status in ('starting', 'ready', 'draining');
end
$$;
revoke execute on function personal_instance_counts(uuid, uuid) from public;
grant execute on function personal_instance_counts(uuid, uuid) to guling_app;

-- ── 宿主固定与标注公钥登记 ────────────────────────────────────────
create table runtime_host_pins (
  host_id text primary key check (host_id ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  tenant_id uuid not null references tenants (id),
  host_class text not null check (host_class in ('personal')),
  stamp_public_key text not null check (octet_length(stamp_public_key) <= 512),
  stamp_key_id text not null check (stamp_key_id ~ '^[A-Za-z0-9_-]{8,64}$'),
  supervisor_instance text not null check (length(supervisor_instance) between 1 and 128),
  pinned_at timestamptz not null default now()
);
comment on column runtime_host_pins.host_id is 'L1 加密:否 个人宿主 id';
comment on column runtime_host_pins.tenant_id is 'L1 加密:否 固定的租户';
comment on column runtime_host_pins.host_class is 'L1 加密:否 宿主类别（personal）';
comment on column runtime_host_pins.stamp_public_key is 'L1 加密:否 本次宿主启动的 Ed25519 标注公钥（SPKI PEM，公开材料）';
comment on column runtime_host_pins.stamp_key_id is 'L1 加密:否 标注密钥 id';
comment on column runtime_host_pins.supervisor_instance is 'L1 加密:否 登记时监督进程观察到的宿主实例标识（变化即视为宿主重启）';
comment on column runtime_host_pins.pinned_at is 'L1 加密:否 登记时间';
alter table runtime_host_pins enable row level security;
alter table runtime_host_pins force row level security;
create policy tenant_isolation on runtime_host_pins
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select on runtime_host_pins to guling_app;

create function runtime_host_pin(p_host text, p_tenant uuid, p_class text, p_public_key text, p_key_id text, p_supervisor_instance text)
returns void
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  cur record;
begin
  if p_tenant is distinct from nullif(current_setting('app.tenant_id', true), '')::uuid then
    raise exception 'runtime_host_pin: tenant mismatch' using errcode = '42501';
  end if;
  -- Serialise every change of one host's registration.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('personal-host:' || p_host));
  select * into cur from public.runtime_host_pins where host_id = p_host for update;
  if found and cur.tenant_id <> p_tenant and cur.supervisor_instance = p_supervisor_instance then
    -- Never take over another tenant's live pin: the host must be recycled (new host instance) first.
    raise exception 'host-pinned-elsewhere' using errcode = '42501';
  end if;
  if found and cur.tenant_id <> p_tenant and exists (
      select 1 from public.kernel_instances i where i.host_id = p_host and i.instance_class = 'personal'
        and (i.status in ('starting', 'ready', 'draining') or i.data_retained)) then
    raise exception 'host-not-released' using errcode = '42501';
  end if;
  insert into public.runtime_host_pins (host_id, tenant_id, host_class, stamp_public_key, stamp_key_id, supervisor_instance)
    values (p_host, p_tenant, p_class, p_public_key, p_key_id, p_supervisor_instance)
  on conflict (host_id) do update set tenant_id = excluded.tenant_id, host_class = excluded.host_class,
    stamp_public_key = excluded.stamp_public_key, stamp_key_id = excluded.stamp_key_id,
    supervisor_instance = excluded.supervisor_instance, pinned_at = now();
  insert into public.audit_events (tenant_id, type, actor, target, payload) values (p_tenant, 'runtime.host-pinned', 'system', p_host,
    pg_catalog.jsonb_build_object('hostId', p_host, 'stampKeyId', p_key_id, 'supervisorInstance', p_supervisor_instance)::text);
end
$$;
revoke execute on function runtime_host_pin(text, uuid, text, text, text, text) from public;
grant execute on function runtime_host_pin(text, uuid, text, text, text, text) to guling_app;

-- Release a host: every personal instance on it (whatever tenant) loses its data; its sessions are interrupted; the
-- registration is removed. Shared by unpin (host restarted) and release (recycled for another tenant). Security review
-- M1: under the host's advisory lock the registration must still be the one the caller observed (tenant and supervisor
-- instance; null = no registration), and a release refuses while any instance on the host is live (the server wipes and
-- confirms the host first, H1).
create function personal_host_drop(p_host text, p_event text, p_expected_tenant uuid, p_expected_supervisor text, p_refuse_live boolean)
returns integer
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  n integer;
  pin record;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('personal-host:' || p_host));
  select * into pin from public.runtime_host_pins where host_id = p_host for update;
  if pin.tenant_id is distinct from p_expected_tenant or pin.supervisor_instance is distinct from p_expected_supervisor then
    raise exception 'pin-changed' using errcode = '40001';
  end if;
  if p_refuse_live and exists (select 1 from public.kernel_instances i where i.host_id = p_host and i.instance_class = 'personal'
      and i.status in ('starting', 'ready', 'draining')) then
    raise exception 'host-busy' using errcode = '40001';
  end if;
  with affected as (
    update public.kernel_instances set status = 'stopped', data_retained = false, updated_at = now()
    where host_id = p_host and instance_class = 'personal' and (status <> 'stopped' or data_retained)
    returning tenant_id, id)
  , s as (
    update public.sessions ss set status = 'interrupted', turn_id = null, turn_started_at = null, updated_at = now()
    from affected a where ss.tenant_id = a.tenant_id and ss.instance_id = a.id and ss.status in ('starting', 'active')
    returning 1)
  select count(*) into n from affected;
  delete from public.runtime_host_pins where host_id = p_host;
  if pin.tenant_id is not null then
    insert into public.audit_events (tenant_id, type, actor, target, payload) values (pin.tenant_id, p_event, 'system', p_host,
      pg_catalog.jsonb_build_object('hostId', p_host, 'stampKeyId', pin.stamp_key_id, 'supervisorInstance', pin.supervisor_instance, 'instances', n)::text);
  end if;
  return n;
end
$$;
revoke execute on function personal_host_drop(text, text, uuid, text, boolean) from public;

create function runtime_host_unpin(p_host text, p_expected_tenant uuid, p_expected_supervisor text) returns integer
language sql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.personal_host_drop(p_host, 'runtime.host-unpinned', p_expected_tenant, p_expected_supervisor, false) $$;
revoke execute on function runtime_host_unpin(text, uuid, text) from public;
grant execute on function runtime_host_unpin(text, uuid, text) to guling_app;

create function personal_host_release(p_host text, p_expected_tenant uuid, p_expected_supervisor text) returns integer
language sql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.personal_host_drop(p_host, 'runtime.host-released', p_expected_tenant, p_expected_supervisor, true) $$;
revoke execute on function personal_host_release(text, uuid, text) from public;
grant execute on function personal_host_release(text, uuid, text) to guling_app;

-- Host selection needs every host's occupancy across tenants; no member data.
create function personal_capacity_overview()
returns table (host_id text, pinned_tenant uuid, supervisor_instance text, running integer, retained integer)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with h as (
    select p.host_id from public.runtime_host_pins p
    union select i.host_id from public.kernel_instances i where i.instance_class = 'personal' and i.host_id is not null)
  select h.host_id, p.tenant_id, p.supervisor_instance,
    (select count(*) from public.kernel_instances i where i.host_id = h.host_id and i.instance_class = 'personal' and i.status in ('starting', 'ready', 'draining'))::integer,
    (select count(*) from public.kernel_instances i where i.host_id = h.host_id and i.instance_class = 'personal' and i.status = 'stopped' and i.data_retained)::integer
  from h left join public.runtime_host_pins p on p.host_id = h.host_id
$$;
revoke execute on function personal_capacity_overview() from public;
grant execute on function personal_capacity_overview() to guling_app;

create function auth_stamp_host(p_host text)
returns table (tenant_id uuid, host_class text, stamp_public_key text, stamp_key_id text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select p.tenant_id, p.host_class, p.stamp_public_key, p.stamp_key_id from public.runtime_host_pins p
  join public.tenants t on t.id = p.tenant_id
  where p.host_id = p_host and t.status = 'active'
$$;
revoke execute on function auth_stamp_host(text) from public;
grant execute on function auth_stamp_host(text) to guling_gateway, guling_dataplane;

-- ── 执行者放置约束（ADR-0044 修订的 ADR-0029）─────────────────────
create function kernel_credentials_executor_placement() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare cls text;
begin
  if new.parent_session_id is not null then
    select i.instance_class into cls from public.kernel_instances i where i.tenant_id = new.tenant_id and i.id = new.instance_id;
    if not found or cls = 'personal' then
      raise exception 'executor-in-personal-instance' using errcode = '42501';
    end if;
  end if;
  return new;
end
$$;
revoke execute on function kernel_credentials_executor_placement() from public;
create trigger kernel_credentials_executor_placement before insert or update of instance_id, parent_session_id on kernel_credentials
  for each row execute function kernel_credentials_executor_placement();

-- ── 网关与工具总线的上下文查询（重建）─────────────────────────────
drop function auth_model_instance(text);
create function auth_model_instance(p_instance_id text)
returns table (tenant_id uuid, egress_allowed boolean, trial boolean, instance_class text, domain_only boolean, host_id text)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return query
    select i.tenant_id, t.egress_allowed, i.trial, i.instance_class, i.domain_only, i.host_id
    from public.kernel_instances i join public.tenants t on t.id = i.tenant_id
    where i.id = p_instance_id and i.status in ('starting', 'ready', 'draining') and t.status = 'active';
end
$$;
revoke execute on function auth_model_instance(text) from public;
grant execute on function auth_model_instance(text) to guling_gateway;

drop function auth_tool_context(text);
create function auth_tool_context(p_credential_hash text)
returns table (
  tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid, purpose text,
  space_roles text[], config jsonb, regular_member boolean, grant_id uuid,
  break_glass_id uuid, break_glass_minutes integer, break_glass_elapsed_s double precision,
  preset_kind text, preset_tools text[], instance_trial boolean, preset_author boolean,
  plugin_drafts jsonb,
  instance_class text, host_id text, domain_only boolean, turn_active boolean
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
         coalesce(ss.turn_started_at > pg_catalog.now() - interval '30 minutes', false)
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
