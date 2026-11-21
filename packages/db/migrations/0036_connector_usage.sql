-- 0036：统计型连接器的每日计数（规格 027 AC9，安全审查 M5；设计"数据改动"原写 0026，已被占用，按协调者分配取 0036）。
-- data-plane 在调用统计型连接器之前，以一条语句为（租户、连接器、当天、成员）与（租户、连接器、当天、租户整体）各加一；
-- 失败即拒绝。只有 guling_dataplane 可读写，按租户 RLS；保留 31 天（每天首次计数时删除同一租户 31 天前的行）。
-- 不含会话标识，会话清理不涉及；成员删除随 5.3（规格 032）。

create table connector_usage (
  tenant_id uuid not null references tenants (id),
  connector text not null check (connector ~ '^[a-z][a-z0-9-]{1,30}$'),
  day date not null,
  subject text not null check (subject = 'tenant' or subject ~ '^member:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  calls integer not null default 0 check (calls >= 0),
  narrow integer not null default 0 check (narrow >= 0),
  primary key (tenant_id, connector, day, subject)
);
comment on table connector_usage is '统计型连接器的每日调用与过窄查询计数（规格 027 AC9）';
comment on column connector_usage.tenant_id is 'L1 加密:否 所属租户（RLS 键）';
comment on column connector_usage.connector is 'L0 加密:否 连接器名（部署声明为统计型的连接器，如 lake）';
comment on column connector_usage.day is 'L1 加密:否 计数日（UTC）';
comment on column connector_usage.subject is 'L1 加密:否 计数主体：tenant（租户整体）或 member:<成员 id>';
comment on column connector_usage.calls is 'L1 加密:否 当天调用次数（≥ 0）';
comment on column connector_usage.narrow is 'L1 加密:否 当天"查询范围过窄"次数（只在成员行，≥ 0）';
alter table connector_usage enable row level security;
alter table connector_usage force row level security;
create policy tenant_isolation on connector_usage
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
-- 只授予数据平面：计数（insert / update calls、narrow）、读回与过期删除。guling_app 及其他服务角色无任何权限。
grant select, insert, delete on connector_usage to guling_dataplane;
grant update (calls, narrow) on connector_usage to guling_dataplane;
