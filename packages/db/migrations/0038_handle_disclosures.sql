-- 0038：句柄披露记录与显示预算（规格 023 AC2 / AC9 / AC15 / AC16，ADR-0028；设计"数据改动"原写 0023，已被占用，取 4.8 之后的空号 0038）。
-- handle_disclosures：data-plane 在读调用的结果交出之前、与映射同一条语句登记"某句柄已按某会话当时的权限交给该会话"；
-- 显示时只认本会话近 24 小时的披露。handle_reveal_budget：每成员每句柄的最近计入时间（去重预算，重启后不清零）。
-- 两表只授予 guling_dataplane（server 与其他服务角色无任何权限），都不含 L3，不在规格 020 的加密列清单中。
-- 另：数据平面对显示上下文所需列的列级 select（session_events 不含 payload；kernel_instances 的类别与试跑标记；
-- kernel_credentials 的父会话列，用于"根会话"判定，规格 024 增加 sessions.parent_session_id 后两者都判定），
-- 以及数据插件工具的显示复判函数 reveal_data_tool（只读，security definer，租户取自 app.tenant_id）。
-- auth_tool_context 不重建：显示上下文是数据平面在租户上下文中的普通查询（设计"显示服务"），规格 039 / 043 / 044 的基线不变。

-- ── 披露记录 ────────────────────────────────────────────────────
create table handle_disclosures (
  tenant_id uuid not null,
  session_id uuid not null,
  handle text not null check (handle ~ '^h_[a-z2-7]{20}$'),
  connector text not null check (connector ~ '^[a-z][a-z0-9-]{1,30}$'),
  tool text not null check (tool ~ '^[A-Za-z0-9_.-]{1,120}$'),
  scope text not null check (scope in ('own', 'space')),
  identifying_args boolean not null,
  grant_id uuid,
  break_glass_id uuid,
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  -- 文本复合主键（同 0011 entity_handles 的例外理由：它本身就是查找键）。
  primary key (tenant_id, session_id, handle, connector, tool, scope, identifying_args),
  foreign key (tenant_id, session_id) references sessions (tenant_id, id) on delete cascade,
  check (break_glass_id is null or scope = 'space'),
  check (last_at >= first_at)
);
comment on table handle_disclosures is '句柄披露记录：某句柄已按某会话当时的权限交给该会话（规格 023 AC2，ADR-0028）';
comment on column handle_disclosures.tenant_id is 'L1 加密:否 所属租户（RLS 键）';
comment on column handle_disclosures.session_id is 'L1 加密:否 披露给的会话（会话清理时级联删除）';
comment on column handle_disclosures.handle is 'L2 加密:否 句柄 h_…（不可逆假名，同 entity_handles.handle）';
comment on column handle_disclosures.connector is 'L1 加密:否 产生它的连接器（数据插件为 dp-<安装杂凑前缀>）';
comment on column handle_disclosures.tool is 'L1 加密:否 产生它的工具（连接器内名称；数据插件为总线内部名 dp.<挂载 id>.<工具名>）';
comment on column handle_disclosures.scope is 'L1 加密:否 披露时的数据范围 own / space';
comment on column handle_disclosures.identifying_args is 'L1 加密:否 原调用 PDP 输入的 identifyingArgs（显示时按原值重判，安全审查 L3）';
comment on column handle_disclosures.grant_id is 'L1 加密:否 披露时成员关系来自的临时授权（可空）';
comment on column handle_disclosures.break_glass_id is 'L1 加密:否 范围被紧急访问提升时的紧急访问 id（可空，只与 scope = space 同用）';
comment on column handle_disclosures.first_at is 'L1 加密:否 首次披露（数据库时间）';
comment on column handle_disclosures.last_at is 'L1 加密:否 最近披露（数据库时间，每次披露都更新，无精度放宽）';
alter table handle_disclosures enable row level security;
alter table handle_disclosures force row level security;
create policy tenant_isolation on handle_disclosures
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
-- 只授予数据平面：登记（insert，冲突时只更新 last_at）与读取；没有 delete（随会话清理级联删除）。
grant select, insert on handle_disclosures to guling_dataplane;
grant update (last_at) on handle_disclosures to guling_dataplane;

-- ── 显示预算（去重句柄，规格 023 AC9 / 安全审查 M3）──────────────
create table handle_reveal_budget (
  tenant_id uuid not null,
  member_id uuid not null,
  handle text not null check (handle ~ '^h_[a-z2-7]{20}$'),
  counted_at timestamptz not null default now(),
  primary key (tenant_id, member_id, handle),
  foreign key (tenant_id, member_id) references members (tenant_id, id) on delete cascade
);
comment on table handle_reveal_budget is '句柄显示的去重预算：每成员每句柄最近一次计入预算的时间（规格 023 AC9）';
comment on column handle_reveal_budget.tenant_id is 'L1 加密:否 所属租户（RLS 键）';
comment on column handle_reveal_budget.member_id is 'L1 加密:否 显示者';
comment on column handle_reveal_budget.handle is 'L2 加密:否 句柄 h_…（不可逆假名）';
comment on column handle_reveal_budget.counted_at is 'L1 加密:否 最近一次计入预算的时间（数据库时间；超过 24 小时的行由维护任务删除）';
create index handle_reveal_budget_recent on handle_reveal_budget (tenant_id, counted_at);
alter table handle_reveal_budget enable row level security;
alter table handle_reveal_budget force row level security;
create policy tenant_isolation on handle_reveal_budget
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on handle_reveal_budget to guling_dataplane;
grant update (counted_at) on handle_reveal_budget to guling_dataplane;

-- ── 显示上下文所需的列级读授权（规格 019 矩阵增补）──────────────
-- 人工轮次信号（AC9 no-human-turn）：只读类型与时间，不含 payload。
grant select (tenant_id, session_id, seq, type, created_at) on session_events to guling_dataplane;
-- 实例类别允许清单（AC16）：会话所在实例的类别与试跑标记。
grant select (tenant_id, id, instance_class, trial) on kernel_instances to guling_dataplane;
-- 根会话判定（AC16）：凭据上的父会话列（不含 credential_hash）。
grant select (tenant_id, session_id, parent_session_id) on kernel_credentials to guling_dataplane;

-- ── 数据插件工具的显示复判（AC15，设计"规格修订"第 2 小节）──────────
-- 与 auth_data_mount 相同的拒绝判定，但以（会话、挂载）定位、不要求会话凭据与会话状态（会话已关闭仍可按当前权限复判）；
-- 工具只在确认状态且确认签名与观察签名一致时返回。租户取自 app.tenant_id（数据平面在租户上下文中调用），他租户不可达。
create function reveal_data_tool(p_session uuid, p_mount text, p_tool text)
returns table (
  install_id uuid, entry_id uuid, version_source text, version_id uuid, archive_sha256 bytea, server text, kernel_version text,
  ceiling_roles text[], roles text[], refusal text,
  declared jsonb, confirmed jsonb, observed jsonb, signature bytea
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
  where x.tenant_id = tid and x.install_id = m.install_id and x.archive_sha256 = m.archive_sha256 and x.server = m.server;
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
  return query select m.install_id, i.entry_id, m.version_source, m.version_id, m.archive_sha256, m.server, m.kernel_version,
    sr.ceiling_roles, sr.roles, v_refusal, t.declared, t.confirmed, t.observed, t.observed_signature;
end
$$;
revoke execute on function reveal_data_tool(uuid, text, text) from public;
grant execute on function reveal_data_tool(uuid, text, text) to guling_dataplane;
