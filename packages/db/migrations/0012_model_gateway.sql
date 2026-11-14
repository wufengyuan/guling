-- 0012：模型网关（规格 013，ADR-0020）。全域内开关、实例凭据查询、计量。

alter table tenants add column egress_allowed boolean not null default false;
comment on column tenants.egress_allowed is 'L1 加密:否 是否允许出域（默认否：全域内模式，出域模型改用本地模型，REQ-EGR-004）';

-- tenants 无 RLS：不授予列级 update，只能经函数修改当前租户上下文的租户；返回修改前的值。
create function set_tenant_egress(p_allowed boolean)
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
  select egress_allowed into before from public.tenants where id = tid for update;
  if not found then
    raise exception 'tenant not found';
  end if;
  update public.tenants set egress_allowed = p_allowed where id = tid;
  return before;
end
$$;
revoke execute on function set_tenant_egress(boolean) from public;
grant execute on function set_tenant_egress(boolean) to guling_app;

-- 平台默认模型名由网关保留（规格 013）。
alter table model_catalog add constraint model_catalog_reserved_name check (name <> 'guling-default');

-- 网关凭实例凭据中的实例 id 查租户：实例须在运行（starting / ready / draining）、租户须启用。
create function auth_model_instance(p_instance_id text)
returns table (tenant_id uuid, egress_allowed boolean)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return query
    select i.tenant_id, t.egress_allowed from public.kernel_instances i join public.tenants t on t.id = i.tenant_id
    where i.id = p_instance_id and i.status in ('starting', 'ready', 'draining') and t.status = 'active';
end
$$;
revoke execute on function auth_model_instance(text) from public;
grant execute on function auth_model_instance(text) to guling_app;

create table model_usage (
  tenant_id uuid not null references tenants (id),
  day date not null,
  model text not null check (model ~ '^[a-z0-9][a-z0-9._-]{1,63}$'),
  backend text not null check (backend in ('sim', 'ollama', 'deepseek', 'openai-compatible')),
  egress boolean not null,
  outcome text not null check (outcome in ('ok', 'denied', 'error', 'rerouted')),
  requests bigint not null default 0 check (requests >= 0),
  prompt_tokens bigint not null default 0 check (prompt_tokens >= 0),
  completion_tokens bigint not null default 0 check (completion_tokens >= 0),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, day, model, backend, egress, outcome)
);
comment on column model_usage.tenant_id is 'L1 加密:否 所属租户';
comment on column model_usage.day is 'L1 加密:否 日期（UTC）';
comment on column model_usage.model is 'L1 加密:否 请求的虚拟模型名（目录名或 guling-default）';
comment on column model_usage.backend is 'L1 加密:否 实际使用的后端';
comment on column model_usage.egress is 'L1 加密:否 是否出域';
comment on column model_usage.outcome is 'L1 加密:否 ok / denied / error / rerouted';
comment on column model_usage.requests is 'L1 加密:否 请求数';
comment on column model_usage.prompt_tokens is 'L1 加密:否 输入 token 累计';
comment on column model_usage.completion_tokens is 'L1 加密:否 输出 token 累计';
comment on column model_usage.updated_at is 'L1 加密:否 最后更新时间';
alter table model_usage enable row level security;
alter table model_usage force row level security;
create policy tenant_isolation on model_usage
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on model_usage to guling_app;
grant update (requests, prompt_tokens, completion_tokens, updated_at) on model_usage to guling_app;
