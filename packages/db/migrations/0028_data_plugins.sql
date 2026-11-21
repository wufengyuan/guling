-- 0028：数据插件与数据网关（规格 044，步骤 9.6，ADR-0046）。
-- 条目类别 data（创建后不可修改）、版本的数据声明与按内核版本的 MCP 定义（mcp_servers 由数组改为对象）、平台允许清单与运行器固定（平台表，
-- 只经定义者函数）、数据源、凭据引用归属、绑定、按安装的工具确认与目录代号、角色上限与收窄、运行时状态、会话数据挂载；
-- 数据网关的定义者函数（auth_data_mount、data_tool_catalog）、证据与对账函数；auth_tool_context / auth_model_instance 加内核版本与组合杂凑
-- （以 0027 / 0024 的最新定义为起点）。全部新表启用并强制 RLS；平台表不授予任何应用角色表权限。全部数据为合成或运维数据，无患者信息。

-- ── 条目类别 data（创建后不可修改）────────────────────────────────
alter table market_entries drop constraint market_entries_kind_check;
alter table market_entries add constraint market_entries_kind_check check (kind in ('dsh', 'data'));
alter table platform_plugin_entries drop constraint platform_plugin_entries_kind_check;
alter table platform_plugin_entries add constraint platform_plugin_entries_kind_check check (kind in ('dsh', 'data'));
comment on column market_entries.kind is 'L1 加密:否 条目类别：dsh / data（数据插件，规格 044）；创建后不可修改';
comment on column platform_plugin_entries.kind is 'L1 加密:否 条目类别：dsh / data（数据插件，规格 044）；创建后不可修改';

create function market_entry_kind_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.kind is distinct from old.kind then
    raise exception 'entry kind is immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke execute on function market_entry_kind_immutable() from public;
create trigger market_entry_kind_immutable before update of kind on market_entries for each row execute function market_entry_kind_immutable();
create trigger market_entry_kind_immutable before update of kind on platform_plugin_entries for each row execute function market_entry_kind_immutable();

-- ── 版本：数据声明、接受的内核版本、按内核版本的 MCP 定义 ─────────────────
alter table market_versions add column data_declaration jsonb
  check (data_declaration is null or (jsonb_typeof(data_declaration) = 'object' and octet_length(data_declaration::text) <= 65536));
alter table market_versions add column data_admitted_kernels text[] check (data_admitted_kernels is null or cardinality(data_admitted_kernels) <= 16);
alter table platform_plugin_versions add column data_declaration jsonb
  check (data_declaration is null or (jsonb_typeof(data_declaration) = 'object' and octet_length(data_declaration::text) <= 65536));
alter table platform_plugin_versions add column data_admitted_kernels text[] check (data_admitted_kernels is null or cardinality(data_admitted_kernels) <= 16);
comment on column market_versions.data_declaration is 'L1 加密:否 规范化后的数据声明 guling-data.json（只在 data 条目；≤ 64 KiB；写入后不可修改）';
comment on column market_versions.data_admitted_kernels is 'L1 加密:否 decideDataIntake 接受的内核版本（只在 data 条目）';
comment on column platform_plugin_versions.data_declaration is 'L1 加密:否 规范化后的数据声明 guling-data.json（只在 data 条目；≤ 64 KiB；写入后不可修改）';
comment on column platform_plugin_versions.data_admitted_kernels is 'L1 加密:否 decideDataIntake 接受的内核版本（只在 data 条目）';

-- mcp_servers: { [内核版本]: McpServerDef[] }（规格 044 内核 M2）。已发布版本受不可变触发器保护，迁移期间暂停该触发器。
alter table market_versions drop constraint market_versions_mcp_servers_check;
alter table platform_plugin_versions drop constraint platform_plugin_versions_mcp_servers_check;
alter table market_versions disable trigger market_version_state_guard;
alter table platform_plugin_versions disable trigger market_version_state_guard;
update market_versions set mcp_servers = '{}'::jsonb where mcp_servers is not null and jsonb_typeof(mcp_servers) = 'array';
update platform_plugin_versions set mcp_servers = '{}'::jsonb where mcp_servers is not null and jsonb_typeof(mcp_servers) = 'array';
alter table market_versions enable trigger market_version_state_guard;
alter table platform_plugin_versions enable trigger market_version_state_guard;
alter table market_versions add constraint market_versions_mcp_servers_check check (mcp_servers is null or jsonb_typeof(mcp_servers) = 'object');
alter table platform_plugin_versions add constraint platform_plugin_versions_mcp_servers_check check (mcp_servers is null or jsonb_typeof(mcp_servers) = 'object');
comment on column market_versions.mcp_servers is 'L1 加密:否 参考准备记录的 MCP 服务器定义，按内核版本：{ 内核版本: [{ rowId, bundle, serverName, transport }] }（只取字面量，从不求值；规格 044）';
comment on column platform_plugin_versions.mcp_servers is 'L1 加密:否 参考准备记录的 MCP 服务器定义，按内核版本：{ 内核版本: [{ rowId, bundle, serverName, transport }] }（只取字面量，从不求值；规格 044）';

-- data 条目的版本离开 checking 且不是 rejected 时声明非空；dsh 条目恒为空；声明与接受的内核版本写入后不可修改。
create function market_version_data_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_kind text;
begin
  if tg_table_name = 'market_versions' then
    select e.kind into v_kind from public.market_entries e where e.tenant_id = new.tenant_id and e.id = new.entry_id;
  else
    select e.kind into v_kind from public.platform_plugin_entries e where e.id = new.entry_id;
  end if;
  if coalesce(v_kind, 'dsh') <> 'data' and (new.data_declaration is not null or new.data_admitted_kernels is not null) then
    raise exception 'data declaration on a non-data entry' using errcode = 'P0001';
  end if;
  if v_kind = 'data' and new.state not in ('checking', 'rejected') and (new.data_declaration is null or new.data_admitted_kernels is null or cardinality(new.data_admitted_kernels) = 0) then
    raise exception 'data version without a declaration' using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' and old.data_declaration is not null
     and (new.data_declaration is distinct from old.data_declaration or new.data_admitted_kernels is distinct from old.data_admitted_kernels) then
    raise exception 'data declaration is immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke execute on function market_version_data_guard() from public;
