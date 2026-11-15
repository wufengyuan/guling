-- 0019：列级信封加密（规格 020，ADR-0025；REQ-OPS-004，R12）。
-- 租户 DEK 两个系列（columns：guling-tenant-<id>；handles：guling-handles-<id>，只有 data-plane 能创建与解包）、R12 列的密文列、
-- 加固的一次性回填（guling_backfill，窗口外 NOLOGIN）、检查点 v2 的 dek 类确认与 v 单调、crypto.* 审计只经所有者函数写入。
-- 只改元数据：新列可空无默认值，新的 CHECK 全部 NOT VALID（不扫描），去掉 not null 与默认值，授权修订。
-- 明文列在回填完成后由 0020 删除。本迁移不读取、不设置任何口令。

-- ── 一次性回填角色（常态 NOLOGIN；pnpm crypto:backfill prepare / finish 开关）────────────
do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'guling_backfill') then
    create role guling_backfill nologin nosuperuser nocreatedb nocreaterole nobypassrls noinherit;
  end if;
  -- VALID UNTIL in the past outside a window: even a stray LOGIN cannot authenticate by password (M3).
  alter role guling_backfill nologin nosuperuser nocreatedb nocreaterole nobypassrls noinherit valid until 'epoch';
  execute format('grant connect on database %I to guling_backfill', current_database());
  alter role guling_backfill set search_path = public;
end
$$;
-- OpenBao rotates its password (static role, only inside the window) through guling_bao, like the four service roles.
grant guling_backfill to guling_bao with admin true, inherit false, set false;

-- The database role a statement runs for: the login role, or the role set at connection start (local tests and tools
-- log in as the owner with `options=-c role=…`). A service role cannot SET ROLE to another role (NOINHERIT, no
-- membership), so this cannot be widened. Read inside SECURITY DEFINER functions to restrict a caller.
create function guling_caller() returns text
language sql stable set search_path = pg_catalog, public, pg_temp
as $$ select coalesce(nullif(current_setting('role', true), 'none'), session_user::text) $$;

-- Tenant of the current transaction; raises when missing (fail closed).
create function guling_tenant() returns uuid
language plpgsql stable set search_path = pg_catalog, public, pg_temp
as $$
declare
  t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
begin
  if t is null then
    raise exception 'no tenant context' using errcode = 'P0001';
  end if;
  return t;
end
$$;

-- ── tenant_data_keys：每租户、每系列的版本化 DEK（包装后存放）──────────────────
create table tenant_data_keys (
  tenant_id uuid not null references tenants (id),
  purpose text not null check (purpose in ('columns', 'handles')),
  version integer not null check (version > 0),
  alg smallint not null check (alg in (1, 2)),
  wrapped text not null,
  kek_version integer not null check (kek_version > 0),
  verified_kek_version integer,
  kcv bytea not null check (octet_length(kcv) = 32),
  reserved bigint not null default 0 check (reserved between 0 and 1073741824),
  created_at timestamptz not null,
  not_after timestamptz not null,
  retired_at timestamptz,
  primary key (tenant_id, purpose, version),
  -- The full Transit format (version ≤ 6 digits, base64 body), not just its prefix: a wrapping is never free text.
  constraint tenant_data_keys_wrapped check (octet_length(wrapped) between 1 and 1024 and wrapped ~ '^vault:v[1-9][0-9]{0,5}:[A-Za-z0-9+/]+={0,2}$' and (alg <> 1 or wrapped ~ ('^vault:v' || kek_version || ':')))
);
comment on table tenant_data_keys is '租户数据密钥（规格 020，ADR-0025）：columns 系列以 guling-tenant-<id> 包装，handles 系列以 guling-handles-<id> 包装；只经 dek_insert 创建';
comment on column tenant_data_keys.tenant_id is 'L1 加密:否 所属租户';
comment on column tenant_data_keys.purpose is 'L1 加密:否 系列：columns（R12 业务列）/ handles（句柄映射，只有 data-plane 可见）';
comment on column tenant_data_keys.version is 'L1 加密:否 系列内版本（从 1 连续；插入更高版本即退役旧版本）';
comment on column tenant_data_keys.alg is 'L1 加密:否 列密文算法：1 = AES-256-GCM；2 = 国密（步骤 4.3c 预留）';
comment on column tenant_data_keys.wrapped is 'L1 加密:是 以对应系列的租户 KEK 包装的 DEK（Transit vault:v<N>: 格式）';
comment on column tenant_data_keys.kek_version is 'L1 加密:否 包装所用的 KEK 版本（重新包装时只增）';
comment on column tenant_data_keys.verified_kek_version is 'L1 加密:否 服务以该 KEK 版本解包并核对 KCV 后记录的版本（退役旧 KEK 版本的前提）';
comment on column tenant_data_keys.kcv is 'L1 加密:否 密钥校验值（HKDF 派生的完整 32 字节，记入检查点 v2）';
comment on column tenant_data_keys.reserved is 'L1 加密:否 已预留的加密次数（只增，上限 2^30；只经 dek_reserve）';
comment on column tenant_data_keys.created_at is 'L1 加密:否 创建时间（触发器强制 now()）';
comment on column tenant_data_keys.not_after is 'L1 加密:否 加密截止时间（创建时间 + 90 天，之后只用于解密）';
comment on column tenant_data_keys.retired_at is 'L1 加密:否 退役时间（插入更高版本或 ops_dek_retire_current 时设置）';
alter table tenant_data_keys enable row level security;
alter table tenant_data_keys force row level security;
create policy tenant_isolation on tenant_data_keys
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
-- H1: the server and the backfill identity never see the handles series.
create policy dek_app_columns on tenant_data_keys as restrictive for select to guling_app using (purpose = 'columns');
create policy dek_backfill_columns on tenant_data_keys as restrictive for select to guling_backfill using (purpose = 'columns');

create function tenant_data_keys_before_insert() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  top integer;
begin
  perform pg_advisory_xact_lock(hashtextextended('dek:' || new.tenant_id::text || ':' || new.purpose, 0));
  select max(k.version) into top from public.tenant_data_keys k where k.tenant_id = new.tenant_id and k.purpose = new.purpose;
  if new.version > coalesce(top, 0) + 1 then
    raise exception 'tenant_data_keys: version must be the series maximum plus one' using errcode = 'P0001';
  end if;
  -- version <= top: an existing version; the row is handed to ON CONFLICT DO NOTHING unchanged in meaning.
  new.created_at := now();
  new.not_after := now() + interval '90 days';
  new.reserved := 0;
  new.retired_at := null;
  new.verified_kek_version := new.kek_version;
  return new;
