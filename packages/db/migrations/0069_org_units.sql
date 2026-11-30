-- 0069：规格 057 P0（原型期，用户确认 2026-11-30）：组织架构。租户内的组织单元树（院区 / 系统 / 科室 / 病区），
-- 成员的所属组织单元与职称。只有 server（guling_app）读写，按租户 RLS；组织单元名称与职称是 L1 / L2 的机构信息，不含患者数据。

create table org_units (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  parent_id uuid,
  kind text not null check (kind in ('campus', 'division', 'department', 'ward')),
  name text not null check (length(name) between 1 and 50),
  code text check (code is null or code ~ '^[A-Za-z0-9._-]{1,32}$'),
  sort_order integer not null default 0 check (sort_order between 0 and 9999),
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  -- Siblings carry distinct names (the console shows names only); roots count as siblings of each other.
  unique nulls not distinct (tenant_id, parent_id, name),
  unique (tenant_id, code),
  check (parent_id is null or parent_id <> id),
  -- A unit with children or members cannot be deleted (restrict): the console moves or empties it first.
  foreign key (tenant_id, parent_id) references org_units (tenant_id, id)
);
create index org_units_by_parent on org_units (tenant_id, parent_id);
comment on table org_units is '规格 057：组织单元树（院区 / 系统 / 科室 / 病区）';
comment on column org_units.id is 'L1 加密:否 组织单元 id';
comment on column org_units.tenant_id is 'L1 加密:否 所属租户';
comment on column org_units.parent_id is 'L1 加密:否 上级组织单元（空为根）';
comment on column org_units.kind is 'L1 加密:否 类型：campus 院区 / division 系统（内科、外科、医技、职能）/ department 科室 / ward 病区';
comment on column org_units.name is 'L1 加密:否 名称（如 心内科）';
comment on column org_units.code is 'L1 加密:否 院内编码（可空，租户内唯一）';
comment on column org_units.sort_order is 'L1 加密:否 同级排序（0–9999，小者在前）';
comment on column org_units.created_at is 'L1 加密:否 创建时间';
alter table org_units enable row level security;
alter table org_units force row level security;
create policy tenant_isolation on org_units
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, delete on org_units to guling_app;
grant update (parent_id, kind, name, code, sort_order) on org_units to guling_app;

-- Moving a unit under one of its own descendants would make a cycle; depth is capped at 6 levels. The service checks
-- first (clear 400); this is the backstop.
create function org_units_acyclic() returns trigger
language plpgsql as $$
declare
  depth integer;
  cyclic boolean;
begin
  if new.parent_id is null then
    return new;
  end if;
  with recursive up(id, parent_id, n) as (
    select o.id, o.parent_id, 1 from public.org_units o where o.tenant_id = new.tenant_id and o.id = new.parent_id
    union all
    select o.id, o.parent_id, up.n + 1 from public.org_units o join up on o.tenant_id = new.tenant_id and o.id = up.parent_id where up.n < 16
  )
  select max(n), bool_or(id = new.id) into depth, cyclic from up;
  if cyclic then
    raise exception 'org unit cycle' using errcode = 'check_violation';
  end if;
  if coalesce(depth, 0) >= 6 then
    raise exception 'org unit depth' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger org_units_acyclic before insert or update of parent_id on org_units for each row execute function org_units_acyclic();

-- ── 成员的组织单元与职称 ──────────────────────────────────────────
alter table members add column org_unit_id uuid;
alter table members add column title text check (title is null or length(title) between 1 and 30);
alter table members add constraint members_org_unit foreign key (tenant_id, org_unit_id) references org_units (tenant_id, id);
comment on column members.org_unit_id is 'L1 加密:否 所属组织单元（科室 / 病区；可空）';
comment on column members.title is 'L2 加密:否 职称（如 主治医师；可空）';
create index members_by_org_unit on members (tenant_id, org_unit_id);
grant update (org_unit_id, title) on members to guling_app;
