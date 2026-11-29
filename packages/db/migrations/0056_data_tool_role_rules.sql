-- 0056：规格 056 包 A P1（原型期，2026-11-29）：数据插件逐工具 × 角色白名单。
-- 1. 新表 data_tool_role_rules：租户管理员为一个数据插件安装中的某个工具（服务器名 + 工具名）指定可用角色。按安装生效（覆盖的
--    所有空间），与空间的角色上限 / 收窄求交：只能收窄，不能放宽。没有规则行 = 维持原行为（只按空间的生效角色）；空数组 = 该工具
--    对全部角色不可用。规则跨版本保留（键不含归档杂凑）。
-- 2. data_tool_catalog（数据面定义者函数）增加输出列 tool_roles（该工具的规则，无规则为 null）；reveal_data_tool 同样增加
--    tool_roles，显示复判与调用使用同一规则。返回列变化须先删除再创建，授权随之重新授予 guling_dataplane。
-- 3. 规则变化触发 data_catalog_bump：数据面按目录代次缓存工具目录，规则变化后下一次 tools/list 与 tools/call 即重新读取。
-- 新列均为 L1，不含患者数据，不加密。只有 server（guling_app）读写，按租户 RLS；数据面只经上述定义者函数读到规则。

create table data_tool_role_rules (
  tenant_id uuid not null,
  install_id uuid not null,
  server text not null check (server ~ '^[a-z][a-z0-9_-]{0,31}$'),
  tool text not null check (tool ~ '^[A-Za-z0-9_-]{1,64}$'),
  roles text[] not null check (cardinality(roles) <= 16 and array_position(roles, null) is null),
  updated_by uuid not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, install_id, server, tool),
  foreign key (tenant_id, install_id) references plugin_installs (tenant_id, id) on delete cascade,
  foreign key (tenant_id, updated_by) references members (tenant_id, id)
);
comment on table data_tool_role_rules is '规格 056 P1：数据插件逐工具角色白名单（与空间角色上限 / 收窄求交，只能收窄）';
comment on column data_tool_role_rules.tenant_id is 'L1 加密:否 所属租户';
comment on column data_tool_role_rules.install_id is 'L1 加密:否 数据插件安装';
comment on column data_tool_role_rules.server is 'L1 加密:否 声明中的服务器名';
comment on column data_tool_role_rules.tool is 'L1 加密:否 工具名';
comment on column data_tool_role_rules.roles is 'L1 加密:否 可用该工具的空间角色（空数组：全部角色不可用；无行：不另限）';
comment on column data_tool_role_rules.updated_by is 'L1 加密:否 最近更新者（租户管理员）';
comment on column data_tool_role_rules.updated_at is 'L1 加密:否 最近更新时间';
alter table data_tool_role_rules enable row level security;
alter table data_tool_role_rules force row level security;
create policy tenant_isolation on data_tool_role_rules
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on data_tool_role_rules to guling_app;

-- A rule change bumps the install's catalog generation (the data plane caches catalogs per generation).
create trigger data_catalog_bump after insert or update or delete on data_tool_role_rules for each row execute function data_catalog_bump();

drop function data_tool_catalog(text, text);
-- The confirmed catalog of the credential's own mount (0028), plus each tool's role rule (null = no rule). Tenant, install,
-- hash and server are still derived from the mount row, never taken from the caller (security L8).
create function data_tool_catalog(p_credential_hash text, p_mount text)
returns table (tool text, declared jsonb, confirmed jsonb, observed jsonb, signature bytea, generation bigint, tool_roles text[])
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
  return query select t.tool, t.declared, t.confirmed, t.observed, t.observed_signature, a.generation, rr.roles
    from public.data_tools t
    left join public.data_tool_role_rules rr on rr.tenant_id = t.tenant_id and rr.install_id = t.install_id and rr.server = t.server and rr.tool = t.tool
    where t.tenant_id = a.tenant_id and t.install_id = a.install_id and t.archive_sha256 = a.archive_sha256 and t.server = a.server
      and t.state = 'confirmed' and t.confirmed_signature = t.observed_signature
    order by t.tool;
end
$$;
revoke execute on function data_tool_catalog(text, text) from public;
grant execute on function data_tool_catalog(text, text) to guling_dataplane;