create trigger market_version_data_guard before insert or update on market_versions for each row execute function market_version_data_guard();
create trigger market_version_data_guard before insert or update on platform_plugin_versions for each row execute function market_version_data_guard();
-- guling_app reads market_versions column by column since 0026: the new columns are granted explicitly.
grant select (data_declaration, data_admitted_kernels), update (data_declaration, data_admitted_kernels) on market_versions to guling_app;

-- 平台入库结果另写数据声明与接受的内核版本（函数体同 0026，增加两列）。
create or replace function platform_intake_finish(p_version uuid, p_state text, p_reject_code text, p_result jsonb) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update public.platform_plugin_versions set
    state = p_state, reject_code = p_reject_code,
    version = coalesce(p_result->>'version', version),
    intake = coalesce(p_result->'intake', intake), files = coalesce(p_result->'files', files), packages = coalesce(p_result->'packages', packages),
    sbom_sha256 = coalesce(pg_catalog.decode(p_result->>'sbomSha256', 'hex'), sbom_sha256),
    vulndb_import_id = coalesce((p_result->>'vulndbImportId')::uuid, vulndb_import_id),
    executable_static = coalesce((p_result->>'executable')::boolean, executable_static),
    has_skills = coalesce((p_result->>'hasSkills')::boolean, has_skills), skills = coalesce(p_result->'skills', skills),
    skill_bodies = coalesce(p_result->'skillBodies', skill_bodies),
    categories_detected = coalesce(array(select jsonb_array_elements_text(p_result->'contentKinds')), categories_detected),
    reference_rows = coalesce(p_result->'referenceRows', reference_rows), mcp_servers = coalesce(p_result->'mcpServers', mcp_servers),
    kernel_versions = coalesce(array(select jsonb_array_elements_text(p_result->'kernelVersions')), kernel_versions),
    data_declaration = coalesce(p_result->'dataDeclaration', data_declaration),
    data_admitted_kernels = coalesce(case when p_result ? 'dataAdmittedKernels' then array(select jsonb_array_elements_text(p_result->'dataAdmittedKernels')) end, data_admitted_kernels),
    readme = coalesce(p_result->>'readme', readme), icon = coalesce(pg_catalog.decode(p_result->>'iconBase64', 'base64'), icon),
    icon_type = coalesce(p_result->>'iconType', icon_type)
  where id = p_version and state = 'checking';
  return found;
end
$$;

