-- 0002：内核会话凭据最长有效期；原子化登录失败计数（规格 002 安全审查修复）

alter table kernel_credentials add column expires_at timestamptz not null default (now() + interval '7 days');
comment on column kernel_credentials.expires_at is 'L1 加密:否 最长有效期（默认 7 天）；到期须新建会话或经轮换签发';

create or replace function auth_kernel_credential(p_credential_hash text)
returns table (tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select c.tenant_id, c.member_id, c.space_id, c.session_id, c.instance_id, c.parent_session_id
  from public.kernel_credentials c
  join public.members m on m.tenant_id = c.tenant_id and m.id = c.member_id
  join public.spaces s on s.tenant_id = c.tenant_id and s.id = c.space_id
  join public.tenants t on t.id = c.tenant_id
  where c.credential_hash = p_credential_hash and c.revoked_at is null and c.expires_at > pg_catalog.now()
    and m.status = 'active' and s.status = 'active' and t.status = 'active'
$$;
revoke execute on function auth_kernel_credential(text) from public;
grant execute on function auth_kernel_credential(text) to guling_app;
