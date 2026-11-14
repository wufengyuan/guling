-- 0013：修复 set_tenant_egress 的锁级别（规格 013 实现缺陷，步骤 3.5 冒烟发现）。
-- 0012 用 `for update` 锁租户行；同一租户的其他事务在审计触发器中先取得审计咨询锁，随后审计表对 tenants 的外键检查
-- 需要该行的 KEY SHARE 锁，与 FOR UPDATE 冲突——而本函数接下来的审计写入又在等那把咨询锁：死锁（40P01）。
-- FOR NO KEY UPDATE 与 KEY SHARE 兼容（只改非键列），消除这一环。
create or replace function set_tenant_egress(p_allowed boolean)
returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  before boolean;
begin
  if tid is null then
    raise exception 'set_tenant_egress requires a tenant context';
  end if;
  select egress_allowed into before from public.tenants where id = tid for no key update;
  if not found then
    raise exception 'tenant not found';
  end if;
  update public.tenants set egress_allowed = p_allowed where id = tid;
  return before;
end
$$;
revoke execute on function set_tenant_egress(boolean) from public;
grant execute on function set_tenant_egress(boolean) to guling_app;
