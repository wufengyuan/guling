-- 0072：租户的工作台导航样式（规格 057 P0 第二部分「医院版工作台外壳」，原型期，2026-11-30）。
-- standard = DSH 式侧栏（缺省，非医院租户不变）；hospital = 「医院版导航」（新建任务、我的患者、重点关注、定时任务、资料库、
-- 更多、空间、任务历史）。只影响工作台的界面排列，不参与任何权限、出域或数据范围判断。
-- 写入只经函数（与 set_tenant_egress 同样做法：tenants 没有该列的列级授权，函数只改当前租户上下文的那一行）。
-- 读取沿用 0001 对 tenants 的表级 select 授权。

alter table tenants
  add column workbench_nav text not null default 'standard' check (workbench_nav in ('standard', 'hospital'));
comment on column tenants.workbench_nav is 'L1 加密:否 工作台导航样式：standard（DSH 式，缺省）/ hospital（医院版导航；规格 057）';

create or replace function set_tenant_workbench_nav(p_nav text)
returns text
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  before text;
begin
  if tid is null then
    raise exception 'set_tenant_workbench_nav requires a tenant context';
  end if;
  -- FOR NO KEY UPDATE: compatible with the audit table's KEY SHARE on tenants (see 0013).
  select workbench_nav into before from public.tenants where id = tid for no key update;
  if not found then
    raise exception 'tenant not found';
  end if;
  update public.tenants set workbench_nav = p_nav where id = tid;
  return before;
end
$$;
revoke execute on function set_tenant_workbench_nav(text) from public;
grant execute on function set_tenant_workbench_nav(text) to guling_app;
