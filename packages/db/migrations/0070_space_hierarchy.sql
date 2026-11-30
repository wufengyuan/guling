-- 0070：规格 057 P0（原型期，用户确认 2026-11-30）：空间类型与层级、成员自建团队空间的租户开关（修订 REQ-TEN-001）。
-- 类型：general（未分类，既有空间的缺省值）/ institution 机构 / department 科室（须绑定一个组织单元，一个单元至多一个科室空间）/
-- team 团队。上级：机构空间没有上级；科室空间的上级只能是机构空间；团队空间的上级只能是机构或科室空间；general 不设上级。
-- 团队空间与其他类型之间不能互相改类型（团队空间的数据范围限制见 0071）。

alter table spaces add column kind text not null default 'general' check (kind in ('general', 'institution', 'department', 'team'));
alter table spaces add column parent_space_id uuid;
alter table spaces add column org_unit_id uuid;
alter table spaces add column created_by uuid;
alter table spaces add constraint spaces_parent foreign key (tenant_id, parent_space_id) references spaces (tenant_id, id);
alter table spaces add constraint spaces_org_unit foreign key (tenant_id, org_unit_id) references org_units (tenant_id, id);
alter table spaces add constraint spaces_created_by foreign key (tenant_id, created_by) references members (tenant_id, id);
alter table spaces add constraint spaces_parent_not_self check (parent_space_id is null or parent_space_id <> id);
-- A department space is bound to a unit; a team space never is; general spaces have neither parent nor unit.
alter table spaces add constraint spaces_kind_binding check (
  (kind <> 'department' or org_unit_id is not null)
  and (kind <> 'team' or org_unit_id is null)
  and (kind <> 'general' or (parent_space_id is null and org_unit_id is null))
  and (kind <> 'institution' or parent_space_id is null)
);
create unique index spaces_department_unit on spaces (tenant_id, org_unit_id) where kind = 'department';
create index spaces_by_parent on spaces (tenant_id, parent_space_id);
comment on column spaces.kind is 'L1 加密:否 空间类型：general 未分类 / institution 机构 / department 科室 / team 团队';
comment on column spaces.parent_space_id is 'L1 加密:否 上级空间（科室 → 机构；团队 → 机构或科室）';
comment on column spaces.org_unit_id is 'L1 加密:否 绑定的组织单元（科室空间必填，团队空间为空）';
comment on column spaces.created_by is 'L1 加密:否 创建者（成员自建的团队空间为该成员；控制台创建的空间可为空）';

-- Parent kinds and kind changes (the service checks first; this is the backstop). `spaces` keeps its table-level grant,
-- so the rules live in a trigger rather than in column privileges.
create function spaces_hierarchy_rules() returns trigger
language plpgsql as $$
declare
  parent_kind text;
begin
  if tg_op = 'UPDATE' and new.kind is distinct from old.kind and (new.kind = 'team' or old.kind = 'team') then
    raise exception 'team space kind is fixed' using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and new.created_by is distinct from old.created_by then
    raise exception 'space creator is fixed' using errcode = 'check_violation';
  end if;
  if new.parent_space_id is null then
    return new;
  end if;
  select s.kind into parent_kind from public.spaces s where s.tenant_id = new.tenant_id and s.id = new.parent_space_id;
  if parent_kind is null
     or (new.kind = 'department' and parent_kind <> 'institution')
     or (new.kind = 'team' and parent_kind not in ('institution', 'department')) then
    raise exception 'invalid parent space' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger spaces_hierarchy_rules before insert or update of kind, parent_space_id, created_by on spaces for each row execute function spaces_hierarchy_rules();

-- A space that others point to as parent cannot change into a kind that may not be a parent (e.g. a department with
-- teams under it turned into an institution is fine; into general is not).
create function spaces_children_rules() returns trigger
language plpgsql as $$
begin
  if new.kind is distinct from old.kind and exists (
    select 1 from public.spaces c where c.tenant_id = new.tenant_id and c.parent_space_id = new.id
      and ((c.kind = 'department' and new.kind <> 'institution') or (c.kind = 'team' and new.kind not in ('institution', 'department')))
  ) then
    raise exception 'space has children of another kind' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger spaces_children_rules before update of kind on spaces for each row execute function spaces_children_rules();

-- ── 租户开关：成员自建团队空间（缺省关）────────────────────────────
alter table tenants add column team_spaces_allowed boolean not null default false;
comment on column tenants.team_spaces_allowed is 'L1 加密:否 是否允许成员自建团队空间（缺省否；规格 057，修订 REQ-TEN-001）';

-- tenants 无 RLS：不授予列级 update，只能经函数修改当前租户上下文的租户；返回修改前的值（同 set_tenant_egress）。
create function set_tenant_team_spaces(p_allowed boolean)
returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  before boolean;
begin
  if tid is null then
    raise exception 'set_tenant_team_spaces requires a tenant context';
  end if;
  if p_allowed is null then
    raise exception 'p_allowed must not be null';
  end if;
  select team_spaces_allowed into before from public.tenants where id = tid for update;
  if not found then
    raise exception 'tenant not found';
  end if;
  update public.tenants set team_spaces_allowed = p_allowed where id = tid;
  return before;
end
$$;
revoke execute on function set_tenant_team_spaces(boolean) from public;
grant execute on function set_tenant_team_spaces(boolean) to guling_app;
