-- 0045：规格 024 批次 B（步骤 4.10b）：执行者的 L3 数据访问。
-- 1. AC28（数据沙箱分层）：data_plugin_runtime.tier（personal / executor）。同一（安装、杂凑、服务器）在两个层级各有一个
--    沙箱；唯一约束改为含层级。既有行为 personal（沙箱键不变，无需重建）。
-- 2. AC26：auth_data_mount 接受执行者凭据——凭据绑定租户自己的执行者池实例、执行者 running 且未过截止时间、未标记不可核验、
--    父会话 active；挂载取子会话自己的 session_data_mounts 行（server 在开执行者会话时从父会话复制并按委派工具过滤），且父会话
--    当时仍有同一挂载与同一归档（AC27 审查修订 M6：逐次复判、撤销即拒绝）；运行时行取执行者层。其余判定（安装、空间停用、
--    吊销、运行状态、绑定数据源、角色）与个人实例相同，逐次生效。以 0033 的定义为基线。
-- 3. reveal_data_tool（规格 023）：只看个人层的运行时行（显示只属于根会话）。以 0038 的定义为基线。
-- 4. AC27（M6）：auth_model_instance 增加输出列 executor_l3_served——执行者池实例上有已交出 L3 的执行者（执行者未结束或其
--    子会话仍在）；模型网关对这类实例的可能出域请求拒绝。以 0044 的定义为基线。
-- 新列 tier 为 L1，不含 L3，不加密（不在规格 020 的加密列清单中）。

alter table data_plugin_runtime add column tier text not null default 'personal' check (tier in ('personal', 'executor'));
comment on column data_plugin_runtime.tier is 'L1 加密:否 沙箱层级（personal：为个人实例会话服务；executor：只为执行者会话服务；规格 024 AC28，纵深防御）';
do $$
declare
  c text;
begin
  select conname into c from pg_catalog.pg_constraint where conrelid = 'public.data_plugin_runtime'::regclass and contype = 'u';
  execute pg_catalog.format('alter table public.data_plugin_runtime drop constraint %I', c);
end
$$;
alter table data_plugin_runtime add constraint data_plugin_runtime_server_tier_key unique (tenant_id, install_id, archive_sha256, server, tier);

create or replace function auth_data_mount(p_credential_hash text, p_mount text)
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
  v_tier text;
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
  where k.credential_hash = p_credential_hash and public.credential_hash_ok(k.hash_alg, k.created_at) and k.revoked_at is null and k.expires_at > pg_catalog.now()
    and mb.status = 'active' and s.status = 'active' and t.status = 'active'
    and ss.status in ('starting', 'active') and ss.expires_at > pg_catalog.now()
    and (exists (select 1 from public.space_members sm where sm.tenant_id = k.tenant_id and sm.space_id = k.space_id and sm.member_id = k.member_id)
         or exists (select 1 from public.space_grants g where g.tenant_id = k.tenant_id and g.space_id = k.space_id and g.member_id = k.member_id
                    and g.status = 'approved' and g.starts_at <= pg_catalog.now() and g.expires_at > pg_catalog.now()));
  if not found then
    return;
  end if;
  if c.parent_session_id is not null then
    -- Executor credential (AC26): only on an executor-pool instance of the tenant, while its executor runs (before the
    -- deadline, verifiable) and its parent is active; the executor tier's sandbox serves it (AC28).
    if not exists (select 1 from public.kernel_instances ki where ki.tenant_id = c.tenant_id and ki.id = c.instance_id
                   and ki.instance_class = 'executor' and ki.status in ('starting', 'ready', 'draining'))
       or not exists (select 1 from public.executor_tasks x where x.tenant_id = c.tenant_id and x.child_session_id = c.session_id
                      and x.parent_session_id = c.parent_session_id and x.status = 'running' and x.deadline_at > pg_catalog.now()
                      and x.unverifiable_at is null)
       or not exists (select 1 from public.sessions p where p.tenant_id = c.tenant_id and p.id = c.parent_session_id
                      and p.parent_session_id is null and p.status = 'active' and p.expires_at > pg_catalog.now()) then
      return;
    end if;
    v_tier := 'executor';
  else
    v_tier := 'personal';
  end if;
  select * into m from public.session_data_mounts x where x.tenant_id = c.tenant_id and x.session_id = c.session_id and x.mount_id = p_mount;
  if not found then
    return;
  end if;
  -- AC27 (review M6): an executor's mount is re-judged on every call against its parent's current mount (same archive).
  if v_tier = 'executor' and not exists (select 1 from public.session_data_mounts pm where pm.tenant_id = c.tenant_id
                                         and pm.session_id = c.parent_session_id and pm.mount_id = p_mount and pm.archive_sha256 = m.archive_sha256) then
    return;
  end if;
  select x.id, x.scope, x.space_id, x.entry_id, x.package_name, x.archive_sha256 into i
  from public.plugin_installs x where x.tenant_id = c.tenant_id and x.id = m.install_id and x.kind = 'install';
  select x.* into r from public.data_plugin_runtime x
  where x.tenant_id = c.tenant_id and x.install_id = m.install_id and x.archive_sha256 = m.archive_sha256 and x.server = m.server and x.tier = v_tier;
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

create or replace function reveal_data_tool(p_session uuid, p_mount text, p_tool text)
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
  return query select m.install_id, i.entry_id, m.version_source, m.version_id, m.archive_sha256, m.server, m.kernel_version,
    sr.ceiling_roles, sr.roles, v_refusal, t.declared, t.confirmed, t.observed, t.observed_signature;
end
$$;

drop function auth_model_instance(text, integer);
create function auth_model_instance(p_instance_id text, p_grace_seconds integer)
returns table (tenant_id uuid, egress_allowed boolean, trial boolean, instance_class text, domain_only boolean, host_id text, turn_window_open boolean,
               kernel_version text, composition_hash bytea, member_id uuid, space_id uuid, model_key_alg text, legacy_ok boolean, l3_wrapped boolean, executor_l3_served boolean)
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
           i.kernel_version, i.composition_hash, i.member_id, i.space_id, i.model_key_alg,
           (p.suite = 'intl' or (i.model_key_alg = 'ed25519' and p.switched_at is not null and pg_catalog.now() < p.switched_at + interval '24 hours')),
           exists (select 1 from public.sessions w
                   where w.tenant_id = i.tenant_id and w.instance_id = i.id
                     and w.l3_wrapped_at is not null and w.status in ('starting', 'active')),
           exists (select 1 from public.executor_tasks x join public.sessions cs on cs.tenant_id = x.tenant_id and cs.id = x.child_session_id
                   where x.tenant_id = i.tenant_id and cs.instance_id = i.id and x.l3_served_at is not null
                     and (x.status in ('starting', 'running', 'sealing') or cs.status in ('starting', 'active')))
    from public.kernel_instances i join public.tenants t on t.id = i.tenant_id cross join public.platform_crypto_suite p
    where i.id = p_instance_id and i.status in ('starting', 'ready', 'draining') and t.status = 'active';
end
$$;
revoke execute on function auth_model_instance(text, integer) from public;
grant execute on function auth_model_instance(text, integer) to guling_gateway;
