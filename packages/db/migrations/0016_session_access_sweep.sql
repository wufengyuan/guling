-- 0016：会话清扫增加"已不能进入空间"的条件（规格 017 安全审查 L4）。
-- 会话（starting / active）的成员在该空间既没有成员关系、也没有有效临时授权（数据库时间）时，与成员、空间、租户停用一样
-- 由清扫关闭（reason access-ended）。访问本身已由 auth_tool_context 与接口层的空间检查即时拒绝，清扫只释放实例槽位、
-- 吊销凭据并让会话进入终态。只返回定位字段，模板同 0004。
create or replace function ops_sessions_to_close(p_limit integer)
returns table (tenant_id uuid, id uuid, reason text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select ss.tenant_id, ss.id,
         case when ss.expires_at <= pg_catalog.now() then 'expired' else 'access-ended' end
  from public.sessions ss
  join public.members m on m.tenant_id = ss.tenant_id and m.id = ss.member_id
  join public.spaces s on s.tenant_id = ss.tenant_id and s.id = ss.space_id
  join public.tenants t on t.id = ss.tenant_id
  where ss.status in ('starting', 'active')
    and (ss.expires_at <= pg_catalog.now() or m.status <> 'active' or s.status <> 'active' or t.status <> 'active'
      or (not exists (select 1 from public.space_members sm
                       where sm.tenant_id = ss.tenant_id and sm.space_id = ss.space_id and sm.member_id = ss.member_id)
          and not exists (select 1 from public.space_grants g
                           where g.tenant_id = ss.tenant_id and g.space_id = ss.space_id and g.member_id = ss.member_id
                             and g.status = 'approved' and g.starts_at <= pg_catalog.now() and g.expires_at > pg_catalog.now())))
  order by ss.expires_at
  limit least(greatest(p_limit, 1), 1000)
$$;
revoke execute on function ops_sessions_to_close(integer) from public;
grant execute on function ops_sessions_to_close(integer) to guling_app;
