-- 规格 051 修订（2026-11-29，原型期）：第三方 DSH 插件的设置页。
-- （1）member_plugin_settings：成员在插件设置页保存的配置，按（租户、成员、插件包、插件行）保存。值由古灵的 configEditor 提供者
--     在成员自己的个人 / 创作实例中记录，server 经应用隧道读取后写入；下次启动写入古灵最后一层补丁。只含普通数据：不含任何
--     密钥（页面填写的 API Key 与口令类值在实例内即被拒绝，server 再次拒绝），模型端点键只存空值（启动时由古灵层指向模型网关），
--     写入前过 sensitiveFindings，命中即不保存。
-- （2）kernel_instances.app_active_at：成员经插件界面操作个人 / 创作实例的最近时间（server 转发非 GET 插件请求时更新，
--     每实例最多每 15 秒一次）。auth_model_instance 的回合窗口另计"插件界面操作后 5 分钟"：插件从自己的界面发起的模型请求
--     （如匿名化批次的模型识别）也只在成员正在使用时放行（规格 040 AC14 / R103 的同一原则，此为其放宽，规格 051 修订
--     2026-11-29 记为 P1 复核项），仍经模型网关的授权、限流、EgressGuard 与审计。

create table member_plugin_settings (
  tenant_id uuid not null,
  member_id uuid not null,
  package_name text not null check (package_name ~ '^(@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$' and length(package_name) <= 214 and package_name !~ '^@deepseek-ai/'),
  row_id text not null check (row_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' and row_id !~ '^guling-'),
  package_version text not null check (package_version ~ '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$' and length(package_version) <= 64),
  config jsonb not null check (jsonb_typeof(config) = 'object' and pg_column_size(config) <= 32768),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, member_id, package_name, row_id),
  foreign key (tenant_id, member_id) references members (tenant_id, id) on delete cascade
);
comment on table member_plugin_settings is '规格 051 修订 2026-11-29：成员在第三方 DSH 插件设置页保存的配置（不含密钥）';
comment on column member_plugin_settings.tenant_id is 'L1 加密:否 所属租户';
comment on column member_plugin_settings.member_id is 'L1 加密:否 成员';
comment on column member_plugin_settings.package_name is 'L1 加密:否 插件根包名';
comment on column member_plugin_settings.row_id is 'L1 加密:否 插件行 id（插件自己的行，不是基础行）';
comment on column member_plugin_settings.package_version is 'L1 加密:否 保存时的插件版本';
comment on column member_plugin_settings.config is 'L1 加密:否 插件配置（成员填写的普通数据；不含密钥，模型端点只存空值；写入前过 sensitiveFindings，命中即拒绝）';
comment on column member_plugin_settings.updated_at is 'L1 加密:否 最后修改时间';
alter table member_plugin_settings enable row level security;
alter table member_plugin_settings force row level security;
create policy tenant_isolation on member_plugin_settings
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on member_plugin_settings to guling_app;

alter table kernel_instances add column app_active_at timestamptz;
comment on column kernel_instances.app_active_at is 'L1 加密:否 成员经插件界面操作该实例的最近时间（模型回合窗口另计其后 5 分钟；规格 051 修订 2026-11-29）';
-- guling_app already holds table-level UPDATE on kernel_instances (0003), which covers the new column.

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
           or coalesce(i.last_turn_ended_at > pg_catalog.now() - pg_catalog.make_interval(secs => p_grace_seconds), false)
           or coalesce(i.instance_class in ('personal', 'authoring') and i.app_active_at > pg_catalog.now() - interval '5 minutes', false),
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
