-- 0027_plugin_authoring：对话内创作与发布（规格 043，步骤 9.5；ADR-0044 / ADR-0045 / ADR-0047）。创作实例类别与非生产个人宿主类别、
-- 实例 ↔ 宿主类别与组合策略的约束、会话类别、草稿 / 分块 / 试用集（租户 RLS + 成员 GUC）、条目作者与版本来源、作者视图与创作实例
-- 准备视图的定义者函数、作者指派审核人与兜底、审核试用的可试用性、对账与清理的系统函数。被替换的函数以 0023–0026 中最新的定义为起点。
-- 全部新函数固定 search_path，对 public 撤销执行后只授予所列角色（packages/db/test/authoring.isolation.test.ts 锁定）。

-- ── 宿主与实例类别 ────────────────────────────────────────────────
alter table runtime_host_pins drop constraint runtime_host_pins_host_class_check;
alter table runtime_host_pins add constraint runtime_host_pins_host_class_check check (host_class in ('personal', 'personal-nonprod'));
comment on column runtime_host_pins.host_class is 'L1 加密:否 宿主类别（personal 生产个人宿主 / personal-nonprod 非生产个人宿主，规格 043）';

alter table kernel_instances drop constraint kernel_instances_instance_class_check;
alter table kernel_instances add constraint kernel_instances_instance_class_check check (instance_class in ('space', 'trial', 'personal', 'authoring', 'executor'));
alter table kernel_instances drop constraint kernel_instances_personal_key_complete;
alter table kernel_instances add constraint kernel_instances_personal_key_complete check (case
  when instance_class = 'personal' then member_id is not null and space_id is not null and purpose is not null
  when instance_class = 'authoring' then member_id is not null and space_id is not null and purpose is null
  else member_id is null and space_id is null and purpose is null end);
alter table kernel_instances drop constraint kernel_instances_personal_host;
alter table kernel_instances add constraint kernel_instances_personal_host check (
  instance_class not in ('personal', 'authoring') or (host_id is not null and composition_hash is not null));
alter table kernel_instances drop constraint kernel_instances_capability_policy_check;
alter table kernel_instances add constraint kernel_instances_capability_policy_check check (capability_policy in ('baseline', 'personal', 'personal-no-local-tools', 'authoring'));
-- Replaced by name (spec 043 design "数据改动"): personal ↔ personal / personal-no-local-tools (or the 9.1 baseline), authoring ↔
-- authoring, every other class only baseline.
alter table kernel_instances drop constraint kernel_instances_policy_personal_only;
alter table kernel_instances add constraint kernel_instances_policy_class check (case
  when instance_class = 'personal' then capability_policy in ('baseline', 'personal', 'personal-no-local-tools')
  when instance_class = 'authoring' then capability_policy = 'authoring'
  else capability_policy = 'baseline' end);
comment on column kernel_instances.instance_class is 'L1 加密:否 实例类别：space（共享，只剩存量）/ trial（试跑池）/ personal（个人实例）/ authoring（创作实例，只在非生产个人宿主上，规格 043）/ executor（预留，4.10）';
comment on column kernel_instances.capability_policy is 'L1 加密:否 组合策略：baseline（ADR-0014 安全基线）/ personal / personal-no-local-tools / authoring（创作实例，规格 043 AC3）；与实例类别的对应由 kernel_instances_policy_class 约束';
create unique index kernel_instances_authoring_key on kernel_instances (tenant_id, member_id, space_id)
  where instance_class = 'authoring' and status in ('starting', 'ready', 'draining');
create index kernel_instances_authoring_host on kernel_instances (host_id, status) where instance_class = 'authoring';

-- An authoring instance only on a personal-nonprod host, a personal instance never on one (the host's pin carries its
-- class). host_id is already immutable for every class (kernel_instances_identity_immutable): no migration to another host.
create function kernel_instances_host_class_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  cls text;
begin
  if new.instance_class not in ('personal', 'authoring') or new.host_id is null then
    return new;
  end if;
  select p.host_class into cls from public.runtime_host_pins p where p.host_id = new.host_id;
  if new.instance_class = 'authoring' and (cls is null or cls <> 'personal-nonprod') then
    raise exception 'instance-host-class' using errcode = '42501';
  end if;
  if new.instance_class = 'personal' and cls is not null and cls <> 'personal' then
    raise exception 'instance-host-class' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function kernel_instances_host_class_guard() from public;
create trigger kernel_instances_host_class_guard before insert or update of host_id, instance_class on kernel_instances
  for each row execute function kernel_instances_host_class_guard();

-- A host's class cannot change under instances of the other class (any status: retained data counts).
create function runtime_host_pins_class_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if exists (select 1 from public.kernel_instances i where i.host_id = new.host_id
             and i.instance_class in ('personal', 'authoring')
             and i.instance_class <> case new.host_class when 'personal-nonprod' then 'authoring' else 'personal' end) then
    raise exception 'instance-host-class' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function runtime_host_pins_class_guard() from public;
create trigger runtime_host_pins_class_guard before insert or update of host_class, host_id on runtime_host_pins
  for each row execute function runtime_host_pins_class_guard();

-- Host-level functions of 0023 count authoring instances too (they live on personal-nonprod hosts, pinned the same way).
create or replace function runtime_host_pin(p_host text, p_tenant uuid, p_class text, p_public_key text, p_key_id text, p_supervisor_instance text)
returns void
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  cur record;
begin
  if p_tenant is distinct from nullif(current_setting('app.tenant_id', true), '')::uuid then
    raise exception 'runtime_host_pin: tenant mismatch' using errcode = '42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('personal-host:' || p_host));
  select * into cur from public.runtime_host_pins where host_id = p_host for update;
  if found and cur.tenant_id <> p_tenant and cur.supervisor_instance = p_supervisor_instance then
    raise exception 'host-pinned-elsewhere' using errcode = '42501';
  end if;
  if found and cur.tenant_id <> p_tenant and exists (
      select 1 from public.kernel_instances i where i.host_id = p_host and i.instance_class in ('personal', 'authoring')
        and (i.status in ('starting', 'ready', 'draining') or i.data_retained)) then
    raise exception 'host-not-released' using errcode = '42501';
  end if;
  insert into public.runtime_host_pins (host_id, tenant_id, host_class, stamp_public_key, stamp_key_id, supervisor_instance)
    values (p_host, p_tenant, p_class, p_public_key, p_key_id, p_supervisor_instance)
  on conflict (host_id) do update set tenant_id = excluded.tenant_id, host_class = excluded.host_class,
    stamp_public_key = excluded.stamp_public_key, stamp_key_id = excluded.stamp_key_id,
    supervisor_instance = excluded.supervisor_instance, pinned_at = now();
  insert into public.audit_events (tenant_id, type, actor, target, payload) values (p_tenant, 'runtime.host-pinned', 'system', p_host,
    pg_catalog.jsonb_build_object('hostId', p_host, 'stampKeyId', p_key_id, 'supervisorInstance', p_supervisor_instance, 'hostClass', p_class)::text);
