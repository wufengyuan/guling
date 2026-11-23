-- 0044：规格 024（步骤 4.10a）安全复审修订。
-- 1. 复审 5：数据平面不再读取 sessions.l3_wrapped_at（它不需要；只有 server 的路由锁与模型网关的定义者函数使用）。
-- 2. 复审 5：l3_wrapped_at 一经写入不可清除（触发器拒绝"非空 → 空"）。
-- 3. 复审 2：跨租户清扫函数 ops_l3_wrapped_sessions（只返回 id，走部分索引 sessions_l3_wrapped），供 server 启动与定期
--    清扫执行路由锁；只授予 guling_app。
-- 4. 复审 2（纵深防御）：auth_model_instance 增加输出列 l3_wrapped——实例上有收到过方式 B 的活动会话；模型网关据此拒绝
--    目标可能出域的请求。以 0032 的定义为基线，只增加这一列。
-- 无新表列；新输出列不含 L3（布尔），不在规格 020 的加密列清单中。

revoke select (l3_wrapped_at) on sessions from guling_dataplane;

create function sessions_l3_wrapped_keep() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.l3_wrapped_at is not null and new.l3_wrapped_at is null then
    raise exception 'l3-wrapped-immutable' using errcode = '23514';
  end if;
  return new;
end
$$;
create trigger sessions_l3_wrapped_keep before update of l3_wrapped_at on sessions
  for each row execute function sessions_l3_wrapped_keep();

create function ops_l3_wrapped_sessions(p_limit integer)
returns table (tenant_id uuid, id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select s.tenant_id, s.id from public.sessions s
  where s.l3_wrapped_at is not null and s.status in ('starting', 'active')
  order by s.tenant_id, s.space_id
  limit least(greatest(coalesce(p_limit, 1), 1), 1000)
$$;
revoke execute on function ops_l3_wrapped_sessions(integer) from public;
grant execute on function ops_l3_wrapped_sessions(integer) to guling_app;

drop function auth_model_instance(text, integer);
create function auth_model_instance(p_instance_id text, p_grace_seconds integer)
returns table (tenant_id uuid, egress_allowed boolean, trial boolean, instance_class text, domain_only boolean, host_id text, turn_window_open boolean,
               kernel_version text, composition_hash bytea, member_id uuid, space_id uuid, model_key_alg text, legacy_ok boolean, l3_wrapped boolean)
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
                     and w.l3_wrapped_at is not null and w.status in ('starting', 'active'))
    from public.kernel_instances i join public.tenants t on t.id = i.tenant_id cross join public.platform_crypto_suite p
    where i.id = p_instance_id and i.status in ('starting', 'ready', 'draining') and t.status = 'active';
end
$$;
revoke execute on function auth_model_instance(text, integer) from public;
grant execute on function auth_model_instance(text, integer) to guling_gateway;