drop function reveal_data_tool(uuid, text, text);
-- 0045's definition plus `tool_roles` (the tool's role rule, null = no rule): the reveal re-check applies the same rule.
create function reveal_data_tool(p_session uuid, p_mount text, p_tool text)
returns table (
  install_id uuid, entry_id uuid, version_source text, version_id uuid, archive_sha256 bytea, server text, kernel_version text,
  ceiling_roles text[], roles text[], refusal text,
  declared jsonb, confirmed jsonb, observed jsonb, signature bytea, tool_roles text[]
)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  ss record;
  m record;
  i record;
  r record;
  sr record;
  t record;
  v_refusal text;
  v_tool_roles text[];
begin
  if tid is null or p_mount is null or p_mount !~ '^[a-z2-7]{16}$' or p_tool is null or p_tool !~ '^[A-Za-z0-9_-]{1,64}$' then
    return;
  end if;
  select x.tenant_id, x.id, x.space_id into ss from public.sessions x where x.tenant_id = tid and x.id = p_session;
  if not found then
    return;
  end if;
  select * into m from public.session_data_mounts x where x.tenant_id = tid and x.session_id = p_session and x.mount_id = p_mount;
  if not found then
    return;
  end if;
  select x.id, x.scope, x.space_id, x.entry_id, x.package_name, x.archive_sha256 into i
  from public.plugin_installs x where x.tenant_id = tid and x.id = m.install_id and x.kind = 'install';
  select x.* into r from public.data_plugin_runtime x
  where x.tenant_id = tid and x.install_id = m.install_id and x.archive_sha256 = m.archive_sha256 and x.server = m.server and x.tier = 'personal';
  select x.ceiling_roles, x.roles into sr from public.data_plugin_space_roles x
  where x.tenant_id = tid and x.install_id = m.install_id and x.space_id = ss.space_id;
  if i.id is null then
    v_refusal := 'data-plugin-unavailable';
  elsif i.scope = 'member' or (i.scope = 'space' and i.space_id is distinct from ss.space_id) then
    v_refusal := 'data-plugin-unavailable';
  elsif exists (select 1 from public.plugin_installs d where d.tenant_id = tid and d.kind = 'disable' and d.scope = 'space'
                and d.space_id = ss.space_id and d.package_name = i.package_name) then
    v_refusal := 'data-plugin-unavailable';
  elsif public.market_sha_revoked(tid, m.archive_sha256) then
    v_refusal := 'data-plugin-unavailable';
  elsif r.sandbox_key is null then
    v_refusal := case when i.archive_sha256 is distinct from m.archive_sha256 then 'data-version-retired' else 'data-plugin-unavailable' end;
  elsif r.state = 'stopped' or (r.retire_after is not null and r.retire_after <= pg_catalog.now()) then
    v_refusal := 'data-version-retired';
  elsif r.state <> 'ready' and r.state <> 'draining' or r.leak_reported_at is not null then
    v_refusal := 'data-plugin-unavailable';
  elsif exists (select 1 from public.data_plugin_bindings b join public.data_sources ds on ds.tenant_id = b.tenant_id and ds.id = b.data_source_id
                where b.tenant_id = tid and b.install_id = m.install_id and b.server = m.server and ds.state <> 'active') then
    v_refusal := 'data-plugin-unavailable';
  end if;
  select x.declared, x.confirmed, x.observed, x.observed_signature into t from public.data_tools x
  where x.tenant_id = tid and x.install_id = m.install_id and x.archive_sha256 = m.archive_sha256 and x.server = m.server and x.tool = p_tool
    and x.state = 'confirmed' and x.confirmed_signature = x.observed_signature;
  select rr.roles into v_tool_roles from public.data_tool_role_rules rr
  where rr.tenant_id = tid and rr.install_id = m.install_id and rr.server = m.server and rr.tool = p_tool;
  return query select m.install_id, i.entry_id, m.version_source, m.version_id, m.archive_sha256, m.server, m.kernel_version,
    sr.ceiling_roles, sr.roles, v_refusal, t.declared, t.confirmed, t.observed, t.observed_signature, v_tool_roles;
end
$$;
revoke execute on function reveal_data_tool(uuid, text, text) from public;
grant execute on function reveal_data_tool(uuid, text, text) to guling_dataplane;