-- ── 平台表：数据源允许清单与运行器固定（只经定义者函数，文档 M3）───────────
create table platform_data_allowlist (
  id uuid primary key,
  tenant_id uuid not null references tenants (id),
  cidr cidr not null,
  ports integer[] not null check (cardinality(ports) between 1 and 32 and 1 <= all(ports) and 65535 >= all(ports)),
  host_suffix text check (host_suffix is null or (length(host_suffix) between 1 and 253 and host_suffix ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$')),
  note text not null default '' check (char_length(note) <= 200),
  created_by uuid not null,
  created_at timestamptz not null default now()
);
comment on column platform_data_allowlist.id is 'L1 加密:否 条目标识';
comment on column platform_data_allowlist.tenant_id is 'L1 加密:否 适用的租户';
comment on column platform_data_allowlist.cidr is 'L1 加密:否 允许的地址段（域内基础设施地址，不是个人信息；与永远拒绝范围无交集，IPv4 ≥ /16、IPv6 ≥ /48，由 server 判定）';
comment on column platform_data_allowlist.ports is 'L1 加密:否 允许的端口（1–32 个）';
comment on column platform_data_allowlist.host_suffix is 'L1 加密:否 可选：登记的主机名须以它结尾（按标签比较）';
comment on column platform_data_allowlist.note is 'L1 加密:否 说明（≤ 200，写入前经敏感数据检测）';
comment on column platform_data_allowlist.created_by is 'L1 加密:否 建立者（平台管理员）';
comment on column platform_data_allowlist.created_at is 'L1 加密:否 建立时间';
alter table platform_data_allowlist enable row level security;
alter table platform_data_allowlist force row level security;
revoke all on platform_data_allowlist from public;
create index platform_data_allowlist_tenant on platform_data_allowlist (tenant_id);

create table data_runner_pins (
  runner_id text primary key check (runner_id ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  tenant_id uuid not null references tenants (id),
  first_seen_at timestamptz not null default now()
);
comment on column data_runner_pins.runner_id is 'L1 加密:否 数据插件运行器标识（compose 服务名去掉前缀）';
comment on column data_runner_pins.tenant_id is 'L1 加密:否 首次见到时固定的租户（之后不一致即不再使用）';
comment on column data_runner_pins.first_seen_at is 'L1 加密:否 首次见到的时间';
alter table data_runner_pins enable row level security;
alter table data_runner_pins force row level security;
revoke all on data_runner_pins from public;

create function platform_data_allowlist_put(p_actor uuid, p_tenant uuid, p_cidr cidr, p_ports integer[], p_suffix text, p_note text)
returns table (id uuid, tenant_id uuid, cidr cidr, ports integer[], host_suffix text, note text, created_at timestamptz)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v_id uuid := gen_random_uuid();
begin
  perform public.market_require_platform_admin(p_actor);
  if not exists (select 1 from public.tenants t where t.id = p_tenant) then
    raise exception 'tenant-not-found' using errcode = 'P0002';
  end if;
  insert into public.platform_data_allowlist (id, tenant_id, cidr, ports, host_suffix, note, created_by)
  values (v_id, p_tenant, p_cidr, (select array_agg(distinct x order by x) from unnest(p_ports) x), nullif(p_suffix, ''), coalesce(p_note, ''), p_actor);
  return query select a.id, a.tenant_id, a.cidr, a.ports, a.host_suffix, a.note, a.created_at from public.platform_data_allowlist a where a.id = v_id;
end
$$;
revoke execute on function platform_data_allowlist_put(uuid, uuid, cidr, integer[], text, text) from public;
grant execute on function platform_data_allowlist_put(uuid, uuid, cidr, integer[], text, text) to guling_app;

create function platform_data_allowlist_delete(p_actor uuid, p_id uuid) returns table (tenant_id uuid, cidr cidr, ports integer[])
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query delete from public.platform_data_allowlist a where a.id = p_id returning a.tenant_id, a.cidr, a.ports;
end
$$;
revoke execute on function platform_data_allowlist_delete(uuid, uuid) from public;
grant execute on function platform_data_allowlist_delete(uuid, uuid) to guling_app;

create function platform_data_allowlist_list(p_actor uuid, p_tenant uuid)
returns table (id uuid, tenant_id uuid, cidr cidr, ports integer[], host_suffix text, note text, created_at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query select a.id, a.tenant_id, a.cidr, a.ports, a.host_suffix, a.note, a.created_at
    from public.platform_data_allowlist a where a.tenant_id = p_tenant order by a.created_at, a.id;
end
$$;
revoke execute on function platform_data_allowlist_list(uuid, uuid) from public;
grant execute on function platform_data_allowlist_list(uuid, uuid) to guling_app;

-- The tenant's own entries (registration and refresh judging); never returns the note or the creator.
create function data_allowlist_for() returns table (id uuid, cidr cidr, ports integer[], host_suffix text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select a.id, a.cidr, a.ports, a.host_suffix from public.platform_data_allowlist a
  where a.tenant_id = public.market_app_tenant() order by a.created_at, a.id
$$;
revoke execute on function data_allowlist_for() from public;
grant execute on function data_allowlist_for() to guling_app;

-- System: records the first tenant a runner reports; returns the recorded tenant (callers compare).
create function data_runner_pin(p_runner text, p_tenant uuid) returns uuid
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v uuid;
begin
  insert into public.data_runner_pins (runner_id, tenant_id) values (p_runner, p_tenant) on conflict (runner_id) do nothing;
  select p.tenant_id into v from public.data_runner_pins p where p.runner_id = p_runner;
  return v;
end
$$;
revoke execute on function data_runner_pin(text, uuid) from public;
grant execute on function data_runner_pin(text, uuid) to guling_app;

-- ── 租户表 ─────────────────────────────────────────────────────
create table data_sources (
  id uuid primary key,
  tenant_id uuid not null references tenants (id),
  name text not null check (char_length(name) between 1 and 40),
  protocol text not null check (protocol in ('postgresql', 'https', 'tls')),
  hostname text not null check (length(hostname) between 3 and 253 and hostname ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'),
  port integer not null check (port between 1 and 65535),
  state text not null default 'active' check (state in ('active', 'disabled')),
  disabled_reason text check (disabled_reason in ('always-denied', 'outside-allowlist', 'resolve-failed', 'mixed', 'allowlist-removed')),
  pinned inet[] not null check (cardinality(pinned) between 1 and 32),
  pinned_at timestamptz not null default now(),
  allowlist_entry_id uuid,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, name),
  unique (tenant_id, hostname, port),
  foreign key (tenant_id, created_by) references members (tenant_id, id),
  check ((state = 'disabled') = (disabled_reason is not null))
);
comment on column data_sources.id is 'L1 加密:否 数据源标识';
comment on column data_sources.tenant_id is 'L1 加密:否 所属租户';
comment on column data_sources.name is 'L1 加密:否 名称（≤ 40）';
comment on column data_sources.protocol is 'L1 加密:否 协议（只作显示；中继按 TCP 转发）';
comment on column data_sources.hostname is 'L1 加密:否 登记的主机名（域内基础设施地址，不是个人信息）';
comment on column data_sources.port is 'L1 加密:否 登记端口';
comment on column data_sources.state is 'L1 加密:否 active / disabled';
comment on column data_sources.disabled_reason is 'L1 加密:否 停用原因';
comment on column data_sources.pinned is 'L1 加密:否 钉住的地址（登记与刷新时只经 DNS 解析）';
comment on column data_sources.pinned_at is 'L1 加密:否 最近钉住时间';
comment on column data_sources.allowlist_entry_id is 'L1 加密:否 覆盖它的允许清单条目';
comment on column data_sources.created_by is 'L1 加密:否 登记者（租户管理员）';
comment on column data_sources.created_at is 'L1 加密:否 登记时间';
comment on column data_sources.updated_at is 'L1 加密:否 最近更新时间';
alter table data_sources enable row level security;
alter table data_sources force row level security;
create policy tenant_isolation on data_sources
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table data_credential_refs (
  tenant_id uuid not null,
  credential_ref text not null check (credential_ref ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  install_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, credential_ref),
  unique (tenant_id, credential_ref, install_id),
  foreign key (tenant_id, install_id) references plugin_installs (tenant_id, id) on delete cascade
);
comment on column data_credential_refs.tenant_id is 'L1 加密:否 所属租户';
comment on column data_credential_refs.credential_ref is 'L1 加密:否 凭据引用（OpenBao 路径末段，不是凭据）';
comment on column data_credential_refs.install_id is 'L1 加密:否 唯一归属的安装（同一引用不跨安装，安全 L8）';
comment on column data_credential_refs.created_at is 'L1 加密:否 首次绑定时间';
alter table data_credential_refs enable row level security;
alter table data_credential_refs force row level security;
create policy tenant_isolation on data_credential_refs
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table data_plugin_bindings (
  id uuid primary key,
  tenant_id uuid not null,
  install_id uuid not null,
  server text not null check (server ~ '^[a-z][a-z0-9_-]{0,31}$'),
  source_name text not null check (source_name ~ '^[a-z][a-z0-9_-]{0,31}$'),
  data_source_id uuid not null,
  credential_ref text not null,
  account_ack boolean not null check (account_ack),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  unique (tenant_id, install_id, server, source_name),
  foreign key (tenant_id, install_id) references plugin_installs (tenant_id, id) on delete cascade,
  foreign key (tenant_id, data_source_id) references data_sources (tenant_id, id),
  foreign key (tenant_id, credential_ref, install_id) references data_credential_refs (tenant_id, credential_ref, install_id),
  foreign key (tenant_id, created_by) references members (tenant_id, id)
);
comment on column data_plugin_bindings.id is 'L1 加密:否 绑定标识';
comment on column data_plugin_bindings.tenant_id is 'L1 加密:否 所属租户';
comment on column data_plugin_bindings.install_id is 'L1 加密:否 数据插件安装';
comment on column data_plugin_bindings.server is 'L1 加密:否 声明中的服务器名';
comment on column data_plugin_bindings.source_name is 'L1 加密:否 声明中的逻辑数据源名';
comment on column data_plugin_bindings.data_source_id is 'L1 加密:否 绑定的登记数据源';
comment on column data_plugin_bindings.credential_ref is 'L1 加密:否 凭据引用（不是凭据；归属须为同一安装）';
comment on column data_plugin_bindings.account_ack is 'L1 加密:否 已确认该账号为最小权限的只读账号（恒真）';
comment on column data_plugin_bindings.created_by is 'L1 加密:否 绑定者（租户管理员）';
comment on column data_plugin_bindings.created_at is 'L1 加密:否 绑定时间';
alter table data_plugin_bindings enable row level security;
alter table data_plugin_bindings force row level security;
create policy tenant_isolation on data_plugin_bindings
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table data_tools (
  id uuid primary key,
  tenant_id uuid not null,
  install_id uuid not null,
  archive_sha256 bytea not null check (octet_length(archive_sha256) = 32),
  version_source text not null check (version_source in ('platform', 'tenant')),
  version_id uuid not null,
  server text not null check (server ~ '^[a-z][a-z0-9_-]{0,31}$'),
  tool text not null check (tool ~ '^[A-Za-z0-9_-]{1,64}$'),
  declared jsonb not null check (jsonb_typeof(declared) = 'object' and octet_length(declared::text) <= 16384),
  observed jsonb check (observed is null or (jsonb_typeof(observed) = 'object' and octet_length(observed::text) <= 24576)),
  observed_signature bytea check (octet_length(observed_signature) = 32),
  observed_at timestamptz,
  state text not null default 'pending' check (state in ('pending', 'confirmed', 'blocked', 'write-unsupported')),
  blocked_reason text check (blocked_reason in ('tool-blocked', 'tool-metadata-too-large')),
  confirmed jsonb check (confirmed is null or (jsonb_typeof(confirmed) = 'object' and octet_length(confirmed::text) <= 16384)),
  confirmed_signature bytea check (octet_length(confirmed_signature) = 32),
  confirmed_by uuid,
  confirmed_at timestamptz,
  unique (tenant_id, install_id, archive_sha256, server, tool),
  foreign key (tenant_id, install_id) references plugin_installs (tenant_id, id) on delete cascade,
  foreign key (tenant_id, confirmed_by) references members (tenant_id, id),
  check ((state = 'blocked') = (blocked_reason is not null)),
  check (state <> 'confirmed' or (confirmed is not null and confirmed_signature is not null and confirmed_by is not null and confirmed_at is not null))
);
comment on column data_tools.id is 'L1 加密:否 工具记录标识';
comment on column data_tools.tenant_id is 'L1 加密:否 所属租户';
comment on column data_tools.install_id is 'L1 加密:否 安装（确认按安装记录，安全 M3）';
comment on column data_tools.archive_sha256 is 'L1 加密:否 归档杂凑';
comment on column data_tools.version_source is 'L1 加密:否 版本来源市场';
comment on column data_tools.version_id is 'L1 加密:否 版本';
comment on column data_tools.server is 'L1 加密:否 服务器名';
comment on column data_tools.tool is 'L1 加密:否 工具名';
comment on column data_tools.declared is 'L1 加密:否 声明中的工具项（规范化后）';
comment on column data_tools.observed is 'L1 加密:否 运行中观察到的名称、说明与输入模式（第三方文本，经回显检查与输入防护）';
comment on column data_tools.observed_signature is 'L1 加密:否 观察到的工具签名（SHA-256）';
comment on column data_tools.observed_at is 'L1 加密:否 观察时间';
comment on column data_tools.state is 'L1 加密:否 pending / confirmed / blocked / write-unsupported';
comment on column data_tools.blocked_reason is 'L1 加密:否 不可确认的原因';
comment on column data_tools.confirmed is 'L1 加密:否 租户管理员的确认值（只能收紧声明）';
comment on column data_tools.confirmed_signature is 'L1 加密:否 确认时的签名';
comment on column data_tools.confirmed_by is 'L1 加密:否 确认者';
comment on column data_tools.confirmed_at is 'L1 加密:否 确认时间';
alter table data_tools enable row level security;
alter table data_tools force row level security;
create policy tenant_isolation on data_tools
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table data_catalog_generations (
  tenant_id uuid not null,
  install_id uuid not null,
  generation bigint not null default 1 check (generation >= 1),
  primary key (tenant_id, install_id),
  foreign key (tenant_id, install_id) references plugin_installs (tenant_id, id) on delete cascade
);
comment on column data_catalog_generations.tenant_id is 'L1 加密:否 所属租户';
comment on column data_catalog_generations.install_id is 'L1 加密:否 安装';
comment on column data_catalog_generations.generation is 'L1 加密:否 目录代号：确认、重开、绑定或签名观察变化时加一（数据平面据此作废目录缓存，安全 L4）';
alter table data_catalog_generations enable row level security;
alter table data_catalog_generations force row level security;
create policy tenant_isolation on data_catalog_generations
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

-- Any change to an install's tools or bindings bumps its catalog generation (no caller can forget it).
create function data_catalog_bump() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    -- The install may be going away (cascade): only bump an existing row, never insert.
    update public.data_catalog_generations g set generation = g.generation + 1 where g.tenant_id = old.tenant_id and g.install_id = old.install_id;
  else
    insert into public.data_catalog_generations (tenant_id, install_id) values (new.tenant_id, new.install_id)
    on conflict (tenant_id, install_id) do update set generation = public.data_catalog_generations.generation + 1;
  end if;
  return null;
end
$$;
revoke execute on function data_catalog_bump() from public;
create trigger data_catalog_bump after insert or update or delete on data_tools for each row execute function data_catalog_bump();
create trigger data_catalog_bump after insert or update or delete on data_plugin_bindings for each row execute function data_catalog_bump();

create table data_plugin_space_roles (
  tenant_id uuid not null,
  install_id uuid not null,
  space_id uuid not null,
  ceiling_roles text[] check (ceiling_roles is null or (cardinality(ceiling_roles) <= 16 and array_position(ceiling_roles, null) is null)),
  roles text[] check (roles is null or (cardinality(roles) <= 16 and array_position(roles, null) is null)),
  updated_by uuid not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, install_id, space_id),
  foreign key (tenant_id, install_id) references plugin_installs (tenant_id, id) on delete cascade,
  foreign key (tenant_id, space_id) references spaces (tenant_id, id),
  foreign key (tenant_id, updated_by) references members (tenant_id, id)
);
comment on column data_plugin_space_roles.tenant_id is 'L1 加密:否 所属租户';
comment on column data_plugin_space_roles.install_id is 'L1 加密:否 数据插件安装';
comment on column data_plugin_space_roles.space_id is 'L1 加密:否 空间';
comment on column data_plugin_space_roles.ceiling_roles is 'L1 加密:否 租户管理员设定的角色上限（null 不限，空数组拒绝全部角色）';
comment on column data_plugin_space_roles.roles is 'L1 加密:否 空间负责人在上限内的收窄（null 不限；上限非 null 时须为其子集）';
comment on column data_plugin_space_roles.updated_by is 'L1 加密:否 最近更新者';
comment on column data_plugin_space_roles.updated_at is 'L1 加密:否 最近更新时间';
alter table data_plugin_space_roles enable row level security;
alter table data_plugin_space_roles force row level security;
create policy tenant_isolation on data_plugin_space_roles
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create function data_plugin_space_roles_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.ceiling_roles is not null and new.roles is not null and not (new.roles <@ new.ceiling_roles) then
    raise exception 'roles-invalid' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke execute on function data_plugin_space_roles_guard() from public;
create trigger data_plugin_space_roles_guard before insert or update on data_plugin_space_roles for each row execute function data_plugin_space_roles_guard();

create table data_plugin_runtime (
  tenant_id uuid not null,
  sandbox_key text not null check (sandbox_key ~ '^sb-[a-z2-7]{20}$'),
  install_id uuid not null,
  archive_sha256 bytea not null check (octet_length(archive_sha256) = 32),
  server text not null check (server ~ '^[a-z][a-z0-9_-]{0,31}$'),
  runner_id text not null check (runner_id ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  state text not null default 'starting' check (state in ('installing', 'starting', 'ready', 'exited', 'draining', 'stopped', 'disabled')),
  failures integer not null default 0 check (failures >= 0),
  failure_times timestamptz[] not null default '{}' check (cardinality(failure_times) <= 16),
  next_attempt_at timestamptz,
  last_failure_code text check (last_failure_code is null or last_failure_code ~ '^[a-z0-9-]{1,40}$'),
  disabled_reason text check (disabled_reason in ('crash-loop', 'credential-leak', 'revoked', 'source-disabled')),
  credential_leaks integer not null default 0 check (credential_leaks >= 0),
  leaked_refs text[] not null default '{}' check (cardinality(leaked_refs) <= 16),
  spec_sha256 bytea check (octet_length(spec_sha256) = 32),
  retire_after timestamptz,
  leak_reported_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, sandbox_key),
  unique (tenant_id, install_id, archive_sha256, server),
  foreign key (tenant_id, install_id) references plugin_installs (tenant_id, id) on delete cascade,
  check ((state = 'disabled') = (disabled_reason is not null))
);
comment on column data_plugin_runtime.tenant_id is 'L1 加密:否 所属租户';
comment on column data_plugin_runtime.sandbox_key is 'L1 加密:否 数据沙箱键（由安装、杂凑与服务器确定性推出）';
comment on column data_plugin_runtime.install_id is 'L1 加密:否 安装';
comment on column data_plugin_runtime.archive_sha256 is 'L1 加密:否 归档杂凑';
comment on column data_plugin_runtime.server is 'L1 加密:否 服务器名';
comment on column data_plugin_runtime.runner_id is 'L1 加密:否 运行它的数据插件运行器';
comment on column data_plugin_runtime.state is 'L1 加密:否 编排状态';
comment on column data_plugin_runtime.failures is 'L1 加密:否 连续失败次数';
comment on column data_plugin_runtime.failure_times is 'L1 加密:否 最近失败时间（10 分钟窗口内 5 次即停用）';
comment on column data_plugin_runtime.next_attempt_at is 'L1 加密:否 下一次重启的时间（退避）';
comment on column data_plugin_runtime.last_failure_code is 'L1 加密:否 最近失败的原因码';
comment on column data_plugin_runtime.disabled_reason is 'L1 加密:否 停用原因';
comment on column data_plugin_runtime.credential_leaks is 'L1 加密:否 凭据回显次数';
comment on column data_plugin_runtime.leaked_refs is 'L1 加密:否 因凭据回显停用时的凭据引用（不是凭据；重新启动须全部轮换）';
comment on column data_plugin_runtime.spec_sha256 is 'L1 加密:否 最近下发的沙箱规格摘要（绑定、钉住或声明公钥变化即不同）';
comment on column data_plugin_runtime.retire_after is 'L1 加密:否 旧版本沙箱的排空期满时间';
comment on column data_plugin_runtime.leak_reported_at is 'L1 加密:否 数据平面报告凭据回显的时间（只经 data_report_credential_leak 写入；非空时挂载被拒，直到 server 停用并在重新启动时清除；安全审查 L5）';
comment on column data_plugin_runtime.updated_at is 'L1 加密:否 最近更新时间';
alter table data_plugin_runtime enable row level security;
alter table data_plugin_runtime force row level security;
create policy tenant_isolation on data_plugin_runtime
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create table session_data_mounts (
  tenant_id uuid not null,
  session_id uuid not null,
  mount_id text not null check (mount_id ~ '^[a-z2-7]{16}$'),
  install_id uuid not null,
  version_source text not null check (version_source in ('platform', 'tenant')),
  version_id uuid not null,
  archive_sha256 bytea not null check (octet_length(archive_sha256) = 32),
  server text not null check (server ~ '^[a-z][a-z0-9_-]{0,31}$'),
  kernel_version text not null check (length(kernel_version) between 1 and 64),
  created_at timestamptz not null default now(),
  primary key (tenant_id, session_id, mount_id),
  unique (tenant_id, session_id, server),
  foreign key (tenant_id, session_id) references sessions (tenant_id, id) on delete cascade
);
comment on column session_data_mounts.tenant_id is 'L1 加密:否 所属租户';
comment on column session_data_mounts.session_id is 'L1 加密:否 会话';
comment on column session_data_mounts.mount_id is 'L1 加密:否 挂载 id（安装与服务器名的确定性摘要）';
comment on column session_data_mounts.install_id is 'L1 加密:否 安装（不设外键：卸载后挂载拒绝 data-plugin-unavailable）';
comment on column session_data_mounts.version_source is 'L1 加密:否 版本来源市场';
comment on column session_data_mounts.version_id is 'L1 加密:否 会话创建时的版本';
comment on column session_data_mounts.archive_sha256 is 'L1 加密:否 会话创建时的归档杂凑';
comment on column session_data_mounts.server is 'L1 加密:否 服务器名（挂载名）';
comment on column session_data_mounts.kernel_version is 'L1 加密:否 会话创建时实例的内核版本';
comment on column session_data_mounts.created_at is 'L1 加密:否 创建时间';
alter table session_data_mounts enable row level security;
alter table session_data_mounts force row level security;
create policy tenant_isolation on session_data_mounts
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create function session_data_mounts_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception 'session data mounts are immutable' using errcode = 'P0001';
end
$$;
revoke execute on function session_data_mounts_immutable() from public;
create trigger session_data_mounts_immutable before update on session_data_mounts for each row execute function session_data_mounts_immutable();

-- server（guling_app）：数据插件管理与编排；data-plane 不能读绑定、引用与数据源表。
grant select, insert, update, delete on data_sources to guling_app;
grant select, insert, delete on data_credential_refs to guling_app;
grant select, insert, delete on data_plugin_bindings to guling_app;
grant select, insert, update, delete on data_tools to guling_app;
grant select on data_catalog_generations to guling_app;
grant select, insert, update, delete on data_plugin_space_roles to guling_app;
grant select, insert, update, delete on data_plugin_runtime to guling_app;
grant select, insert, delete on session_data_mounts to guling_app;

-- ── 数据网关（guling_dataplane）──────────────────────────────────
-- One round trip per call: the credential's own session mount, install validity, runtime state, the space's role ceiling
-- and narrowing, every bound source active, and the catalog generation. Zero rows = no such mount for this credential
-- (`data-mount-not-found`, "absent" and "not yours" indistinguishable); otherwise `refusal` is null or a reason code.
create function auth_data_mount(p_credential_hash text, p_mount text)
returns table (
  tenant_id uuid, session_id uuid, instance_id text, space_id uuid, install_id uuid, entry_id uuid, version_source text, version_id uuid,
  archive_sha256 bytea, server text, kernel_version text, sandbox_key text, runner_id text, ceiling_roles text[], roles text[],
  generation bigint, refusal text
)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  c record;
  m record;
  i record;
  r record;
  sr record;
  v_refusal text;
  v_generation bigint;
begin
  if p_mount is null or p_mount !~ '^[a-z2-7]{16}$' then
    return;
  end if;
  select k.tenant_id, k.session_id, k.instance_id, k.space_id, k.member_id, k.parent_session_id into c
  from public.kernel_credentials k
  join public.members mb on mb.tenant_id = k.tenant_id and mb.id = k.member_id
  join public.spaces s on s.tenant_id = k.tenant_id and s.id = k.space_id
  join public.tenants t on t.id = k.tenant_id
  join public.sessions ss on ss.tenant_id = k.tenant_id and ss.id = k.session_id
  where k.credential_hash = p_credential_hash and k.revoked_at is null and k.expires_at > pg_catalog.now()
    and mb.status = 'active' and s.status = 'active' and t.status = 'active'
    and ss.status in ('starting', 'active') and ss.expires_at > pg_catalog.now()
    and (exists (select 1 from public.space_members sm where sm.tenant_id = k.tenant_id and sm.space_id = k.space_id and sm.member_id = k.member_id)
         or exists (select 1 from public.space_grants g where g.tenant_id = k.tenant_id and g.space_id = k.space_id and g.member_id = k.member_id
                    and g.status = 'approved' and g.starts_at <= pg_catalog.now() and g.expires_at > pg_catalog.now()));
  if not found or c.parent_session_id is not null then
    return;
  end if;
  select * into m from public.session_data_mounts x where x.tenant_id = c.tenant_id and x.session_id = c.session_id and x.mount_id = p_mount;
  if not found then
    return;
  end if;
  select x.id, x.scope, x.space_id, x.entry_id, x.package_name, x.archive_sha256 into i
  from public.plugin_installs x where x.tenant_id = c.tenant_id and x.id = m.install_id and x.kind = 'install';
  select x.* into r from public.data_plugin_runtime x
  where x.tenant_id = c.tenant_id and x.install_id = m.install_id and x.archive_sha256 = m.archive_sha256 and x.server = m.server;
  select x.ceiling_roles, x.roles into sr from public.data_plugin_space_roles x
  where x.tenant_id = c.tenant_id and x.install_id = m.install_id and x.space_id = c.space_id;
  select g.generation into v_generation from public.data_catalog_generations g where g.tenant_id = c.tenant_id and g.install_id = m.install_id;
  if i.id is null then
    v_refusal := 'data-plugin-unavailable';
  elsif i.scope = 'member' or (i.scope = 'space' and i.space_id is distinct from c.space_id) then
    v_refusal := 'data-plugin-unavailable';
  elsif exists (select 1 from public.plugin_installs d where d.tenant_id = c.tenant_id and d.kind = 'disable' and d.scope = 'space'
                and d.space_id = c.space_id and d.package_name = i.package_name) then
    v_refusal := 'data-plugin-unavailable';
  elsif public.market_sha_revoked(c.tenant_id, m.archive_sha256) then
    v_refusal := 'data-plugin-unavailable';
  elsif r.sandbox_key is null then
    v_refusal := case when i.archive_sha256 is distinct from m.archive_sha256 then 'data-version-retired' else 'data-plugin-unavailable' end;
  elsif r.state = 'stopped' or (r.retire_after is not null and r.retire_after <= pg_catalog.now()) then
    v_refusal := 'data-version-retired';
  elsif r.state <> 'ready' and r.state <> 'draining' or r.leak_reported_at is not null then
    v_refusal := 'data-plugin-unavailable';
  elsif exists (select 1 from public.data_plugin_bindings b join public.data_sources ds on ds.tenant_id = b.tenant_id and ds.id = b.data_source_id
                where b.tenant_id = c.tenant_id and b.install_id = m.install_id and b.server = m.server and ds.state <> 'active') then
    v_refusal := 'data-plugin-unavailable';
  end if;
  return query select c.tenant_id, c.session_id, c.instance_id, c.space_id, m.install_id, i.entry_id, m.version_source, m.version_id,
    m.archive_sha256, m.server, m.kernel_version, r.sandbox_key, r.runner_id, sr.ceiling_roles, sr.roles, coalesce(v_generation, 0), v_refusal;
end
$$;
revoke execute on function auth_data_mount(text, text) from public;
grant execute on function auth_data_mount(text, text) to guling_dataplane;

-- Security review L5: a credential echo the data plane observed (a runner refusal `credential-leak`) is recorded durably on
-- the runtime row of the credential's own mount (tenant, install, hash and server derived from the mount row, never from the
-- caller). From then on auth_data_mount refuses the mount; the server's reconciliation disables the sandbox (leaked
-- references recorded) and only a restart clears the mark. Idempotent; returns whether a row was marked.
create function data_report_credential_leak(p_credential_hash text, p_mount text) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  a record;
begin
  select x.tenant_id, x.install_id, x.archive_sha256, x.server into a from public.auth_data_mount(p_credential_hash, p_mount) x;
  if not found then
    return false;
  end if;
  update public.data_plugin_runtime r set leak_reported_at = coalesce(r.leak_reported_at, pg_catalog.now())
  where r.tenant_id = a.tenant_id and r.install_id = a.install_id and r.archive_sha256 = a.archive_sha256 and r.server = a.server;
  return found;
end
$$;
revoke execute on function data_report_credential_leak(text, text) from public;
grant execute on function data_report_credential_leak(text, text) to guling_dataplane;

-- The confirmed catalog of the credential's own mount: tenant, install, hash and server are derived from the mount row,
-- never taken from the caller (security L8). Only tools whose confirmation signature equals the current observation.
create function data_tool_catalog(p_credential_hash text, p_mount text)
returns table (tool text, declared jsonb, confirmed jsonb, observed jsonb, signature bytea, generation bigint)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  a record;
begin
  select * into a from public.auth_data_mount(p_credential_hash, p_mount) x limit 1;
  if not found then
    return;
  end if;
  return query select t.tool, t.declared, t.confirmed, t.observed, t.observed_signature, a.generation
    from public.data_tools t
    where t.tenant_id = a.tenant_id and t.install_id = a.install_id and t.archive_sha256 = a.archive_sha256 and t.server = a.server
      and t.state = 'confirmed' and t.confirmed_signature = t.observed_signature
    order by t.tool;
end
$$;
revoke execute on function data_tool_catalog(text, text) from public;
grant execute on function data_tool_catalog(text, text) to guling_dataplane;

-- Server (system, before PUT /v1/installs): the pinned archive of one data plugin install of app.tenant_id, chunk by
-- chunk, only while it is visible to the tenant (published or withdrawn, opened, not revoked at either level).
create function data_install_archive(p_install uuid) returns table (seq smallint, data bytea)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  t uuid := public.market_app_tenant();
  v_sha bytea;
begin
  select x.archive_sha256 into v_sha from public.plugin_installs x where x.tenant_id = t and x.id = p_install and x.kind = 'install';
  if v_sha is null or not public.market_archive_visible(t, v_sha) then
    return;
  end if;
  if exists (select 1 from public.market_archive_chunks c where c.tenant_id = t and c.archive_sha256 = v_sha) then
    return query select c.seq, c.data from public.market_archive_chunks c where c.tenant_id = t and c.archive_sha256 = v_sha order by c.seq;
  else
    return query select c.seq, c.data from public.platform_archive_chunks c where c.archive_sha256 = v_sha order by c.seq;
  end if;
end
$$;
revoke execute on function data_install_archive(uuid) from public;
grant execute on function data_install_archive(uuid) to guling_app;

-- ── 证据与对账（guling_app）────────────────────────────────────
-- Evidence (spec 044 AC15): `data.called` rows of one session (fields of the payload's `after`), whitelisted fields only, after checking the session belongs
-- to the member (security L8). Tenant from app.tenant_id.
create function data_called_for_session(p_session uuid, p_member uuid, p_from timestamptz, p_to timestamptz)
returns table (at timestamptz, call_id text, install_id text, entry_id text, archive_sha256 text, server text, tool text, decision text, reason text,
               level text, redacted integer, handles integer, undeclared integer, result_bytes integer, duration_ms integer, kernel_version text)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  t uuid := public.market_app_tenant();
begin
  if not exists (select 1 from public.sessions s where s.tenant_id = t and s.id = p_session and s.member_id = p_member) then
    return;
  end if;
  return query
    select e.created_at, p->>'callId', p->>'installId', p->>'entryId', p->>'archiveSha256', p->>'server', p->>'tool', p->>'decision', p->>'reason',
           p->>'level', coalesce((p->>'redacted')::integer, 0), coalesce((p->>'handles')::integer, 0),
           coalesce((select sum(v::integer)::integer from jsonb_each_text(case when jsonb_typeof(p->'undeclared') = 'object' then p->'undeclared' else '{}'::jsonb end) as u(k, v) where v ~ '^[0-9]{1,9}$'), 0),
           coalesce((p->>'resultBytes')::integer, 0), coalesce((p->>'durationMs')::integer, 0), p->>'kernelVersion'
    from public.audit_events e, lateral (select e.payload::jsonb->'after' as p) j
    where e.tenant_id = t and e.type = 'data.called' and e.created_at >= p_from and e.created_at < p_to
      and p->>'sessionId' = p_session::text and p ? 'callId'
    order by e.seq desc
    limit 200;
end
$$;
revoke execute on function data_called_for_session(uuid, uuid, timestamptz, timestamptz) from public;
grant execute on function data_called_for_session(uuid, uuid, timestamptz, timestamptz) to guling_app;

-- Reconciliation (system, per active tenant): `data.calling` rows since p_since older than five minutes without a
-- `data.called` of the same callId. Only ids and times.
create function data_calls_unmatched(p_tenant uuid, p_since timestamptz) returns table (call_id text, at timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select e.payload::jsonb->'after'->>'callId', e.created_at
  from public.audit_events e
  where e.tenant_id = p_tenant and e.type = 'data.calling' and e.created_at >= p_since and e.created_at < pg_catalog.now() - interval '5 minutes'
    and not exists (select 1 from public.audit_events d where d.tenant_id = p_tenant and d.type = 'data.called' and d.created_at >= e.created_at
                    and d.payload::jsonb->'after'->>'callId' = e.payload::jsonb->'after'->>'callId')
  order by e.seq
  limit 500
$$;
revoke execute on function data_calls_unmatched(uuid, timestamptz) from public;
grant execute on function data_calls_unmatched(uuid, timestamptz) to guling_app;

-- Revocation (system): the data sandboxes running an archive, across tenants.
create function data_sandboxes_with_archive(p_sha bytea) returns table (tenant_id uuid, sandbox_key text, runner_id text, install_id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select r.tenant_id, r.sandbox_key, r.runner_id, r.install_id from public.data_plugin_runtime r
  where r.archive_sha256 = p_sha and r.state not in ('stopped')
$$;
revoke execute on function data_sandboxes_with_archive(bytea) from public;
grant execute on function data_sandboxes_with_archive(bytea) to guling_app;

-- ── 工具总线：上下文另返回内核版本、组合杂凑与回合开始时间（函数体同 0027，增加三列）──────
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
  kernel_version text, composition_hash bytea, turn_started_at timestamptz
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
         ss.session_kind,
         ki.kernel_version, ki.composition_hash, ss.turn_started_at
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

-- ── 模型网关：另返回内核版本与组合杂凑（函数体同 0024，增加两列；NFR-SEC-009 的 model.requested）──
drop function auth_model_instance(text, integer);
create function auth_model_instance(p_instance_id text, p_grace_seconds integer)
returns table (tenant_id uuid, egress_allowed boolean, trial boolean, instance_class text, domain_only boolean, host_id text, turn_window_open boolean,
               kernel_version text, composition_hash bytea, member_id uuid, space_id uuid)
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
           or coalesce(i.last_turn_ended_at > pg_catalog.now() - pg_catalog.make_interval(secs => p_grace_seconds), false),
           i.kernel_version, i.composition_hash, i.member_id, i.space_id
    from public.kernel_instances i join public.tenants t on t.id = i.tenant_id
    where i.id = p_instance_id and i.status in ('starting', 'ready', 'draining') and t.status = 'active';
end
$$;
revoke execute on function auth_model_instance(text, integer) from public;
grant execute on function auth_model_instance(text, integer) to guling_gateway;

-- ── 平台入库认领另返回条目类别（函数体同 0025，增加一列；data 条目的版本须有合法的数据声明）──
drop function platform_intake_claim(uuid, integer);
create function platform_intake_claim(p_version uuid, p_stale_seconds integer)
returns table (archive_sha256 bytea, archive_bytes integer, entry_package_name text, entry_id uuid, intake_attempts smallint, submitted_by uuid,
               source_submitted_by uuid, consent_by uuid, reviewer_id uuid, submitter_tenant uuid, entry_kind text)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  -- submitter_tenant: the audit chain of the intake result (platform actions land in the actor's tenant chain, AC21).
  return query
  update public.platform_plugin_versions v set intake_started_at = pg_catalog.now(), intake_attempts = least(v.intake_attempts + 1, 2)
  from public.platform_plugin_entries e, public.members m
  where v.id = p_version and e.id = v.entry_id and m.id = v.submitted_by and v.state = 'checking'
    and (v.intake_started_at is null or v.intake_started_at < pg_catalog.now() - make_interval(secs => p_stale_seconds))
  returning v.archive_sha256, v.archive_bytes, e.package_name, e.id, v.intake_attempts, v.submitted_by, v.source_submitted_by, v.consent_by, v.reviewer_id, m.tenant_id, e.kind;
end
$$;
revoke execute on function platform_intake_claim(uuid, integer) from public;
grant execute on function platform_intake_claim(uuid, integer) to guling_app;

-- ── 平台目录另返回条目类别、MCP 定义、数据声明与接受的内核版本（函数体同 0025，增加四列）──
drop function market_platform_catalog();
create function market_platform_catalog()
returns table (entry_id uuid, package_name text, title text, description text, categories text[], labels text[], author_label text,
               version_id uuid, version text, state text, archive_sha256 bytea, install_suspended boolean, kernel_versions text[],
               executable_static boolean, has_skills boolean, skills jsonb, categories_detected text[], packages jsonb, reference_rows jsonb,
               readme text, icon bytea, icon_type text, reviewer_id uuid, decided_at timestamptz, published_at timestamptz, hints text[], blocked boolean,
               kind text, mcp_servers jsonb, data_declaration jsonb, data_admitted_kernels text[])
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select e.id, e.package_name, e.title, e.description, e.categories, e.labels, e.author_label,
         v.id, v.version, v.state, v.archive_sha256, v.install_suspended, v.kernel_versions,
         v.executable_static, v.has_skills, v.skills, v.categories_detected, v.packages, v.reference_rows,
         v.readme, v.icon, v.icon_type, v.reviewer_id, v.decided_at, v.published_at,
         array(select distinct h->>'kind' from jsonb_array_elements(coalesce(v.intake->'hints', '[]'::jsonb)) h order by 1),
         exists (select 1 from public.platform_version_blocks b where b.tenant_id = public.market_app_tenant() and b.version_id = v.id),
         e.kind, v.mcp_servers, v.data_declaration, v.data_admitted_kernels
  from public.platform_plugin_entries e join public.platform_plugin_versions v on v.entry_id = e.id
  where e.status = 'active' and v.state in ('published', 'withdrawn', 'revoked')
    and exists (select 1 from public.platform_entry_openings o where o.tenant_id = public.market_app_tenant() and (o.entry_id = e.id or o.entry_id is null))
$$;
revoke execute on function market_platform_catalog() from public;
grant execute on function market_platform_catalog() to guling_app;

-- ── 审核试用只接受 dsh 条目的版本（安全审查 L1）──────────────────────
-- Latest definition (0027) plus `e.kind = 'dsh'`: a data plugin's pending-review version is never a review trial item (an
-- authoring instance never carries data plugins, spec 043 AC4). No new column.
create or replace function review_trial_admissible_internal(p_tenant uuid, p_member uuid, p_version uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (select 1 from public.market_versions v join public.tenants t on t.id = v.tenant_id
                 join public.members m on m.tenant_id = v.tenant_id and m.id = p_member
                 join public.market_entries e on e.tenant_id = v.tenant_id and e.id = v.entry_id
                 where v.tenant_id = p_tenant and v.id = p_version and v.state = 'pending-review' and v.reviewer_id = p_member
                   and not v.fallback_review and t.status = 'active' and m.status = 'active' and e.kind = 'dsh'
                   and not public.market_sha_revoked(p_tenant, v.archive_sha256))
$$;
revoke execute on function review_trial_admissible_internal(uuid, uuid, uuid) from public;
