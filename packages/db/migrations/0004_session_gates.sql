-- 0004：规格 003 审查修复——凭据以会话存活为前提；跨租户清扫待关闭会话；自由文本列定为 L3

-- 会话凭据只在其会话仍在创建中（starting：DSH 在 session/new 期间就会连接工具总线）或 active、且未到期时有效：
-- 吊销失败时这道闸门仍然拒绝（失败即拒绝）。创建失败的回滚会吊销凭据并把会话标为 closed。
create or replace function auth_kernel_credential(p_credential_hash text)
returns table (tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select c.tenant_id, c.member_id, c.space_id, c.session_id, c.instance_id, c.parent_session_id
  from public.kernel_credentials c
  join public.members m on m.tenant_id = c.tenant_id and m.id = c.member_id
  join public.spaces s on s.tenant_id = c.tenant_id and s.id = c.space_id
  join public.tenants t on t.id = c.tenant_id
  join public.sessions ss on ss.tenant_id = c.tenant_id and ss.id = c.session_id
  where c.credential_hash = p_credential_hash and c.revoked_at is null and c.expires_at > pg_catalog.now()
    and m.status = 'active' and s.status = 'active' and t.status = 'active'
    and ss.status in ('starting', 'active') and ss.expires_at > pg_catalog.now()
$$;
revoke execute on function auth_kernel_credential(text) from public;
grant execute on function auth_kernel_credential(text) to guling_app;

-- 后台清扫：跨租户列出应关闭的 active 会话（到期，或成员、空间、租户已停用）。只返回定位所需字段。
create function ops_sessions_to_close(p_limit integer)
returns table (tenant_id uuid, id uuid, reason text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select ss.tenant_id, ss.id,
         case when ss.expires_at <= pg_catalog.now() then 'expired' else 'access-ended' end
  from public.sessions ss
  join public.members m on m.tenant_id = ss.tenant_id and m.id = ss.member_id
  join public.spaces s on s.tenant_id = ss.tenant_id and s.id = ss.space_id
  join public.tenants t on t.id = ss.tenant_id
  where ss.status = 'active'
    and (ss.expires_at <= pg_catalog.now() or m.status <> 'active' or s.status <> 'active' or t.status <> 'active')
  order by ss.expires_at
  limit least(greatest(p_limit, 1), 1000)
$$;
revoke execute on function ops_sessions_to_close(integer) from public;
grant execute on function ops_sessions_to_close(integer) to guling_app;

create index sessions_active_expiry on sessions (expires_at) where status = 'active';

-- 自由文本可能含姓名、证件号等 L3 数据（数据分级见 docs/08-compliance）。列级加密随步骤 4.3（OpenBao 信封加密）落地，
-- 在此之前作为残余风险登记于规格 003 设计文档。
comment on column sessions.title is 'L3 加密:否 会话标题（取自首条消息；命中敏感规则时改用占位标题；列级加密见步骤 4.3）';
comment on column session_events.payload is 'L3 加密:否 标准化事件载荷（含用户消息、模型回复与工具输出原文；凭据已脱敏；列级加密见步骤 4.3）';
