-- 0014：成员单点登录（规格 016，ADR-0021）。
-- 成员默认不允许 SSO；租户管理员逐个开启。首次 SSO 登录绑定 (发行者, 主体) 的 HMAC，之后只认该绑定。
-- 应用角色对三列没有 insert / update 权限：只能经下面两个函数（限当前租户、非特权成员）写入。

alter table members add column sso_enabled boolean not null default false;
alter table members add column idp_issuer text check (idp_issuer is null or length(idp_issuer) between 1 and 255);
alter table members add column idp_subject_hmac text check (idp_subject_hmac is null or idp_subject_hmac ~ '^[0-9a-f]{64}$');
alter table members add constraint members_idp_pair check ((idp_issuer is null) = (idp_subject_hmac is null));
alter table members add constraint members_idp_unique unique (tenant_id, idp_issuer, idp_subject_hmac);
comment on column members.sso_enabled is 'L1 加密:否 是否允许单点登录（租户管理员逐个开启；特权成员恒为否）';
comment on column members.idp_issuer is 'L1 加密:否 已绑定的 IdP 发行者';
comment on column members.idp_subject_hmac is 'L2 加密:否 已绑定的 IdP 主体的 HMAC-SHA256（主体原值不落库）';

-- 纵深防御：成员一旦成为特权成员（租户管理员或平台管理员），SSO 自动关闭并解除绑定。
-- 应用层在同一事务中另行吊销会话并写审计（规格 016 AC6）。
create or replace function members_privileged_no_sso()
returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if (new.platform_admin or 'tenant_admin' = any(new.tenant_roles)) and new.sso_enabled then
    new.sso_enabled := false;
    new.idp_issuer := null;
    new.idp_subject_hmac := null;
  end if;
  return new;
end
$$;
create trigger members_privileged_no_sso
  before insert or update of tenant_roles, platform_admin, sso_enabled on members
  for each row execute function members_privileged_no_sso();

-- 首次 SSO 登录绑定：只在当前租户、成员状态正常、已开启 SSO、非特权、尚未绑定时写入；返回是否写入了一行。
create or replace function bind_member_idp(p_member uuid, p_issuer text, p_subject_hmac text)
returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  n integer;
begin
  if tid is null then
    raise exception 'bind_member_idp requires a tenant context';
  end if;
  update public.members
     set idp_issuer = p_issuer, idp_subject_hmac = p_subject_hmac
   where tenant_id = tid
     and id = p_member
     and status = 'active'
     and sso_enabled
     and not platform_admin
     and not ('tenant_admin' = any(tenant_roles))
     and idp_issuer is null
     and idp_subject_hmac is null;
  get diagnostics n = row_count;
  return n = 1;
end
$$;
revoke execute on function bind_member_idp(uuid, text, text) from public;
grant execute on function bind_member_idp(uuid, text, text) to guling_app;

-- 开启 / 关闭成员 SSO（限当前租户）：开启要求非特权；关闭同时解除绑定。返回变更前的状态与是否解除了绑定。
create or replace function set_member_sso(p_member uuid, p_enabled boolean)
returns table (before boolean, cleared boolean)
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  m record;
begin
  if tid is null then
    raise exception 'set_member_sso requires a tenant context';
  end if;
  select sso_enabled, idp_issuer, platform_admin, tenant_roles into m
    from public.members where tenant_id = tid and id = p_member for no key update;
  if not found then
    raise exception 'member not found' using errcode = 'P0002';
  end if;
  if p_enabled and (m.platform_admin or 'tenant_admin' = any(m.tenant_roles)) then
    raise exception 'privileged member' using errcode = 'P0001';
  end if;
  update public.members
     set sso_enabled = p_enabled,
         idp_issuer = case when p_enabled then idp_issuer else null end,
         idp_subject_hmac = case when p_enabled then idp_subject_hmac else null end
   where tenant_id = tid and id = p_member;
  return query select m.sso_enabled, (not p_enabled and m.idp_issuer is not null);
end
$$;
revoke execute on function set_member_sso(uuid, boolean) from public;
grant execute on function set_member_sso(uuid, boolean) to guling_app;
