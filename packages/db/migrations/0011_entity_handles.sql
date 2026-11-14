-- 0011：实体句柄（规格 012，ADR-0019）。映射只增不改；原值以租户派生密钥加密（应用层 AES-256-GCM）。

create table entity_handles (
  tenant_id uuid not null,
  handle text not null check (handle ~ '^h_[a-z2-7]{20}$'),
  namespace text not null check (namespace ~ '^[a-z][a-z0-9-]{1,30}:[a-z][a-z0-9_]{0,30}$'),
  scheme smallint not null check (scheme between 1 and 9),
  sealed bytea not null check (octet_length(sealed) between 30 and 1100),
  created_at timestamptz not null default now(),
  -- 句柄本身就是查找键（数据库设计主键原则的例外：文本复合主键）。
  primary key (tenant_id, handle)
);
comment on column entity_handles.tenant_id is 'L1 加密:否 所属租户';
comment on column entity_handles.handle is 'L2 加密:否 句柄 h_…（原值的不可逆替身）';
comment on column entity_handles.namespace is 'L1 加密:否 <连接器>:<实体类型>';
comment on column entity_handles.scheme is 'L1 加密:否 方案版本（1 = HKDF-SHA256 + HMAC-SHA256 + AES-256-GCM）';
comment on column entity_handles.sealed is 'L3 加密:是 原值的密文（应用层 AES-256-GCM，租户派生密钥，附加数据绑定租户、句柄与命名空间）';
comment on column entity_handles.created_at is 'L1 加密:否 首次写入时间';
alter table entity_handles enable row level security;
alter table entity_handles force row level security;
create policy tenant_isolation on entity_handles
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select, insert on entity_handles to guling_app;

-- 主密钥指纹（平台元数据，不含租户数据）：数据平面启动时比对，防止误用新生成的主密钥让旧句柄全部失效。
create table handle_key_fingerprints (
  scheme smallint primary key check (scheme between 1 and 9),
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  registered_at timestamptz not null default now()
);
comment on column handle_key_fingerprints.scheme is 'L1 加密:否 方案版本';
comment on column handle_key_fingerprints.fingerprint is 'L1 加密:否 主密钥的 HMAC 指纹（不泄露密钥）';
comment on column handle_key_fingerprints.registered_at is 'L1 加密:否 首次登记时间';
revoke all on handle_key_fingerprints from public;

-- 未登记则登记并返回 true；已登记则返回是否一致。
create function register_handle_key(p_scheme smallint, p_fingerprint text)
returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  existing text;
begin
  insert into public.handle_key_fingerprints (scheme, fingerprint) values (p_scheme, p_fingerprint)
  on conflict (scheme) do nothing;
  select fingerprint into existing from public.handle_key_fingerprints where scheme = p_scheme;
  return existing = p_fingerprint;
end
$$;
revoke execute on function register_handle_key(smallint, text) from public;
grant execute on function register_handle_key(smallint, text) to guling_app;
