-- 0010：工具总线的单次上下文查询（规格 010 AC9，NFR-PERF-002）。
-- 与 auth_kernel_credential（迁移 0004）同一闸门：凭据未吊销、未到期；成员、空间、租户为 active；会话为 starting / active。
-- 额外返回 PEP 判定所需的会话用途、成员在该空间的角色与空间配置，把每次工具调用的 5–7 次往返合并为 1 次。
-- 不缓存：凭据吊销、成员停用、离开空间都在下一次调用即时生效。没有空间成员关系时不返回任何行（拒绝）。
-- PL/pgSQL rather than SQL: a security-definer SQL function is never inlined and re-plans its six-way join on
-- every call (≈ 8 ms planning); PL/pgSQL caches the plan per connection.
create function auth_tool_context(p_credential_hash text)
returns table (tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid, purpose text, space_roles text[], config jsonb)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return query
  select c.tenant_id, c.member_id, c.space_id, c.session_id, c.instance_id, c.parent_session_id, ss.purpose, sm.roles, s.config
  from public.kernel_credentials c
  join public.members m on m.tenant_id = c.tenant_id and m.id = c.member_id
  join public.spaces s on s.tenant_id = c.tenant_id and s.id = c.space_id
  join public.tenants t on t.id = c.tenant_id
  join public.sessions ss on ss.tenant_id = c.tenant_id and ss.id = c.session_id
  join public.space_members sm on sm.tenant_id = c.tenant_id and sm.space_id = c.space_id and sm.member_id = c.member_id
  where c.credential_hash = p_credential_hash and c.revoked_at is null and c.expires_at > pg_catalog.now()
    and m.status = 'active' and s.status = 'active' and t.status = 'active'
    and ss.status in ('starting', 'active') and ss.expires_at > pg_catalog.now();
end
$$;
revoke execute on function auth_tool_context(text) from public;
grant execute on function auth_tool_context(text) to guling_app;