end
$$;
revoke execute on function tenant_data_keys_before_insert() from public;
create trigger tenant_data_keys_before_insert before insert on tenant_data_keys for each row execute function tenant_data_keys_before_insert();

create function tenant_data_keys_after_insert() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  update public.tenant_data_keys k set retired_at = now()
   where k.tenant_id = new.tenant_id and k.purpose = new.purpose and k.version < new.version and k.retired_at is null;
  return null;
end
$$;
revoke execute on function tenant_data_keys_after_insert() from public;
create trigger tenant_data_keys_after_insert after insert on tenant_data_keys for each row execute function tenant_data_keys_after_insert();

create function tenant_data_keys_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  me text;
begin
  if tg_op <> 'UPDATE' then
    raise exception 'tenant_data_keys rows cannot be deleted (crypto erasure is designed with step 5.3)' using errcode = 'P0001';
  end if;
  me := old.tenant_id::text || ':' || old.purpose || ':' || old.version;
  if new.tenant_id <> old.tenant_id or new.purpose <> old.purpose or new.version <> old.version or new.alg <> old.alg or new.kcv <> old.kcv
     or new.created_at <> old.created_at or new.not_after <> old.not_after then
    raise exception 'tenant_data_keys: immutable field changed' using errcode = 'P0001';
  end if;
  if new.reserved < old.reserved then
    raise exception 'tenant_data_keys: reserved only grows' using errcode = 'P0001';
  end if;
  if old.retired_at is not null and new.retired_at is distinct from old.retired_at then
    raise exception 'tenant_data_keys: retired_at is set once' using errcode = 'P0001';
  end if;
  if new.wrapped <> old.wrapped or new.kek_version <> old.kek_version then
    if coalesce(current_setting('guling.dek_rewrap', true), '') <> me or new.kek_version <= old.kek_version
       or new.verified_kek_version is distinct from old.verified_kek_version then
      raise exception 'tenant_data_keys: wrapped / kek_version only change through ops_dek_rewrap' using errcode = 'P0001';
    end if;
  end if;
  if new.verified_kek_version is distinct from old.verified_kek_version then
    if coalesce(current_setting('guling.dek_verify', true), '') <> me or new.verified_kek_version is distinct from new.kek_version then
      raise exception 'tenant_data_keys: verified_kek_version only changes through dek_mark_verified' using errcode = 'P0001';
    end if;
  end if;
  return new;
end
$$;
create trigger tenant_data_keys_guard before update or delete on tenant_data_keys for each row execute function tenant_data_keys_guard();
create trigger tenant_data_keys_no_truncate before truncate on tenant_data_keys for each statement execute function tenant_data_keys_guard();

grant select on tenant_data_keys to guling_app, guling_dataplane, guling_backfill;
grant select (tenant_id, purpose, version, alg, kcv, kek_version, created_at) on tenant_data_keys to guling_archiver;

-- ── tenant_data_key_wraps：被重新包装替换的旧包装（M10）────────────────────
create table tenant_data_key_wraps (
  tenant_id uuid not null,
  purpose text not null,
  version integer not null,
  kek_version integer not null,
  wrapped text not null,
  replaced_at timestamptz not null default now(),
  primary key (tenant_id, purpose, version, kek_version),
  foreign key (tenant_id, purpose, version) references tenant_data_keys (tenant_id, purpose, version)
);
comment on table tenant_data_key_wraps is '重新包装的历史（规格 020 M10）：退役旧 KEK 版本之前可据此恢复；只由 ops_dek_rewrap 写入，只追加';
comment on column tenant_data_key_wraps.tenant_id is 'L1 加密:否 所属租户';
comment on column tenant_data_key_wraps.purpose is 'L1 加密:否 系列';
comment on column tenant_data_key_wraps.version is 'L1 加密:否 DEK 版本';
comment on column tenant_data_key_wraps.kek_version is 'L1 加密:否 被替换的包装所用的 KEK 版本';
comment on column tenant_data_key_wraps.wrapped is 'L1 加密:是 被替换的包装值（以旧 KEK 版本包装）';
comment on column tenant_data_key_wraps.replaced_at is 'L1 加密:否 替换时间';
alter table tenant_data_key_wraps enable row level security;
alter table tenant_data_key_wraps force row level security;
create policy tenant_isolation on tenant_data_key_wraps
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
create trigger tenant_data_key_wraps_no_update before update or delete on tenant_data_key_wraps for each row execute function append_only_guard();
create trigger tenant_data_key_wraps_no_truncate before truncate on tenant_data_key_wraps for each statement execute function append_only_guard();