end
$$;

create or replace function personal_host_drop(p_host text, p_event text, p_expected_tenant uuid, p_expected_supervisor text, p_refuse_live boolean)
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
  if p_refuse_live and exists (select 1 from public.kernel_instances i where i.host_id = p_host and i.instance_class in ('personal', 'authoring')
      and i.status in ('starting', 'ready', 'draining')) then
    raise exception 'host-busy' using errcode = '40001';
  end if;
  with affected as (
    update public.kernel_instances set status = 'stopped', data_retained = false, updated_at = now()
    where host_id = p_host and instance_class in ('personal', 'authoring') and (status <> 'stopped' or data_retained)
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

create or replace function personal_capacity_overview()
returns table (host_id text, pinned_tenant uuid, supervisor_instance text, running integer, retained integer)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  with h as (
    select p.host_id from public.runtime_host_pins p
    union select i.host_id from public.kernel_instances i where i.instance_class in ('personal', 'authoring') and i.host_id is not null)
  select h.host_id, p.tenant_id, p.supervisor_instance,
    (select count(*) from public.kernel_instances i where i.host_id = h.host_id and i.instance_class in ('personal', 'authoring') and i.status in ('starting', 'ready', 'draining'))::integer,
    (select count(*) from public.kernel_instances i where i.host_id = h.host_id and i.instance_class in ('personal', 'authoring') and i.status = 'stopped' and i.data_retained)::integer
  from h left join public.runtime_host_pins p on p.host_id = h.host_id
$$;

-- ADR-0044 / ADR-0029: no executor session in a personal or authoring instance.
create or replace function kernel_credentials_executor_placement() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare cls text;
begin
  if new.parent_session_id is not null then
    select i.instance_class into cls from public.kernel_instances i where i.tenant_id = new.tenant_id and i.id = new.instance_id;
    if not found or cls in ('personal', 'authoring') then
      raise exception 'executor-in-personal-instance' using errcode = '42501';
    end if;
  end if;
  return new;
end
$$;

-- Running authoring instances of the caller's tenant (quota, spec 043 AC2): the tenant only from app.tenant_id.
create function authoring_instance_counts(p_member uuid)
returns table (member_running integer, tenant_running integer)
language plpgsql stable security invoker set search_path = pg_catalog, public, pg_temp
as $$
declare
  t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
begin
  if t is null then
    raise exception 'tenant context required' using errcode = '42501';
  end if;
  return query
    select count(*) filter (where i.member_id = p_member)::integer, count(*)::integer
    from public.kernel_instances i
    where i.tenant_id = t and i.instance_class = 'authoring' and i.status in ('starting', 'ready', 'draining');
end
$$;
revoke execute on function authoring_instance_counts(uuid) from public;
grant execute on function authoring_instance_counts(uuid) to guling_app;

-- ── 准备记录 ──────────────────────────────────────────────────────
alter table profile_preparations drop constraint profile_preparations_capability_policy_check;
alter table profile_preparations add constraint profile_preparations_capability_policy_check check (capability_policy in ('baseline', 'personal', 'personal-no-local-tools', 'authoring'));
alter table profile_preparations add column review_tainted boolean not null default false;
alter table profile_preparations add constraint profile_preparations_tainted_authoring check (not review_tainted or capability_policy = 'authoring');
comment on column profile_preparations.review_tainted is 'L1 加密:否 审核污染（规格 043 AC9 条件 3）：该代含审核试用项，或上一代被污染且两代之间没有重建；只由准备流水线按组合计算写入';
alter table profile_preparations drop constraint profile_preparations_failure_code_check;
alter table profile_preparations add constraint profile_preparations_failure_code_check check (failure_code in ('prepare-failed', 'verify-failed',
  'verify-timeout', 'row-mismatch', 'build-not-approved', 'not-traceable', 'reference-missing', 'timeout', 'workspace-op-failed',
  'quarantine-fallback-failed', 'mount-type-mismatch', 'plugin-set-unavailable', 'host-error', 'build-failed', 'build-closure-unverifiable',
  'authoring-build-unsupported', 'draft-row-rejected'));
alter table profile_preparations drop constraint profile_preparations_rebuild_reason_check;
alter table profile_preparations add constraint profile_preparations_rebuild_reason_check check (rebuild_reason in ('executable-left', 'verify-failed',
  'mount-type-mismatch', 'kernel-changed', 'archive-inadmissible', 'draft-row-rejected', 'member-reset', 'member-removed'));
comment on column profile_preparations.plugins is 'L1 加密:否 插件集：[{ sha256, name, version, executable, fixture?, origin?, trialId?, observedRows? }]（executable 为自上次重建起的粘滞值；fixture 只由流水线在开发形态下为夹具写入；origin 为 install / draft / review，缺省 install，规格 043；observedRows 只对草稿），≤ 64 项';
comment on column profile_preparations.rebuild_reason is 'L1 加密:否 重建原因：executable-left / verify-failed / mount-type-mismatch / kernel-changed / archive-inadmissible / draft-row-rejected / member-reset / member-removed';
comment on column profile_preparations.failure_code is 'L1 加密:否 失败原因码（不含输出原文；authoring-build-unsupported、draft-row-rejected 见规格 043）';

-- ── 会话类别（规格 043 AC1）────────────────────────────────────────
alter table sessions add column session_kind text not null default 'standard' check (session_kind in ('standard', 'authoring'));
comment on column sessions.session_kind is 'L1 加密:否 会话类别：standard / authoring（创作会话，只对本人可见；与实例类别双向一致，写入后不可修改）';
grant insert (session_kind) on sessions to guling_app;
grant select (session_kind) on sessions to guling_dataplane;

-- Both directions: an authoring session only on an authoring instance, and an authoring instance only hosts authoring sessions.
create function sessions_kind_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  cls text;
begin
  if tg_op = 'UPDATE' and new.session_kind is distinct from old.session_kind then
    raise exception 'session kind is immutable' using errcode = '42501';
  end if;
  if tg_op = 'UPDATE' and new.instance_id is not distinct from old.instance_id then
    return new;
  end if;
  select i.instance_class into cls from public.kernel_instances i where i.tenant_id = new.tenant_id and i.id = new.instance_id;
  if (new.session_kind = 'authoring') is distinct from (cls = 'authoring') then
    raise exception 'session-kind-mismatch' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function sessions_kind_guard() from public;
create trigger sessions_kind_guard before insert or update of session_kind, instance_id on sessions
  for each row execute function sessions_kind_guard();

-- ── 草稿、分块与试用集（规格 043 AC8、AC9；租户 RLS + 成员 GUC，纵深防御）────────
create table authoring_drafts (
  id uuid primary key,
  tenant_id uuid not null,
  member_id uuid not null,
  space_id uuid not null,
  instance_id text not null,
  purpose text not null check (purpose in ('trial', 'submit')),
  source_path text not null check (char_length(source_path) between 1 and 512),
  root_name text check (char_length(root_name) <= 214),
  root_version text check (char_length(root_version) <= 64),
  archive_sha256 bytea check (octet_length(archive_sha256) = 32),
  archive_bytes integer check (archive_bytes between 1 and 67108864),
  state text not null default 'packing' check (state in ('packing', 'scanning', 'ready', 'rejected', 'submitted', 'discarded')),
  codes text[] not null default '{}' check (cardinality(codes) <= 32),
  details text[] not null default '{}' check (cardinality(details) <= 200),
  findings jsonb not null default '[]' check (jsonb_typeof(findings) = 'array' and octet_length(findings::text) <= 1048576),
  packages jsonb check (packages is null or jsonb_typeof(packages) = 'array'),
  skills jsonb check (skills is null or jsonb_typeof(skills) = 'array'),
  hints jsonb check (hints is null or jsonb_typeof(hints) = 'array'),
  observed_rows jsonb check (observed_rows is null or jsonb_typeof(observed_rows) = 'object'),
  version_id uuid,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  decided_at timestamptz,
  unique (tenant_id, id),
  unique (tenant_id, member_id, id),
  foreign key (tenant_id, member_id) references members (tenant_id, id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, instance_id) references kernel_instances (tenant_id, id) on delete cascade,
  -- Rejected or failed drafts keep only the reason codes, placeholder findings and the hash (AC8 "被拒草稿最小化").
  check (state in ('ready', 'submitted') or (packages is null and skills is null and hints is null and observed_rows is null)),
  check (state not in ('ready', 'submitted') or (archive_sha256 is not null and archive_bytes is not null and packages is not null)),
  check ((state = 'rejected') = (cardinality(codes) > 0))
);
-- One kept trial draft per archive hash and member; a submission (purpose submit) may repeat the hash of a ready trial draft
-- (spec 043 AC10: the same bytes submitted after trying them).
create unique index authoring_drafts_member_sha on authoring_drafts (tenant_id, member_id, archive_sha256) where archive_sha256 is not null and state in ('ready', 'submitted') and purpose = 'trial';
create index authoring_drafts_instance on authoring_drafts (tenant_id, instance_id, created_at desc);
comment on column authoring_drafts.id is 'L1 加密:否 草稿标识';
comment on column authoring_drafts.tenant_id is 'L1 加密:否 所属租户';
comment on column authoring_drafts.member_id is 'L1 加密:否 作者（草稿只对作者本人可见）';
comment on column authoring_drafts.space_id is 'L1 加密:否 所在空间';
comment on column authoring_drafts.instance_id is 'L1 加密:否 打包时的创作实例';
comment on column authoring_drafts.purpose is 'L1 加密:否 trial（试用）/ submit（提交到市场）';
comment on column authoring_drafts.source_path is 'L2 加密:否 工作区相对路径（写入前经敏感数据检测，命中即为 <redacted>）';
comment on column authoring_drafts.root_name is 'L2 加密:否 根包名（写入前经敏感数据检测，命中即为占位）';
comment on column authoring_drafts.root_version is 'L2 加密:否 根包版本（写入前经敏感数据检测，命中即为占位）';
comment on column authoring_drafts.archive_sha256 is 'L1 加密:否 归档 SHA-256';
comment on column authoring_drafts.archive_bytes is 'L1 加密:否 归档字节数（≤ 64 MiB）';
comment on column authoring_drafts.state is 'L1 加密:否 packing / scanning / ready / rejected / submitted / discarded';
comment on column authoring_drafts.codes is 'L1 加密:否 拒绝原因码';
comment on column authoring_drafts.details is 'L2 加密:否 与原因码对应的名称或路径清单（≤ 200；写入前经敏感数据检测，命中即为占位；不含文件内容）';
comment on column authoring_drafts.findings is 'L1 加密:否 敏感数据命中（包序号、位置、规则、次数；路径命中为占位；不含命中文本）';
comment on column authoring_drafts.packages is 'L1 加密:否 包清单（同 market_versions.packages；只在 ready / submitted 时非空）';
comment on column authoring_drafts.skills is 'L1 加密:否 skill 清单（名、描述；只在 ready / submitted 时非空）';
comment on column authoring_drafts.hints is 'L1 加密:否 审核提示种类（只在 ready / submitted 时非空）';
comment on column authoring_drafts.observed_rows is 'L1 加密:否 观察到的行（按内核版本的行 id，非审核依据；只在 ready / submitted 时非空）';
comment on column authoring_drafts.version_id is 'L1 加密:否 提交成功时的租户市场版本';
comment on column authoring_drafts.created_at is 'L1 加密:否 建立时间';
comment on column authoring_drafts.last_used_at is 'L1 加密:否 最近使用时间（保留期清理）';
comment on column authoring_drafts.decided_at is 'L1 加密:否 判定时间';
alter table authoring_drafts enable row level security;
alter table authoring_drafts force row level security;
create policy tenant_member_isolation on authoring_drafts
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid and member_id = nullif(current_setting('app.member_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid and member_id = nullif(current_setting('app.member_id', true), '')::uuid);
grant select, insert, delete on authoring_drafts to guling_app;
grant update (root_name, root_version, archive_sha256, archive_bytes, state, codes, details, findings, packages, skills, hints, observed_rows, version_id, last_used_at, decided_at)
  on authoring_drafts to guling_app;

create table authoring_draft_chunks (
  tenant_id uuid not null,
  member_id uuid not null,
  draft_id uuid not null,
  seq smallint not null check (seq between 0 and 63),
  data bytea not null check (octet_length(data) between 1 and 1048576),
  primary key (tenant_id, draft_id, seq),
  foreign key (tenant_id, member_id, draft_id) references authoring_drafts (tenant_id, member_id, id) on delete cascade
);
comment on column authoring_draft_chunks.tenant_id is 'L1 加密:否 所属租户';
comment on column authoring_draft_chunks.member_id is 'L1 加密:否 作者';
comment on column authoring_draft_chunks.draft_id is 'L1 加密:否 所属草稿';
comment on column authoring_draft_chunks.seq is 'L1 加密:否 分块序号';
comment on column authoring_draft_chunks.data is 'L2 加密:否 草稿归档分块（插件代码；根包敏感数据扫描通过后才写入，与市场归档分块同一依据）';
alter table authoring_draft_chunks enable row level security;
alter table authoring_draft_chunks force row level security;
create policy tenant_member_isolation on authoring_draft_chunks
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid and member_id = nullif(current_setting('app.member_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid and member_id = nullif(current_setting('app.member_id', true), '')::uuid);
grant select, insert, delete on authoring_draft_chunks to guling_app;

-- Unscanned bytes never reach the database: a chunk only for a draft that is ready / submitted (same transaction as the
-- verdict); chunks are immutable.
create function authoring_draft_chunks_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'draft chunks are immutable' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.authoring_drafts d where d.tenant_id = new.tenant_id and d.id = new.draft_id
                 and d.member_id = new.member_id and d.state in ('ready', 'submitted')) then
    raise exception 'draft-not-ready' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function authoring_draft_chunks_guard() from public;
create trigger authoring_draft_chunks_guard before insert or update on authoring_draft_chunks
  for each row execute function authoring_draft_chunks_guard();

-- Drafts that leave ready / submitted lose their bytes in the same statement's transaction.
create function authoring_drafts_state_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.id <> old.id or new.tenant_id <> old.tenant_id or new.member_id <> old.member_id or new.instance_id <> old.instance_id
     or new.space_id <> old.space_id or new.source_path <> old.source_path or new.purpose <> old.purpose then
    raise exception 'draft identity is immutable' using errcode = '42501';
  end if;
  if old.state in ('ready', 'submitted') and new.archive_sha256 is distinct from old.archive_sha256 then
    raise exception 'draft archive is immutable' using errcode = '42501';
  end if;
  if old.state in ('rejected', 'discarded') and new.state <> old.state then
    raise exception 'state-conflict' using errcode = 'P0001';
  end if;
  if new.state not in ('ready', 'submitted') and old.state in ('ready', 'submitted') then
    delete from public.authoring_draft_chunks c where c.tenant_id = old.tenant_id and c.draft_id = old.id;
  end if;
  return new;
end
$$;
revoke execute on function authoring_drafts_state_guard() from public;
create trigger authoring_drafts_state_guard before update on authoring_drafts
  for each row execute function authoring_drafts_state_guard();

create table authoring_trials (
  id uuid primary key,
  tenant_id uuid not null,
  member_id uuid not null,
  space_id uuid not null,
  instance_id text not null,
  origin text not null check (origin in ('draft', 'review')),
  draft_id uuid,
  version_id uuid,
  root_name text not null check (char_length(root_name) between 1 and 214),
  archive_sha256 bytea not null check (octet_length(archive_sha256) = 32),
  created_at timestamptz not null default now(),
  unique (tenant_id, instance_id, root_name),
  foreign key (tenant_id, member_id) references members (tenant_id, id),
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, instance_id) references kernel_instances (tenant_id, id) on delete cascade,
  foreign key (tenant_id, member_id, draft_id) references authoring_drafts (tenant_id, member_id, id) on delete cascade,
  foreign key (tenant_id, version_id) references market_versions (tenant_id, id),
  check ((origin = 'draft') = (draft_id is not null and version_id is null)),
  check ((origin = 'review') = (version_id is not null and draft_id is null))
);
comment on column authoring_trials.id is 'L1 加密:否 试用项标识';
comment on column authoring_trials.tenant_id is 'L1 加密:否 所属租户';
comment on column authoring_trials.member_id is 'L1 加密:否 创作实例所属成员';
comment on column authoring_trials.space_id is 'L1 加密:否 所在空间';
comment on column authoring_trials.instance_id is 'L1 加密:否 创作实例（删除实例级联删除试用项）';
comment on column authoring_trials.origin is 'L1 加密:否 draft（本人草稿）/ review（作为审核人试用的待审版本）';
comment on column authoring_trials.draft_id is 'L1 加密:否 草稿（origin = draft）';
comment on column authoring_trials.version_id is 'L1 加密:否 待审的租户市场版本（origin = review）';
comment on column authoring_trials.root_name is 'L1 加密:否 根包名（同一根包名在试用集中至多一项）';
comment on column authoring_trials.archive_sha256 is 'L1 加密:否 归档 SHA-256';
comment on column authoring_trials.created_at is 'L1 加密:否 加入时间';
alter table authoring_trials enable row level security;
alter table authoring_trials force row level security;
create policy tenant_member_isolation on authoring_trials
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid and member_id = nullif(current_setting('app.member_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid and member_id = nullif(current_setting('app.member_id', true), '')::uuid);
grant select, insert, delete on authoring_trials to guling_app;

-- ── 条目作者与版本来源（规格 043 AC10）──────────────────────────────
alter table market_entries add column author_member_id uuid;
alter table market_entries add constraint market_entries_author_fk foreign key (tenant_id, author_member_id) references members (tenant_id, id);
comment on column market_entries.author_member_id is 'L1 加密:否 对话创作的作者（只在创作提交的成员事务中写入，之后不可修改；作者只能向本人创作的条目提交新版本）';
grant insert (author_member_id) on market_entries to guling_app;

-- Not null iff it equals the member of the transaction's member context (only the authored-submission transaction sets it).
create function market_entries_author_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' then
    if new.author_member_id is distinct from old.author_member_id then
      raise exception 'entry author is immutable' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.author_member_id is not null
     and new.author_member_id is distinct from nullif(pg_catalog.current_setting('app.member_id', true), '')::uuid then
    raise exception 'entry-author-invalid' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function market_entries_author_guard() from public;
create trigger market_entries_author_guard before insert or update on market_entries
  for each row execute function market_entries_author_guard();

alter table market_versions add column origin text not null default 'upload' check (origin in ('upload', 'authoring'));
alter table market_versions add column source_draft_id uuid;
comment on column market_versions.origin is 'L1 加密:否 来源：upload（上传 / 导入）/ authoring（对话创作提交，规格 043）';
comment on column market_versions.source_draft_id is 'L1 加密:否 创作提交时的草稿（只作追溯；草稿删除后保留标识）';
-- 迁移 0026 起 guling_app 对 market_versions 只有列级 select：新列须单独授予。
grant select (origin, source_draft_id), insert (origin, source_draft_id) on market_versions to guling_app;

-- An authored version's submitter is its entry's author, and the entry has one; upload versions carry no draft.
create function market_versions_origin_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' then
    if new.origin is distinct from old.origin or new.source_draft_id is distinct from old.source_draft_id then
      raise exception 'version origin is immutable' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.origin = 'authoring' then
    if new.source_draft_id is null or not exists (select 1 from public.market_entries e where e.tenant_id = new.tenant_id and e.id = new.entry_id
                   and e.author_member_id = new.submitted_by) then
      raise exception 'entry-owned-by-other' using errcode = '42501';
    end if;
  elsif new.source_draft_id is not null then
    raise exception 'version origin invalid' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function market_versions_origin_guard() from public;
create trigger market_versions_origin_guard before insert or update of origin, source_draft_id on market_versions
  for each row execute function market_versions_origin_guard();

-- ── 审核人指派：作者分支与兜底（规格 043 AC10，替换 0025）──────────────
create or replace function market_assign_reviewer(p_actor uuid, p_version uuid, p_reviewer uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t uuid := public.market_app_tenant();
  v record;
  v_reviewer uuid := p_reviewer;
  v_fallback boolean;
begin
  select * into v from public.market_versions mv where mv.tenant_id = t and mv.id = p_version
    and mv.state in ('checking', 'needs-decision', 'pending-review');
  if not found then
    raise exception 'version-not-found' using errcode = 'P0001';
  end if;
  if not public.market_is_tenant_admin(t, p_actor) then
    -- The author of an authored version may assign once, while it has no reviewer.
    if not (v.origin = 'authoring' and v.submitted_by = p_actor and v.reviewer_id is null
            and exists (select 1 from public.members m where m.tenant_id = t and m.id = p_actor and m.status = 'active')) then
      raise exception 'market-forbidden' using errcode = '42501';
    end if;
    -- Security review M1: an author picks only a non-author tenant admin, or the opaque fallback (null); never a raw
    -- platform admin id.
    if not (p_reviewer is null or public.market_is_tenant_admin(t, p_reviewer)) then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
  end if;
  if v.origin = 'authoring' and p_reviewer is not null and p_reviewer = v.submitted_by then
    raise exception 'reviewer-invalid' using errcode = 'P0001';
  end if;
  if v_reviewer is null then
    -- Fallback (spec 041 AC12): only when the tenant has no active tenant admin other than the submitter; an active platform
    -- admin who is not the submitter, the one with the fewest open fallback reviews first.
    if exists (select 1 from public.members m where m.tenant_id = t and m.id <> v.submitted_by and m.status = 'active'
               and 'tenant_admin' = any(m.tenant_roles)) then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
    select m.id into v_reviewer from public.members m join public.tenants tt on tt.id = m.tenant_id
      where m.platform_admin and m.status = 'active' and tt.status = 'active' and m.id <> v.submitted_by
      order by (select count(*) from public.market_versions x where x.reviewer_id = m.id and x.fallback_review and x.state = 'pending-review'), m.id
      limit 1;
    if v_reviewer is null then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
  end if;
  if public.market_is_tenant_admin(t, v_reviewer) then
    v_fallback := false;
  elsif public.market_is_platform_admin(v_reviewer) then
    v_fallback := true;
  else
    raise exception 'reviewer-invalid' using errcode = 'P0001';
  end if;
  update public.market_versions set reviewer_id = v_reviewer, fallback_review = v_fallback where tenant_id = t and id = p_version;
  return v_fallback;
end
$$;

-- ── 可见性：作者视图、审核试用与创作实例的准备视图 ───────────────────
-- Package-source context: the tenant comes from the caller's instance or version row, never from a GUC.
create function review_trial_admissible_internal(p_tenant uuid, p_member uuid, p_version uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from public.market_versions v join public.tenants t on t.id = v.tenant_id
                 join public.members m on m.tenant_id = v.tenant_id and m.id = p_member
                 where v.tenant_id = p_tenant and v.id = p_version and v.state = 'pending-review' and v.reviewer_id = p_member
                   and not v.fallback_review and t.status = 'active' and m.status = 'active'
                   and not public.market_sha_revoked(p_tenant, v.archive_sha256))
$$;
revoke execute on function review_trial_admissible_internal(uuid, uuid, uuid) from public;

create function market_review_trial_admissible(p_member uuid, p_version uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.review_trial_admissible_internal(public.market_app_tenant(), p_member, p_version) $$;
revoke execute on function market_review_trial_admissible(uuid, uuid) from public;
grant execute on function market_review_trial_admissible(uuid, uuid) to guling_app;

-- The author view (REQ-EGR-005 item 1): published / withdrawn visible archives ∪ the member's own pending-review archives.
create function author_archive_visible(p_tenant uuid, p_member uuid, p_sha bytea) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select coalesce((select t.status = 'active' from public.tenants t where t.id = p_tenant), false)
     and exists (select 1 from public.members m where m.tenant_id = p_tenant and m.id = p_member and m.status = 'active')
     and not public.market_sha_revoked(p_tenant, p_sha)
     and (public.market_archive_visible(p_tenant, p_sha)
          or exists (select 1 from public.market_versions v where v.tenant_id = p_tenant and v.archive_sha256 = p_sha
                     and v.submitted_by = p_member and v.state = 'pending-review'))
$$;
revoke execute on function author_archive_visible(uuid, uuid, bytea) from public;

-- An archive of an authoring instance's current trial rows: the member's own ready draft, or a review item still admissible.
create function authoring_trial_admissible(p_tenant uuid, p_instance text, p_sha bytea) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select not public.market_sha_revoked(p_tenant, p_sha) and exists (
    select 1 from public.authoring_trials tr
    join public.kernel_instances i on i.tenant_id = tr.tenant_id and i.id = tr.instance_id and i.instance_class = 'authoring' and i.member_id = tr.member_id
    where tr.tenant_id = p_tenant and tr.instance_id = p_instance and tr.archive_sha256 = p_sha
      and ((tr.origin = 'draft' and exists (select 1 from public.authoring_drafts d where d.tenant_id = tr.tenant_id and d.id = tr.draft_id
                                            and d.member_id = i.member_id and d.state in ('ready', 'submitted') and d.archive_sha256 = p_sha))
           or (tr.origin = 'review' and public.review_trial_admissible_internal(i.tenant_id, i.member_id, tr.version_id)
               and exists (select 1 from public.market_versions v where v.tenant_id = tr.tenant_id and v.id = tr.version_id and v.archive_sha256 = p_sha))))
$$;
revoke execute on function authoring_trial_admissible(uuid, text, bytea) from public;

-- Trial rows: the instance is the member's authoring instance; a draft row needs the member's own ready draft, a review row
-- an admissible review (assigned, non-fallback, pending-review).
create function authoring_trials_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not exists (select 1 from public.kernel_instances i where i.tenant_id = new.tenant_id and i.id = new.instance_id
                 and i.instance_class = 'authoring' and i.member_id = new.member_id and i.space_id = new.space_id) then
    raise exception 'trial-instance-invalid' using errcode = '42501';
  end if;
  if new.origin = 'draft' and not exists (select 1 from public.authoring_drafts d where d.tenant_id = new.tenant_id and d.id = new.draft_id
                 and d.member_id = new.member_id and d.state in ('ready', 'submitted') and d.archive_sha256 = new.archive_sha256) then
    raise exception 'trial-draft-invalid' using errcode = '42501';
  end if;
  if new.origin = 'review' and not (public.review_trial_admissible_internal(new.tenant_id, new.member_id, new.version_id)
       and exists (select 1 from public.market_versions v where v.tenant_id = new.tenant_id and v.id = new.version_id and v.archive_sha256 = new.archive_sha256)) then
    raise exception 'review-trial-forbidden' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function authoring_trials_guard() from public;
create trigger authoring_trials_guard before insert or update on authoring_trials
  for each row execute function authoring_trials_guard();

-- Preparation view of personal and authoring instances (replaces 0024): the class accepts authoring as well.
create or replace function auth_pkg_instance(p_instance_id text, p_host text, p_generation integer)
returns table (tenant_id uuid, view text[], started_at timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select i.tenant_id,
         coalesce((select array_agg(distinct e->>'sha256' order by e->>'sha256') from jsonb_array_elements(pp.plugins) e), '{}'::text[]),
         pp.started_at
  from public.kernel_instances i
  join public.tenants t on t.id = i.tenant_id
  join public.runtime_host_pins h on h.host_id = i.host_id and h.tenant_id = i.tenant_id
    and h.host_class = case i.instance_class when 'authoring' then 'personal-nonprod' else 'personal' end
  join lateral (
    select p.plugins, p.started_at from public.profile_preparations p
    where p.tenant_id = i.tenant_id and p.instance_id = i.id and p.generation = p_generation and p.outcome = 'preparing'
      and p.started_at > pg_catalog.now() - interval '600 seconds'
    order by p.attempt desc limit 1) pp on true
  where i.id = p_instance_id and i.host_id = p_host and i.instance_class in ('personal', 'authoring') and t.status = 'active'
$$;

-- Visibility of one archive in an instance's preparation view: personal = market visibility; authoring = market visibility or
-- one of the instance's current trial rows (spec 043 AC5).
create function pkgsrc_instance_archive_visible(p_tenant uuid, p_instance text, p_sha bytea) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select public.market_archive_visible(p_tenant, p_sha)
      or (exists (select 1 from public.kernel_instances i where i.tenant_id = p_tenant and i.id = p_instance and i.instance_class = 'authoring')
          and public.authoring_trial_admissible(p_tenant, p_instance, p_sha))
$$;
revoke execute on function pkgsrc_instance_archive_visible(uuid, text, bytea) from public;

create or replace function pkgsrc_archive_index(p_instance_id text, p_host text, p_generation integer, p_sha text)
returns table (tenant_id uuid, visible boolean, packages jsonb, archive_bytes integer)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v_tenant uuid;
  v_view text[];
  v_sha bytea;
  v_packages jsonb;
  v_bytes integer;
  v_visible boolean;
begin
  if p_sha is null or p_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'archive hash must be 64 lowercase hex digits' using errcode = '22023';
  end if;
  select a.tenant_id, a.view into v_tenant, v_view from public.auth_pkg_instance(p_instance_id, p_host, p_generation) a;
  if v_tenant is null or not (p_sha = any(v_view)) then
    return;
  end if;
  v_sha := pg_catalog.decode(p_sha, 'hex');
  select v.packages, v.archive_bytes into v_packages, v_bytes from public.market_versions v
    where v.tenant_id = v_tenant and v.archive_sha256 = v_sha and v.packages is not null;
  if v_packages is null then
    select v.packages, v.archive_bytes into v_packages, v_bytes from public.platform_plugin_versions v
      where v.archive_sha256 = v_sha and v.packages is not null;
  end if;
  if v_packages is null then
    -- A draft of one of the instance's current trial rows (its member's own ready draft).
    select d.packages, d.archive_bytes into v_packages, v_bytes from public.authoring_drafts d
      join public.authoring_trials tr on tr.tenant_id = d.tenant_id and tr.draft_id = d.id and tr.instance_id = p_instance_id
      where d.tenant_id = v_tenant and d.archive_sha256 = v_sha and d.state in ('ready', 'submitted') and d.packages is not null
      limit 1;
  end if;
  if v_packages is null then
    return;
  end if;
  v_visible := public.pkgsrc_instance_archive_visible(v_tenant, p_instance_id, v_sha);
  return query select v_tenant, v_visible, case when v_visible then v_packages end, case when v_visible then v_bytes end;
end
$$;

create or replace function pkgsrc_archive_chunk(p_instance_id text, p_host text, p_generation integer, p_sha text, p_seq integer)
returns table (tenant_id uuid, data bytea)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v_tenant uuid;
  v_view text[];
  v_sha bytea;
  v_data bytea;
begin
  if p_sha is null or p_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'archive hash must be 64 lowercase hex digits' using errcode = '22023';
  end if;
  select a.tenant_id, a.view into v_tenant, v_view from public.auth_pkg_instance(p_instance_id, p_host, p_generation) a;
  if v_tenant is null or not (p_sha = any(v_view)) then
    return;
  end if;
  v_sha := pg_catalog.decode(p_sha, 'hex');
  if not public.pkgsrc_instance_archive_visible(v_tenant, p_instance_id, v_sha) then
    return;
  end if;
  select c.data into v_data from public.market_archive_chunks c where c.tenant_id = v_tenant and c.archive_sha256 = v_sha and c.seq = p_seq;
  if v_data is null then
    select c.data into v_data from public.platform_archive_chunks c where c.archive_sha256 = v_sha and c.seq = p_seq;
  end if;
  if v_data is null then
    select c.data into v_data from public.authoring_draft_chunks c
      join public.authoring_drafts d on d.tenant_id = c.tenant_id and d.id = c.draft_id and d.member_id = c.member_id
      join public.authoring_trials tr on tr.tenant_id = d.tenant_id and tr.draft_id = d.id and tr.instance_id = p_instance_id
      where c.tenant_id = v_tenant and d.archive_sha256 = v_sha and c.seq = p_seq
      limit 1;
  end if;
  if v_data is not null then
    return query select v_tenant, v_data;
  end if;
end
$$;

-- The author view's authorisation (vk = author): an authoring instance on exactly this host, the host pinned to the instance's
-- active tenant with class personal-nonprod, the member still active and a member of the instance's space.
create function auth_pkg_author(p_instance_id text, p_host text)
returns table (tenant_id uuid, member_id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select i.tenant_id, i.member_id
  from public.kernel_instances i
  join public.tenants t on t.id = i.tenant_id
  join public.runtime_host_pins h on h.host_id = i.host_id and h.tenant_id = i.tenant_id and h.host_class = 'personal-nonprod'
  join public.members m on m.tenant_id = i.tenant_id and m.id = i.member_id
  where i.id = p_instance_id and i.host_id = p_host and i.instance_class = 'authoring' and t.status = 'active' and m.status = 'active'
    and i.status in ('starting', 'ready', 'draining')
    and exists (select 1 from public.space_members sm where sm.tenant_id = i.tenant_id and sm.space_id = i.space_id and sm.member_id = i.member_id)
$$;
revoke execute on function auth_pkg_author(text, text) from public;
grant execute on function auth_pkg_author(text, text) to guling_pkgsrc;

-- Every package of the given name in the author view: the archive hash, the archive's package entry (offset, length,
-- integrity, dependency specifiers) and the archive size. Only author_archive_visible archives.
create function pkgsrc_author_versions(p_instance_id text, p_host text, p_name text)
returns table (tenant_id uuid, sha256 text, package jsonb)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v_tenant uuid;
  v_member uuid;
begin
  if p_name is null or length(p_name) > 214 or p_name !~ '^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$' then
    raise exception 'package name invalid' using errcode = '22023';
  end if;
  select a.tenant_id, a.member_id into v_tenant, v_member from public.auth_pkg_author(p_instance_id, p_host) a;
  if v_tenant is null then
    return;
  end if;
  return query
    select v_tenant, pg_catalog.encode(x.sha, 'hex'), x.pkg from (
      select v.archive_sha256 sha, e pkg from public.market_versions v, jsonb_array_elements(v.packages) e
        where v.tenant_id = v_tenant and v.packages is not null and e->>'name' = p_name
      union all
      select v.archive_sha256, e from public.platform_plugin_versions v, jsonb_array_elements(v.packages) e
        where v.packages is not null and e->>'name' = p_name) x
    where public.author_archive_visible(v_tenant, v_member, x.sha)
    order by 2;
end
$$;
revoke execute on function pkgsrc_author_versions(text, text, text) from public;
grant execute on function pkgsrc_author_versions(text, text, text) to guling_pkgsrc;

create function pkgsrc_author_chunk(p_instance_id text, p_host text, p_sha text, p_seq integer)
returns table (tenant_id uuid, data bytea)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v_tenant uuid;
  v_member uuid;
  v_sha bytea;
  v_data bytea;
begin
  if p_sha is null or p_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'archive hash must be 64 lowercase hex digits' using errcode = '22023';
  end if;
  select a.tenant_id, a.member_id into v_tenant, v_member from public.auth_pkg_author(p_instance_id, p_host) a;
  if v_tenant is null then
    return;
  end if;
  v_sha := pg_catalog.decode(p_sha, 'hex');
  if not public.author_archive_visible(v_tenant, v_member, v_sha) then
    return;
  end if;
  select c.data into v_data from public.market_archive_chunks c where c.tenant_id = v_tenant and c.archive_sha256 = v_sha and c.seq = p_seq;
  if v_data is null then
    select c.data into v_data from public.platform_archive_chunks c where c.archive_sha256 = v_sha and c.seq = p_seq;
  end if;
  if v_data is not null then
    return query select v_tenant, v_data;
  end if;
end
$$;
revoke execute on function pkgsrc_author_chunk(text, text, text, integer) from public;
grant execute on function pkgsrc_author_chunk(text, text, text, integer) to guling_pkgsrc;

-- Before every start (replaces 0025): an authoring instance's archives may also be its current trial rows.
create or replace function market_generation_admissible(p_instance_id text, p_generation integer) returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t uuid := public.market_app_tenant();
  v_plugins jsonb;
  e jsonb;
  v_sha bytea;
  v_authoring boolean;
begin
  select p.plugins into v_plugins from public.profile_preparations p
    where p.tenant_id = t and p.instance_id = p_instance_id and p.generation = p_generation and p.outcome = 'ok'
    order by p.attempt desc limit 1;
  if v_plugins is null then
    return false;
  end if;
  v_authoring := exists (select 1 from public.kernel_instances i where i.tenant_id = t and i.id = p_instance_id and i.instance_class = 'authoring');
  for e in select * from jsonb_array_elements(v_plugins) loop
    if coalesce(e->>'sha256', '') !~ '^[0-9a-f]{64}$' then
      return false;
    end if;
    v_sha := pg_catalog.decode(e->>'sha256', 'hex');
    if public.market_sha_revoked(t, v_sha) then
      return false;
    end if;
    if not (coalesce(jsonb_typeof(e->'fixture') = 'boolean' and (e->>'fixture')::boolean, false)
            and not exists (select 1 from public.market_versions mv where mv.tenant_id = t and mv.archive_sha256 = v_sha)
            and not exists (select 1 from public.platform_plugin_versions pv where pv.archive_sha256 = v_sha)
            and not exists (select 1 from public.authoring_trials tr where tr.tenant_id = t and tr.archive_sha256 = v_sha))
       and not public.market_archive_visible(t, v_sha)
       and not (v_authoring and public.authoring_trial_admissible(t, p_instance_id, v_sha)) then
      return false;
    end if;
  end loop;
  return true;
end
$$;

-- System (revocation.ts only): running personal and authoring instances whose mounted generation or ongoing preparation holds
-- the archive (replaces 0025: a revocation stops authoring instances too).
create or replace function instances_with_archive(p_sha bytea, p_tenant uuid) returns table (tenant_id uuid, instance_id text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select i.tenant_id, i.id from public.kernel_instances i
  where i.instance_class in ('personal', 'authoring') and i.status in ('starting', 'ready', 'draining')
    and (p_tenant is null or i.tenant_id = p_tenant)
    and exists (select 1 from public.profile_preparations p, jsonb_array_elements(p.plugins) e
                where p.tenant_id = i.tenant_id and p.instance_id = i.id and e->>'sha256' = pg_catalog.encode(p_sha, 'hex')
                  and ((p.generation = i.profile_generation and p.outcome = 'ok') or p.outcome = 'preparing'))
$$;

-- ── 草稿判定的输入（规格 043 AC8）──────────────────────────────────
-- For each given triple (a packed draft's dependency packages): whether an archive of the member's author view holds it
-- (`in_view`, traceability), and whether its findings were already decided at intake (`accepted`: a published / withdrawn
-- visible archive, or the member's own pending-review archive without an open package decision request). Tenant only from
-- app.tenant_id; returns triples and flags only.
create function authoring_dependency_triples(p_member uuid, p_triples jsonb)
returns table (name text, version text, integrity text, in_view boolean, accepted boolean)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t uuid := public.market_app_tenant();
begin
  if jsonb_typeof(p_triples) <> 'array' or jsonb_array_length(p_triples) > 2000 then
    raise exception 'triples invalid' using errcode = '22023';
  end if;
  return query
    with q as (select x->>'name' n, x->>'version' v, x->>'integrity' i from jsonb_array_elements(p_triples) x),
    a as (
      select mv.archive_sha256 sha, mv.packages, mv.state, mv.submitted_by from public.market_versions mv where mv.tenant_id = t and mv.packages is not null
      union all
      select pv.archive_sha256, pv.packages, pv.state, null::uuid from public.platform_plugin_versions pv where pv.packages is not null)
    select q.n, q.v, q.i,
      exists (select 1 from a, jsonb_array_elements(a.packages) e where e->>'name' = q.n and e->>'version' = q.v and e->>'integrity' = q.i
              and public.author_archive_visible(t, p_member, a.sha)),
      exists (select 1 from a, jsonb_array_elements(a.packages) e where e->>'name' = q.n and e->>'version' = q.v and e->>'integrity' = q.i
              and ((a.state in ('published', 'withdrawn') and public.market_archive_visible(t, a.sha))
                   or (a.state = 'pending-review' and a.submitted_by = p_member and not public.market_sha_revoked(t, a.sha)
                       and not exists (select 1 from public.plugin_package_requests r where r.name = q.n and r.version = q.v and r.integrity = q.i
                                       and not exists (select 1 from public.plugin_package_decisions d where d.kind = r.kind and d.name = r.name
                                                       and d.version = r.version and d.integrity = r.integrity and d.revoked_at is null)))))
    from q;
end
$$;
revoke execute on function authoring_dependency_triples(uuid, jsonb) from public;
grant execute on function authoring_dependency_triples(uuid, jsonb) to guling_app;

-- Root names a draft may not take: those (lower case) of platform market entries. Returns only the matching given names.
create function authoring_reserved_names(p_names text[]) returns setof text
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select n from unnest(p_names) n
  where cardinality(p_names) <= 256
    and exists (select 1 from public.platform_plugin_entries e where lower(e.package_name) = lower(n))
$$;
revoke execute on function authoring_reserved_names(text[]) from public;
grant execute on function authoring_reserved_names(text[]) to guling_app;

-- ── 对账与清理（系统任务，只由 authoring-service.ts 调用；docs-gate 锁定）─────────
-- Metadata and ids only (never chunk contents) across members and tenants.
create function authoring_system_drafts(p_stale_before timestamptz)
returns table (tenant_id uuid, member_id uuid, space_id uuid, instance_id text, draft_id uuid, state text, archive_sha256 bytea,
               created_at timestamptz, last_used_at timestamptz, decided_at timestamptz, in_trial boolean, member_in_space boolean)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select d.tenant_id, d.member_id, d.space_id, d.instance_id, d.id, d.state, d.archive_sha256, d.created_at, d.last_used_at, d.decided_at,
         exists (select 1 from public.authoring_trials tr where tr.tenant_id = d.tenant_id and tr.draft_id = d.id),
         exists (select 1 from public.space_members sm join public.members m on m.tenant_id = sm.tenant_id and m.id = sm.member_id
                 join public.tenants t on t.id = sm.tenant_id
                 where sm.tenant_id = d.tenant_id and sm.space_id = d.space_id and sm.member_id = d.member_id and m.status = 'active' and t.status = 'active')
  from public.authoring_drafts d
  where p_stale_before is null or d.last_used_at < p_stale_before or d.state in ('packing', 'scanning', 'rejected', 'discarded')
  order by d.created_at
  limit 5000
$$;
revoke execute on function authoring_system_drafts(timestamptz) from public;
grant execute on function authoring_system_drafts(timestamptz) to guling_app;

-- Corrections only: delete a draft (cascades chunks and trial rows), mark an in-flight draft rejected with one reason code,
-- delete one trial row. Returns whether a row changed.
create function authoring_system_cleanup(p_action text, p_tenant uuid, p_id uuid, p_code text) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  n integer;
begin
  if p_action = 'delete-draft' then
    delete from public.authoring_drafts where tenant_id = p_tenant and id = p_id;
  elsif p_action = 'reject-draft' then
    if p_code is null or p_code not in ('pack-interrupted', 'pack-timeout') then
      raise exception 'cleanup code invalid' using errcode = '22023';
    end if;
    update public.authoring_drafts set state = 'rejected', codes = array[p_code], details = '{}', packages = null, skills = null, hints = null,
      observed_rows = null, decided_at = now() where tenant_id = p_tenant and id = p_id and state in ('packing', 'scanning');
  elsif p_action = 'delete-trial' then
    delete from public.authoring_trials where tenant_id = p_tenant and id = p_id;
  elsif p_action = 'orphan-chunks' then
    -- AC12 reconciliation / security review L3: chunks nothing may read any more — a finished submission's draft
    -- (purpose submit, submitted) or a draft that is not ready / submitted. Every tenant; ids are ignored.
    delete from public.authoring_draft_chunks c using public.authoring_drafts d
     where d.tenant_id = c.tenant_id and d.id = c.draft_id
       and ((d.purpose = 'submit' and d.state = 'submitted') or d.state not in ('ready', 'submitted'));
  else
    raise exception 'cleanup action invalid' using errcode = '22023';
  end if;
  get diagnostics n = row_count;
  return n > 0;
end
$$;
revoke execute on function authoring_system_cleanup(text, uuid, uuid, text) from public;
grant execute on function authoring_system_cleanup(text, uuid, uuid, text) to guling_app;

-- Trial rows with their admissibility (reconciliation): metadata only.
create function authoring_system_trials()
returns table (tenant_id uuid, member_id uuid, instance_id text, trial_id uuid, origin text, admissible boolean)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select tr.tenant_id, tr.member_id, tr.instance_id, tr.id, tr.origin, public.authoring_trial_admissible(tr.tenant_id, tr.instance_id, tr.archive_sha256)
  from public.authoring_trials tr order by tr.created_at limit 5000
$$;
revoke execute on function authoring_system_trials() from public;
grant execute on function authoring_system_trials() to guling_app;

-- ── 工具总线：上下文加入会话类别（规格 043 AC4：数据平面按实例类别施加创作规则，会话类别不一致即拒绝）──
drop function auth_tool_context(text);
create function auth_tool_context(p_credential_hash text)
returns table (
  tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid, purpose text,
  space_roles text[], config jsonb, regular_member boolean, grant_id uuid,
  break_glass_id uuid, break_glass_minutes integer, break_glass_elapsed_s double precision,
  preset_kind text, preset_tools text[], instance_trial boolean, preset_author boolean,
  plugin_drafts jsonb,
  instance_class text, host_id text, domain_only boolean, turn_active boolean, executable_since_rebuild boolean,
  session_kind text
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
         ki.executable_since_rebuild,
         ss.session_kind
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
