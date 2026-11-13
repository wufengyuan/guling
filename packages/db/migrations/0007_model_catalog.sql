-- 0007：模型目录（规格 007，REQ-MOD-002）。路由与出域在步骤 3.4 由模型网关生效。

create table model_catalog (
  tenant_id uuid not null references tenants (id),
  name text not null check (name ~ '^[a-z0-9][a-z0-9._-]{1,63}$'),
  backend text not null check (backend in ('sim', 'ollama', 'deepseek', 'openai-compatible')),
  backend_model text not null check (length(backend_model) between 1 and 128),
  egress boolean not null,
  key_ref text,
  updated_by uuid not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, name),
  -- KMS path only, never a secret: every segment ≤ 64 chars and none starting like a known key (case-insensitive).
  constraint key_ref_is_path check (key_ref ~ '^openbao:(?:[A-Za-z0-9_-]{1,64}/){0,7}[A-Za-z0-9_-]{1,64}$' and key_ref !~* '^openbao:(?:[^/]*/)*(?:sk-|sk_|ak-|akia|ghp_|gho_|xox[abp]-|eyj)'),
  foreign key (tenant_id, updated_by) references members (tenant_id, id),
  check (backend not in ('sim', 'ollama') or not egress),
  check (backend <> 'deepseek' or egress)
);
comment on column model_catalog.tenant_id is 'L1 加密:否 所属租户';
comment on column model_catalog.name is 'L1 加密:否 虚拟模型名（空间模型路由引用它）';
comment on column model_catalog.backend is 'L1 加密:否 后端：sim / ollama / deepseek / openai-compatible';
comment on column model_catalog.backend_model is 'L1 加密:否 后端的模型名';
comment on column model_catalog.egress is 'L1 加密:否 是否出域（出域请求经模型网关的 EgressGuard，步骤 3.4）';
comment on column model_catalog.key_ref is 'L1 加密:否 密钥引用（OpenBao 路径，不是密钥本身）';
comment on column model_catalog.updated_by is 'L1 加密:否 最后修改人';
comment on column model_catalog.updated_at is 'L1 加密:否 最后修改时间';
alter table model_catalog enable row level security;
alter table model_catalog force row level security;
create policy tenant_isolation on model_catalog
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert, update, delete on model_catalog to guling_app;