-- ── crypto_backfill_window：回填身份的窗口（平台元数据，不含租户数据，M3）──────────────
create table crypto_backfill_window (
  id smallint primary key check (id = 1),
  opened_at timestamptz not null,
  until timestamptz not null,
  ticket text not null check (ticket ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$'),
  check (until > opened_at and until <= opened_at + interval '7 days')
);
comment on table crypto_backfill_window is '回填身份的窗口（规格 020 M3）：平台元数据例外，不带 tenant_id；只由 ops_backfill_window 写入';
comment on column crypto_backfill_window.id is 'L0 加密:否 固定为 1（至多一个窗口）';
comment on column crypto_backfill_window.opened_at is 'L1 加密:否 开启时间';
comment on column crypto_backfill_window.until is 'L1 加密:否 截止时间（每次延长 ≤ 24 小时，不超过开启后 7 天）';
comment on column crypto_backfill_window.ticket is 'L1 加密:否 工单号（受格式约束）';
grant select on crypto_backfill_window to guling_app;

-- ── audit_events：crypto.* 与 data.reencrypted 只经所有者函数写入（N1）───────────────
create function audit_events_reserved_types() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if (new.type like 'crypto.%' or new.type = 'data.reencrypted')
     and current_user::text <> (select pg_get_userbyid(c.relowner)::text from pg_class c where c.oid = 'public.audit_events'::regclass) then
    raise exception 'audit_events: % is written only by the database functions', new.type using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger audit_events_reserved_types before insert on audit_events for each row execute function audit_events_reserved_types();

-- ── audit_checkpoints：正文的 v 不回退（L11）──────────────────────────
create function audit_checkpoints_v_monotonic() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  prev integer;
begin
  select (c.body::jsonb ->> 'v')::integer into prev from public.audit_checkpoints c where c.tenant_id = new.tenant_id order by c.seq desc limit 1;
  if prev is not null and coalesce((new.body::jsonb ->> 'v')::integer, 0) < prev then
    raise exception 'audit_checkpoints: body version must not go back (% after %)', new.body::jsonb ->> 'v', prev using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger audit_checkpoints_v_monotonic before insert on audit_checkpoints for each row execute function audit_checkpoints_v_monotonic();

-- ── audit_break_acks：dek 类确认（重新确立 DEK 基线）──────────────────────
alter table audit_break_acks drop constraint audit_break_acks_kind_check;
alter table audit_break_acks add constraint audit_break_acks_kind_check check (kind in ('chain', 'session', 'archive', 'dek'));
alter table audit_break_acks add column dek_purpose text check (dek_purpose in ('columns', 'handles'));
alter table audit_break_acks add column dek_version integer check (dek_version > 0);
alter table audit_break_acks add column dek_alg smallint check (dek_alg in (1, 2));
alter table audit_break_acks add column dek_kcv bytea check (octet_length(dek_kcv) = 32);
comment on column audit_break_acks.kind is 'L1 加密:否 chain（断点）/ session（会话异常）/ archive（归档不一致）/ dek（DEK 基线，规格 020）';
comment on column audit_break_acks.dek_purpose is 'L1 加密:否 dek：DEK 系列';
comment on column audit_break_acks.dek_version is 'L1 加密:否 dek：DEK 版本';
comment on column audit_break_acks.dek_alg is 'L1 加密:否 dek：登记时该版本的 alg（为空表示不存在）';
comment on column audit_break_acks.dek_kcv is 'L1 加密:否 dek：登记时该版本的 KCV（为空表示不存在）';
alter table audit_break_acks add constraint audit_break_acks_dek check (
  (kind = 'dek') = (dek_purpose is not null and dek_version is not null)
  and (dek_alg is null) = (dek_kcv is null)
  and (kind = 'dek' or dek_alg is null)
  and (kind <> 'dek' or (checkpoint_seq is null and session_id is null and watermark is null and objects is null and rebase_seq is null and rebase_head is null))
) not valid;

create or replace function audit_break_acks_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  st text;
  head text;
  wm bigint;
  k record;
begin
  perform pg_advisory_xact_lock(hashtextextended('ack:' || new.tenant_id::text, 0));
  select coalesce(max(a.seq), 0) + 1 into new.seq from public.audit_break_acks a where a.tenant_id = new.tenant_id;
  new.created_at := now();
  if new.hash is distinct from encode(sha256(convert_to(new.body, 'UTF8')), 'hex') then
    raise exception 'audit_break_acks: hash is not sha256(body)' using errcode = 'P0001';
  end if;
  if new.kind = 'chain' then
    select c.status into st from public.audit_checkpoints c where c.tenant_id = new.tenant_id and c.seq = new.checkpoint_seq;
    if st is distinct from 'broken' then
      raise exception 'audit_break_acks: a chain acknowledgement must name a broken checkpoint' using errcode = 'P0001';
    end if;
    if new.rebase_seq = 0 then
      head := repeat('0', 64);
    else
      select e.hash into head from public.audit_events e where e.tenant_id = new.tenant_id and e.seq = new.rebase_seq;
    end if;
    if head is distinct from new.rebase_head then
      raise exception 'audit_break_acks: rebase_head is not the hash of row rebase_seq' using errcode = 'P0001';
    end if;
  elsif new.kind = 'session' then
    select coalesce(max(e.seq), 0) into wm from public.session_events e where e.tenant_id = new.tenant_id and e.session_id = new.session_id;
    if wm is distinct from new.watermark then
      raise exception 'audit_break_acks: watermark must be the session''s current maximum sequence' using errcode = 'P0001';
    end if;
  elsif new.kind = 'dek' then
    -- The acknowledged baseline is what the table holds now (or "absent"): never a value the caller makes up.
    select d.alg, d.kcv into k from public.tenant_data_keys d where d.tenant_id = new.tenant_id and d.purpose = new.dek_purpose and d.version = new.dek_version;
    if (k is null and (new.dek_alg is not null or new.dek_kcv is not null)) or (k is not null and (new.dek_alg is distinct from k.alg or new.dek_kcv is distinct from k.kcv)) then
      raise exception 'audit_break_acks: dek baseline must equal the current tenant_data_keys row' using errcode = 'P0001';
    end if;
  else
    if not exists (select 1 from public.audit_checkpoints c where c.tenant_id = new.tenant_id and c.seq = new.checkpoint_seq) then
      raise exception 'audit_break_acks: unknown checkpoint' using errcode = 'P0001';
    end if;
  end if;
  return new;
end
$$;

-- ── 函数：DEK 生命周期 ─────────────────────────────────────────────
-- Creates a DEK version (N1): the only path to a tenant_data_keys row for a service, and the only writer of
-- crypto.dek-created (same transaction). guling_app may only create the columns series, guling_dataplane only handles.
create function dek_insert(p_purpose text, p_version integer, p_alg smallint, p_wrapped text, p_kek_version integer, p_kcv bytea)
returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := public.guling_tenant();
  who text := public.guling_caller();
  n integer;
begin
  if not ((who = 'guling_app' and p_purpose = 'columns') or (who = 'guling_dataplane' and p_purpose = 'handles')) then
    raise exception 'dek_insert: % may not create the % series', who, p_purpose using errcode = '42501';
  end if;
  insert into public.tenant_data_keys (tenant_id, purpose, version, alg, wrapped, kek_version, kcv, created_at, not_after)
  values (tid, p_purpose, p_version, p_alg, p_wrapped, p_kek_version, p_kcv, now(), now())
  on conflict do nothing;
  get diagnostics n = row_count;
  if n = 0 then
    return false;
  end if;
  insert into public.audit_events (tenant_id, type, actor, target, payload) values (tid, 'crypto.dek-created', 'system', p_purpose || ':' || p_version,
    '{"after":{"alg":' || p_alg || ',"kcv":"' || encode(p_kcv, 'hex') || '","kekVersion":' || p_kek_version || ',"purpose":"' || p_purpose || '","version":' || p_version || '},"before":null}');
  return true;
end
$$;
revoke execute on function dek_insert(text, integer, smallint, text, integer, bytea) from public;
grant execute on function dek_insert(text, integer, smallint, text, integer, bytea) to guling_app, guling_dataplane;

-- Reserves p_count encryptions of the current version (one short transaction per block). NULL when the version is
-- retired, past not_after, over budget, or not the caller's series.
create function dek_reserve(p_purpose text, p_version integer, p_count integer)
returns bigint
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := public.guling_tenant();
  who text := public.guling_caller();
  total bigint;
begin
  if p_count is null or p_count < 1 or p_count > 1048576 then
    raise exception 'dek_reserve: count must be 1–1048576' using errcode = '22023';
  end if;
  if not (who = 'guling_dataplane' or (who in ('guling_app', 'guling_backfill') and p_purpose = 'columns')) then
    raise exception 'dek_reserve: % may not reserve the % series', who, p_purpose using errcode = '42501';
  end if;
  update public.tenant_data_keys k set reserved = k.reserved + p_count
   where k.tenant_id = tid and k.purpose = p_purpose and k.version = p_version and k.retired_at is null and now() < k.not_after
     and k.reserved + p_count <= 1073741824
  returning k.reserved into total;
  return total;
end
$$;
revoke execute on function dek_reserve(text, integer, integer) from public;
grant execute on function dek_reserve(text, integer, integer) to guling_app, guling_dataplane, guling_backfill;

create function dek_mark_verified(p_purpose text, p_version integer, p_kek_version integer)
returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := public.guling_tenant();
  who text := public.guling_caller();
  n integer;
begin
  if not ((who = 'guling_app' and p_purpose = 'columns') or (who = 'guling_dataplane' and p_purpose = 'handles')) then
    raise exception 'dek_mark_verified: % may not verify the % series', who, p_purpose using errcode = '42501';
  end if;
  perform set_config('guling.dek_verify', tid::text || ':' || p_purpose || ':' || p_version, true);
  update public.tenant_data_keys k set verified_kek_version = k.kek_version
   where k.tenant_id = tid and k.purpose = p_purpose and k.version = p_version and k.kek_version = p_kek_version
     and k.verified_kek_version is distinct from k.kek_version;
  get diagnostics n = row_count;
  perform set_config('guling.dek_verify', '', true);
  return n > 0;
end
$$;
revoke execute on function dek_mark_verified(text, integer, integer) from public;
grant execute on function dek_mark_verified(text, integer, integer) to guling_app, guling_dataplane;

-- Owner only (pnpm crypto:rewrap): compare-and-swap of one wrapping; the old one goes to the history table.
create function ops_dek_rewrap(p_tenant uuid, p_purpose text, p_version integer, p_old text, p_new text, p_new_kek_version integer)
returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  old_kek integer;
  n integer;
begin
  select k.kek_version into old_kek from public.tenant_data_keys k where k.tenant_id = p_tenant and k.purpose = p_purpose and k.version = p_version and k.wrapped = p_old for update;
  if old_kek is null then
    return false;
  end if;
  perform set_config('guling.dek_rewrap', p_tenant::text || ':' || p_purpose || ':' || p_version, true);
  update public.tenant_data_keys k set wrapped = p_new, kek_version = p_new_kek_version
   where k.tenant_id = p_tenant and k.purpose = p_purpose and k.version = p_version and k.wrapped = p_old;
  get diagnostics n = row_count;
  perform set_config('guling.dek_rewrap', '', true);
  if n = 0 then
    return false;
  end if;
  insert into public.tenant_data_key_wraps (tenant_id, purpose, version, kek_version, wrapped) values (p_tenant, p_purpose, p_version, old_kek, p_old);
  insert into public.audit_events (tenant_id, type, actor, target, payload) values (p_tenant, 'crypto.dek-rewrapped', 'system', p_purpose || ':' || p_version,
    '{"after":{"fromKek":' || old_kek || ',"purpose":"' || p_purpose || '","toKek":' || p_new_kek_version || ',"version":' || p_version || '},"before":null}');
  return true;
end
$$;
revoke execute on function ops_dek_rewrap(uuid, text, integer, text, text, integer) from public;

-- Owner only (pnpm crypto:rotate-dek): retires the current version; writers create the next one.
create function ops_dek_retire_current(p_tenant uuid, p_purpose text)
returns integer
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v integer;
begin
  update public.tenant_data_keys k set retired_at = now()
   where k.tenant_id = p_tenant and k.purpose = p_purpose and k.retired_at is null
  returning k.version into v;
  if v is not null then
    insert into public.audit_events (tenant_id, type, actor, target, payload) values (p_tenant, 'crypto.dek-retired', 'system', p_purpose || ':' || v,
      '{"after":{"purpose":"' || p_purpose || '","version":' || v || '},"before":null}');
  end if;
  return v;
end
$$;
revoke execute on function ops_dek_retire_current(uuid, text) from public;

-- ── 函数：回填窗口与计数 ────────────────────────────────────────────
-- Remaining plaintext rows per column, across tenants (owner and the backfill identity).
create function ops_crypto_plaintext_counts()
returns table (table_name text, column_name text, rows bigint)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select 'sessions', 'title', count(*) from public.sessions where title is not null
  union all select 'session_events', 'payload', count(*) from public.session_events where payload is not null
  union all select 'approvals', 'title', count(*) from public.approvals where title is not null
  union all select 'approvals', 'question', count(*) from public.approvals where question is not null
  union all select 'approvals', 'options', count(*) from public.approvals where options is not null
  union all select 'approvals', 'answer', count(*) from public.approvals where answer is not null
  union all select 'tool_writes', 'args', count(*) from public.tool_writes where args is not null
  union all select 'tool_writes', 'result', count(*) from public.tool_writes where result is not null
  union all select 'space_grants', 'reason', count(*) from public.space_grants where reason is not null
  union all select 'break_glass', 'reason', count(*) from public.break_glass where reason is not null
  union all select 'break_glass', 'review_note', count(*) from public.break_glass where review_note is not null
  union all select 'entity_handles', 'sealed', count(*) from public.entity_handles where sealed is not null
$$;
revoke execute on function ops_crypto_plaintext_counts() from public;
grant execute on function ops_crypto_plaintext_counts() to guling_backfill;

-- Unfinished to-dos and writes that still hold plaintext, per tenant (counts only, never content).
create function ops_crypto_pending_counts()
returns table (tenant_id uuid, table_name text, rows bigint)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select a.tenant_id, 'approvals', count(*) from public.approvals a
   where a.status = 'pending' and (a.title is not null or a.question is not null or a.options is not null or a.answer is not null) group by a.tenant_id
  union all
  select w.tenant_id, 'tool_writes', count(*) from public.tool_writes w
   where w.status in ('awaiting', 'approved', 'executing') and (w.args is not null or w.result is not null) group by w.tenant_id
$$;
revoke execute on function ops_crypto_pending_counts() from public;
grant execute on function ops_crypto_pending_counts() to guling_backfill;

-- Owner only (pnpm crypto:backfill prepare / extend / finish / abort): the window, audited for every tenant.
create function ops_backfill_window(p_action text, p_until timestamptz, p_ticket text)
returns timestamptz
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  w record;
  new_until timestamptz;
begin
  if p_ticket is null or p_ticket !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$' then
    raise exception 'ops_backfill_window: ticket format' using errcode = '22023';
  end if;
  select * into w from public.crypto_backfill_window where id = 1 for update;
  if p_action = 'open' then
    if found then
      raise exception 'ops_backfill_window: a window is already open' using errcode = 'P0001';
    end if;
    if p_until is null or p_until <= now() or p_until > now() + interval '24 hours' then
      raise exception 'ops_backfill_window: until must be within the next 24 hours' using errcode = '22023';
    end if;
    insert into public.crypto_backfill_window (id, opened_at, until, ticket) values (1, now(), p_until, p_ticket);
    new_until := p_until;
  elsif p_action = 'extend' then
    if w.id is null then
      raise exception 'ops_backfill_window: no open window' using errcode = 'P0001';
    end if;
    new_until := greatest(w.until, now()) + interval '24 hours';
    if new_until > w.opened_at + interval '7 days' then
      raise exception 'ops_backfill_window: the window cannot extend past 7 days after it opened; finish (or abort) and prepare a new one' using errcode = 'P0001';
    end if;
    update public.crypto_backfill_window set until = new_until, ticket = p_ticket where id = 1;
  elsif p_action = 'close' then
    delete from public.crypto_backfill_window where id = 1;
    new_until := null;
  else
    raise exception 'ops_backfill_window: unknown action' using errcode = '22023';
  end if;
  -- M3: the database itself enforces the window — the backfill role's password stops working at the deadline
  -- (VALID UNTIL), whatever happens to LOGIN, pg_hba or OpenBao; closing moves it into the past.
  execute format('alter role guling_backfill valid until %L', coalesce(new_until, 'epoch'::timestamptz));
  insert into public.audit_events (tenant_id, type, actor, target, payload)
  select t.id, 'crypto.backfill-window', 'system', 'backfill-window',
         '{"after":{"action":"' || p_action || '","ticket":"' || p_ticket || '","until":' || public.audit_iso(new_until) || '},"before":null}'
    from public.tenants t;
  return new_until;
end
$$;
revoke execute on function ops_backfill_window(text, timestamptz, text) from public;

-- The server's outside-window check (M3): can guling_backfill log in, does pg_hba hold its line, until when is the
-- window open. Reading pg_hba_file_rules needs the owner's rights; any failure raises (the caller alerts).
create function backfill_identity_state()
returns table (can_login boolean, hba_rule boolean, window_until timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select (select r.rolcanlogin from pg_catalog.pg_roles r where r.rolname = 'guling_backfill'),
         exists (select 1 from pg_catalog.pg_hba_file_rules h where 'guling_backfill' = any (h.user_name) and h.error is null),
         (select w.until from public.crypto_backfill_window w where w.id = 1)
$$;
revoke execute on function backfill_identity_state() from public;
grant execute on function backfill_identity_state() to guling_app;

-- data.reencrypted for one batch (L7): fixed table / column list, outcome keys limited, counts only.
create function backfill_audit(p_table text, p_column text, p_rows integer, p_first text, p_last text, p_outcomes jsonb)
returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := public.guling_tenant();
  who text := public.guling_caller();
  outcomes text;
begin
  if not ((who = 'guling_backfill' and p_table || '.' || p_column <> 'entity_handles.sealed') or (who = 'guling_dataplane' and p_table || '.' || p_column = 'entity_handles.sealed')) then
    raise exception 'backfill_audit: % may not audit %.%', who, p_table, p_column using errcode = '42501';
  end if;
  if p_table || '.' || p_column not in ('sessions.title', 'session_events.payload', 'approvals.title', 'approvals.question', 'approvals.options', 'approvals.answer',
       'tool_writes.args', 'tool_writes.result', 'space_grants.reason', 'break_glass.reason', 'break_glass.review_note', 'entity_handles.sealed') then
    raise exception 'backfill_audit: unknown column' using errcode = '22023';
  end if;
  if p_rows is null or p_rows < 0 or p_outcomes is null or jsonb_typeof(p_outcomes) <> 'object'
     or exists (select 1 from jsonb_each(p_outcomes) e where e.key not in ('done', 'already', 'changed', 'not-terminal', 'covered', 'missing')
                or jsonb_typeof(e.value) <> 'number' or (e.value::text)::numeric < 0 or (e.value::text)::numeric <> trunc((e.value::text)::numeric))
     or octet_length(coalesce(p_first, '')) > 200 or octet_length(coalesce(p_last, '')) > 200 then
    raise exception 'backfill_audit: malformed batch summary' using errcode = '22023';
  end if;
  select '{' || coalesce(string_agg(to_json(e.key)::text || ':' || e.value::text, ',' order by e.key), '') || '}' into outcomes from jsonb_each(p_outcomes) e;
  insert into public.audit_events (tenant_id, type, actor, target, payload) values (tid, 'data.reencrypted', 'system', p_table || '.' || p_column,
    '{"after":{"column":"' || p_column || '","firstKey":' || coalesce(to_json(p_first)::text, 'null') || ',"lastKey":' || coalesce(to_json(p_last)::text, 'null')
    || ',"outcomes":' || outcomes || ',"rows":' || p_rows || ',"table":"' || p_table || '"},"before":null}');
end
$$;
revoke execute on function backfill_audit(text, text, integer, text, text, jsonb) from public;
grant execute on function backfill_audit(text, text, integer, text, text, jsonb) to guling_backfill, guling_dataplane;

-- ── 函数：逐行回填 ────────────────────────────────────────────────
-- Shared body (never granted): lock the row, then missing → already → not-terminal → covered → changed → header
-- check (current, unretired version of the series, same alg; L13) → write ciphertext and clear plaintext → done.
-- p_where / p_terminal / p_covered are constant SQL fragments from the wrappers below (alias t).
create function backfill_apply(p_table text, p_column text, p_purpose text, p_where text, p_terminal text, p_covered text,
                               p_hash_expr text, p_k1 text, p_k2 text, p_sha256 bytea, p_enc bytea)
returns text
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := public.guling_tenant();
  r record;
  cur record;
  dv bigint;
  n integer;
begin
  execute format('select (t.%I is null) as pnull, (t.%I is not null) as enull, (%s) as terminal, (%s) as covered, %s as h from public.%I t where t.tenant_id = $1 and %s for update of t',
                 p_column, p_column || '_enc', p_terminal, p_covered, p_hash_expr, p_table, p_where)
    into r using tid, p_k1, p_k2;
  get diagnostics n = row_count;
  if n = 0 then
    return 'missing';
  end if;
  if r.pnull or r.enull then
    return 'already';
  end if;
  if not r.terminal then
    return 'not-terminal';
  end if;
  if r.covered then
    return 'covered';
  end if;
  if r.h is distinct from p_sha256 then
    return 'changed';
  end if;
  select k.version, k.alg into cur from public.tenant_data_keys k
   where k.tenant_id = tid and k.purpose = p_purpose and k.retired_at is null and now() < k.not_after;
  if cur.version is null or p_enc is null or octet_length(p_enc) < 34 or get_byte(p_enc, 0) <> 1 or get_byte(p_enc, 1) <> cur.alg then
    raise exception 'backfill: ciphertext header is not the current version of the % series', p_purpose using errcode = 'P0001';
  end if;
  dv := (get_byte(p_enc, 2)::bigint << 24) | (get_byte(p_enc, 3) << 16) | (get_byte(p_enc, 4) << 8) | get_byte(p_enc, 5);
  if dv <> cur.version then
    raise exception 'backfill: ciphertext header is not the current version of the % series', p_purpose using errcode = 'P0001';
  end if;
  if p_table = 'session_events' then
    perform set_config('guling.backfill', p_k1 || ':' || p_k2, true);
  end if;
  execute format('update public.%I t set %I = null, %I = $4 where t.tenant_id = $1 and %s', p_table, p_column, p_column || '_enc', p_where)
    using tid, p_k1, p_k2, p_enc;
  if p_table = 'session_events' then
    perform set_config('guling.backfill', '', true);
  end if;
  return 'done';
end
$$;
revoke execute on function backfill_apply(text, text, text, text, text, text, text, text, text, bytea, bytea) from public;

create function backfill_sessions_title(p_id uuid, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('sessions', 'title', 'columns', 't.id = $2::uuid', 'true', 'false', 'sha256(convert_to(t.title::text, ''UTF8''))', p_id::text, null, p_sha256, p_enc) $$;

create function backfill_session_events_payload(p_session uuid, p_seq bigint, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('session_events', 'payload', 'columns', 't.session_id = $2::uuid and t.seq = $3::bigint', 'true',
  't.seq <= coalesce((select max(l.to_seq) from public.audit_checkpoint_leaves l where l.tenant_id = t.tenant_id and l.session_id = t.session_id), 0) and coalesce(current_setting(''guling.backfill_allow_covered'', true), '''') <> ''on''',
  'sha256(convert_to(t.payload::text, ''UTF8''))', p_session::text, p_seq::text, p_sha256, p_enc) $$;

create function backfill_approvals_title(p_id uuid, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('approvals', 'title', 'columns', 't.id = $2::uuid', 't.status <> ''pending''', 'false', 'sha256(convert_to(t.title::text, ''UTF8''))', p_id::text, null, p_sha256, p_enc) $$;

create function backfill_approvals_question(p_id uuid, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('approvals', 'question', 'columns', 't.id = $2::uuid', 't.status <> ''pending''', 'false', 'sha256(convert_to(t.question::text, ''UTF8''))', p_id::text, null, p_sha256, p_enc) $$;

create function backfill_approvals_options(p_id uuid, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('approvals', 'options', 'columns', 't.id = $2::uuid', 't.status <> ''pending''', 'false', 'sha256(convert_to(t.options::text, ''UTF8''))', p_id::text, null, p_sha256, p_enc) $$;

create function backfill_approvals_answer(p_id uuid, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('approvals', 'answer', 'columns', 't.id = $2::uuid', 't.status <> ''pending''', 'false', 'sha256(convert_to(t.answer::text, ''UTF8''))', p_id::text, null, p_sha256, p_enc) $$;

create function backfill_tool_writes_args(p_approval uuid, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('tool_writes', 'args', 'columns', 't.approval_id = $2::uuid',
  't.status not in (''awaiting'', ''approved'', ''executing'') and not exists (select 1 from public.approvals a where a.tenant_id = t.tenant_id and a.id = t.approval_id and a.status = ''pending'')',
  'false', 'sha256(convert_to(t.args::text, ''UTF8''))', p_approval::text, null, p_sha256, p_enc) $$;

create function backfill_tool_writes_result(p_approval uuid, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('tool_writes', 'result', 'columns', 't.approval_id = $2::uuid',
  't.status not in (''awaiting'', ''approved'', ''executing'') and not exists (select 1 from public.approvals a where a.tenant_id = t.tenant_id and a.id = t.approval_id and a.status = ''pending'')',
  'false', 'sha256(convert_to(t.result::text, ''UTF8''))', p_approval::text, null, p_sha256, p_enc) $$;

create function backfill_space_grants_reason(p_id uuid, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('space_grants', 'reason', 'columns', 't.id = $2::uuid', 'true', 'false', 'sha256(convert_to(t.reason::text, ''UTF8''))', p_id::text, null, p_sha256, p_enc) $$;

create function backfill_break_glass_reason(p_id uuid, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('break_glass', 'reason', 'columns', 't.id = $2::uuid', 'true', 'false', 'sha256(convert_to(t.reason::text, ''UTF8''))', p_id::text, null, p_sha256, p_enc) $$;

create function backfill_break_glass_review_note(p_id uuid, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('break_glass', 'review_note', 'columns', 't.id = $2::uuid', 'true', 'false', 'sha256(convert_to(t.review_note::text, ''UTF8''))', p_id::text, null, p_sha256, p_enc) $$;

-- Handle mappings: re-encrypted by the data-plane subcommand under its own identity (M2); expected value sha256(sealed).
create function backfill_entity_handles_sealed(p_handle text, p_sha256 bytea, p_enc bytea) returns text
language sql security definer set search_path = pg_catalog, public, pg_temp
as $$ select public.backfill_apply('entity_handles', 'sealed', 'handles', 't.handle = $2', 'true', 'false', 'sha256(t.sealed)', p_handle, null, p_sha256, p_enc) $$;

do $$
declare
  f text;
begin
  foreach f in array array['backfill_sessions_title(uuid, bytea, bytea)', 'backfill_session_events_payload(uuid, bigint, bytea, bytea)',
    'backfill_approvals_title(uuid, bytea, bytea)', 'backfill_approvals_question(uuid, bytea, bytea)', 'backfill_approvals_options(uuid, bytea, bytea)',
    'backfill_approvals_answer(uuid, bytea, bytea)', 'backfill_tool_writes_args(uuid, bytea, bytea)', 'backfill_tool_writes_result(uuid, bytea, bytea)',
    'backfill_space_grants_reason(uuid, bytea, bytea)', 'backfill_break_glass_reason(uuid, bytea, bytea)', 'backfill_break_glass_review_note(uuid, bytea, bytea)'] loop
    execute format('revoke execute on function %s from public', f);
    execute format('grant execute on function %s to guling_backfill', f);
  end loop;
end
$$;
revoke execute on function backfill_entity_handles_sealed(text, bytea, bytea) from public;
grant execute on function backfill_entity_handles_sealed(text, bytea, bytea) to guling_dataplane;

-- ── 密文列（全部 L3 加密:是；长度约束 NOT VALID，0020 验证）────────────────────
alter table sessions add column title_enc bytea;
alter table session_events add column payload_enc bytea;
alter table approvals add column title_enc bytea, add column question_enc bytea, add column options_enc bytea, add column answer_enc bytea;
alter table tool_writes add column args_enc bytea, add column result_enc bytea;
alter table space_grants add column reason_enc bytea;
alter table break_glass add column reason_enc bytea, add column review_note_enc bytea;
alter table entity_handles add column sealed_enc bytea;

alter table sessions add constraint sessions_title_enc_length check (octet_length(title_enc) between 34 and 850) not valid;
alter table session_events add constraint session_events_payload_enc_length check (octet_length(payload_enc) between 34 and 16777266) not valid;
alter table approvals add constraint approvals_title_enc_length check (octet_length(title_enc) between 34 and 850) not valid;
alter table approvals add constraint approvals_question_enc_length check (octet_length(question_enc) between 34 and 8050) not valid;
alter table approvals add constraint approvals_options_enc_length check (octet_length(options_enc) between 34 and 4914) not valid;
alter table approvals add constraint approvals_answer_enc_length check (octet_length(answer_enc) between 34 and 8050) not valid;
alter table tool_writes add constraint tool_writes_args_enc_length check (octet_length(args_enc) between 34 and 65586) not valid;
alter table tool_writes add constraint tool_writes_result_enc_length check (octet_length(result_enc) between 34 and 8050) not valid;
alter table space_grants add constraint space_grants_reason_enc_length check (octet_length(reason_enc) between 34 and 2050) not valid;
alter table break_glass add constraint break_glass_reason_enc_length check (octet_length(reason_enc) between 34 and 2050) not valid;
alter table break_glass add constraint break_glass_review_note_enc_length check (octet_length(review_note_enc) between 34 and 2050) not valid;
alter table entity_handles add constraint entity_handles_sealed_enc_length check (octet_length(sealed_enc) between 34 and 1121) not valid;

-- At most one of plaintext and ciphertext per row (NOT VALID: existing rows have no ciphertext).
alter table sessions add constraint sessions_title_pair check (title is null or title_enc is null) not valid;
alter table session_events add constraint session_events_payload_pair check (payload is null or payload_enc is null) not valid;
alter table approvals add constraint approvals_title_pair check (title is null or title_enc is null) not valid;
alter table approvals add constraint approvals_question_pair check (question is null or question_enc is null) not valid;
alter table approvals add constraint approvals_options_pair check (options is null or options_enc is null) not valid;
alter table approvals add constraint approvals_answer_pair check (answer is null or answer_enc is null) not valid;
alter table tool_writes add constraint tool_writes_args_pair check (args is null or args_enc is null) not valid;
alter table tool_writes add constraint tool_writes_result_pair check (result is null or result_enc is null) not valid;
alter table space_grants add constraint space_grants_reason_pair check (reason is null or reason_enc is null) not valid;
alter table break_glass add constraint break_glass_reason_pair check (reason is null or reason_enc is null) not valid;
alter table break_glass add constraint break_glass_review_note_pair check (review_note is null or review_note_enc is null) not valid;
alter table entity_handles add constraint entity_handles_sealed_pair check (sealed is null or sealed_enc is null) not valid;

-- Plaintext columns: nullable, no default; their content checks stay (true for NULL).
alter table session_events alter column payload drop not null;
alter table approvals alter column title drop not null, alter column question drop not null, alter column options drop not null, alter column options drop default;
alter table tool_writes alter column args drop not null;
alter table space_grants alter column reason drop not null;
alter table break_glass alter column reason drop not null;
alter table entity_handles alter column sealed drop not null;
alter table approvals drop constraint approvals_check;
alter table approvals add constraint approvals_answered check (status <> 'answered' or ((answer is not null or answer_enc is not null) and decided_by is not null)) not valid;

-- Row keys are bound into the AAD: the application generates every id (v4), the database no longer does.
alter table sessions alter column id drop default;
alter table space_grants alter column id drop default;
alter table break_glass alter column id drop default;

comment on column sessions.title is 'L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）';
comment on column session_events.payload is 'L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）';
comment on column approvals.title is 'L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）';
comment on column approvals.question is 'L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）';
comment on column approvals.options is 'L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）';
comment on column approvals.answer is 'L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）';
comment on column tool_writes.args is 'L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）';
comment on column tool_writes.result is 'L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）';
comment on column space_grants.reason is 'L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）';
comment on column break_glass.reason is 'L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）';
comment on column break_glass.review_note is 'L3 加密:否 回填期间的存量明文（服务角色只读；迁移 0020 删除）';
comment on column entity_handles.sealed is 'L3 加密:否 回填期间的存量映射密文（旧方案，只由 data-plane 回填子命令解开；迁移 0020 删除）';
comment on column sessions.title_enc is 'L3 加密:是 会话标题（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';
comment on column session_events.payload_enc is 'L3 加密:是 标准化事件载荷 JSON（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';
comment on column approvals.title_enc is 'L3 加密:是 待办标题（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';
comment on column approvals.question_enc is 'L3 加密:是 问题原文（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';
comment on column approvals.options_enc is 'L3 加密:是 候选答案 JSON 数组（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';
comment on column approvals.answer_enc is 'L3 加密:是 用户答复原文，只写一次（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';
comment on column tool_writes.args_enc is 'L3 加密:是 写操作参数 JSON（AES-256-GCM 信封加密，HKDF 派生的会话密钥，会话取自已存储的 approvals.session_id，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';
comment on column tool_writes.result_enc is 'L3 加密:是 执行结果文本，只写一次（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';
comment on column space_grants.reason_enc is 'L3 加密:是 申请理由（AES-256-GCM 信封加密，HKDF 派生的租户密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';
comment on column break_glass.reason_enc is 'L3 加密:是 紧急访问理由（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';
comment on column break_glass.review_note_enc is 'L3 加密:是 审查说明，只写一次（AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';
comment on column entity_handles.sealed_enc is 'L3 加密:是 原值的密文（句柄 DEK 系列，AES-256-GCM 信封加密，HKDF 派生密钥，附加数据绑定租户 / 表 / 列 / 句柄与命名空间，规格 020）';
comment on column entity_handles.scheme is 'L1 加密:否 方案版本（1 = HKDF-SHA256 + HMAC-SHA256 句柄；存量 sealed 为 AES-256-GCM 旧方案，sealed_enc 为句柄 DEK 系列）';

-- ── session_events：守护只放行回填的那一种更新 ───────────────────────────
create or replace function session_events_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' and current_setting('guling.purging_session', true) = old.session_id::text then
    return old;
  end if;
  if tg_op = 'UPDATE' and coalesce(current_setting('guling.backfill', true), '') = old.session_id::text || ':' || old.seq
     and old.payload is not null and old.payload_enc is null and new.payload is null and new.payload_enc is not null
     and new.tenant_id = old.tenant_id and new.session_id = old.session_id and new.seq = old.seq and new.type = old.type and new.created_at = old.created_at then
    return new;
  end if;
  raise exception 'session_events is append-only (deletion only through purge_session)' using errcode = 'P0001';
end
$$;

-- ── 授权修订（规格 019 矩阵；列级授权先收回表级再按列授予，T001 P4）──────────────────
-- server (guling_app): never writes plaintext; reads plaintext only while it exists (legacy mode).
revoke insert on sessions from guling_app;
grant insert (id, tenant_id, space_id, member_id, instance_id, kernel_session_id, purpose, preset, status, created_at, updated_at, expires_at) on sessions to guling_app;
revoke update (title) on sessions from guling_app;
grant update (title_enc) on sessions to guling_app;
revoke insert (payload) on session_events from guling_app;
grant insert (payload_enc) on session_events to guling_app;
revoke insert on approvals from guling_app;
grant insert (id, tenant_id, session_id, space_id, member_id, kind, title_enc, question_enc, options_enc, status, answer_enc, decided_by, created_at, expires_at, decided_at) on approvals to guling_app;
revoke update (answer) on approvals from guling_app;
grant update (answer_enc) on approvals to guling_app;
-- tool_writes rows are inserted by the server with the to-do (one transaction); data-plane writes the result.
revoke insert on tool_writes from guling_app;
grant insert (tenant_id, approval_id, connector, tool, args_enc, status, created_at, updated_at) on tool_writes to guling_app;
revoke update (result) on tool_writes from guling_app;
grant update (result_enc) on tool_writes to guling_app;
revoke insert on space_grants from guling_app;
grant insert (id, tenant_id, space_id, member_id, reason_enc, duration_minutes, status, end_reason, roles, requested_at, request_expires_at, decided_by, decided_at, starts_at, expires_at, ended_at, ended_by) on space_grants to guling_app;
revoke insert on break_glass from guling_app;
grant insert (id, tenant_id, session_id, space_id, member_id, reason_enc, minutes, cap_set_by_self, started_at, expires_at, ended_at, end_reason, review_status, reviewed_by, reviewed_at) on break_glass to guling_app;
revoke update (review_note) on break_glass from guling_app;
grant update (review_note_enc) on break_glass to guling_app;

-- data-plane (guling_dataplane)
revoke update (result) on tool_writes from guling_dataplane;
grant update (result_enc) on tool_writes to guling_dataplane;
revoke insert on entity_handles from guling_dataplane;
grant insert (tenant_id, handle, namespace, scheme, sealed_enc) on entity_handles to guling_dataplane;

-- archiver (L6): column-level select on session_events (new columns are not granted implicitly).
revoke select on session_events from guling_archiver;
grant select (tenant_id, session_id, seq, type, payload, payload_enc, created_at) on session_events to guling_archiver;

-- backfill identity (only while a window is open can it log in)
grant select (id, tenant_id, title, title_enc) on sessions to guling_backfill;
grant select (tenant_id, session_id, seq, payload, payload_enc) on session_events to guling_backfill;
grant select (id, tenant_id, session_id, status, title, question, options, answer, title_enc, question_enc, options_enc, answer_enc) on approvals to guling_backfill;
grant select (tenant_id, approval_id, status, args, result, args_enc, result_enc) on tool_writes to guling_backfill;
grant select (id, tenant_id, reason, reason_enc) on space_grants to guling_backfill;
grant select (id, tenant_id, session_id, reason, review_note, reason_enc, review_note_enc) on break_glass to guling_backfill;
grant select (id, code, status) on tenants to guling_backfill;
grant select (tenant_id, session_id, to_seq) on audit_checkpoint_leaves to guling_backfill;
