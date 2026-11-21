-- 0032（规格 021 设计写作 0021，合入时改号：0021 已被规格 036 占用，0022–0031 为阶段 9 与 P1）：国密模式（规格 021，ADR-0026）。intl 部署执行后行为不变（新列取缺省值）。
-- 平台记录 platform_crypto_suite（单行）决定审计链、检查点、确认、DEK、句柄方案与凭据过渡；记录缺失时一律拒绝，
-- 没有缺省分支。切换只允许 intl → sm，只经所有者的 ops_crypto_switch_to_sm()。

-- ── pgcrypto：专用模式，PUBLIC 无权；触发器经所有者函数 guling_sm3 只计算 SM3 ────────────────
create schema if not exists pgcrypto;
do $$
begin
  if exists (select 1 from pg_catalog.pg_extension where extname = 'pgcrypto') then
    -- The volume init script (01-extensions.sh) installed it in public: move it out of every caller's search_path.
    if (select extnamespace::regnamespace::text from pg_catalog.pg_extension where extname = 'pgcrypto') <> 'pgcrypto' then
      alter extension pgcrypto set schema pgcrypto;
    end if;
  else
    create extension pgcrypto with schema pgcrypto;
  end if;
end
$$;
revoke all on schema pgcrypto from public;
revoke execute on all functions in schema pgcrypto from public;

create function guling_sm3(p bytea) returns bytea
language sql immutable strict security definer set search_path = pg_catalog
as $$ select pgcrypto.digest(p, 'sm3') $$;
revoke execute on function guling_sm3(bytea) from public;
grant execute on function guling_sm3(bytea) to guling_app, guling_dataplane, guling_gateway, guling_archiver;

-- The one hash dispatch of the database: by the algorithm the row itself names; unknown names raise.
create function guling_digest(p_alg text, p bytea) returns bytea
language plpgsql immutable set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_alg = 'sha256' then
    return pg_catalog.sha256(p);
  elsif p_alg = 'sm3' then
    return public.guling_sm3(p);
  end if;
  raise exception 'unknown hash algorithm %', p_alg using errcode = 'P0001';
end
$$;

-- ── 平台记录 ─────────────────────────────────────────────────────────
create table platform_crypto_suite (
  id boolean primary key default true check (id),
  suite text not null check (suite in ('intl', 'sm')),
  installed_at timestamptz not null default now(),
  switched_at timestamptz,
  finalized_at timestamptz,
  switch_phase text check (switch_phase in ('locked')),
  switch_locked_roles text[],
  check ((switch_phase is null) = (switch_locked_roles is null)),
  check (suite = 'sm' or switched_at is null)
);
comment on table platform_crypto_suite is '部署的密码套件（规格 021）：平台元数据例外，不带 tenant_id、不启用 RLS；单行，只经 crypto_suite_init / ops_crypto_switch_to_sm / crypto_suite_finalize 写入';
comment on column platform_crypto_suite.id is 'L1 加密:否 固定为 true（至多一行）';
comment on column platform_crypto_suite.suite is 'L1 加密:否 intl（国际算法）/ sm（国密）；只允许 intl → sm';
comment on column platform_crypto_suite.installed_at is 'L1 加密:否 记录写入时间';
comment on column platform_crypto_suite.switched_at is 'L1 加密:否 intl → sm 单向切换的时间（过渡窗口的起点）；新装为空';
comment on column platform_crypto_suite.finalized_at is 'L1 加密:否 完成时间：intl 与新装 sm 在写入时设置；切换后由 crypto_suite_finalize 设置，此前 sm 服务拒绝启动';
comment on column platform_crypto_suite.switch_phase is 'L1 加密:否 切换过程中为 locked（服务角色已改为 NOLOGIN）';
comment on column platform_crypto_suite.switch_locked_roles is 'L1 加密:否 切换过程改为 NOLOGIN 的角色名单（恢复时只恢复这些）';

insert into platform_crypto_suite (suite, finalized_at) select 'intl', now() where exists (select 1 from tenants);

create function platform_crypto_suite_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op <> 'UPDATE' then
    raise exception 'platform_crypto_suite: % is not allowed', tg_op using errcode = 'P0001';
  end if;
  if new.id is distinct from old.id or new.installed_at is distinct from old.installed_at then
    raise exception 'platform_crypto_suite: immutable column changed' using errcode = 'P0001';
  end if;
  if new.suite is distinct from old.suite then
    if not (old.suite = 'intl' and new.suite = 'sm') then
      raise exception 'platform_crypto_suite: only intl -> sm is allowed' using errcode = 'P0001';
    end if;
    new.switched_at := now();
    new.finalized_at := null;
  elsif new.switched_at is distinct from old.switched_at then
    raise exception 'platform_crypto_suite: switched_at is set only by the switch' using errcode = 'P0001';
  elsif new.finalized_at is distinct from old.finalized_at then
    if old.finalized_at is not null or new.suite <> 'sm' then
      raise exception 'platform_crypto_suite: finalized_at is written once, after the switch' using errcode = 'P0001';
    end if;
  end if;
  return new;
end
$$;
create trigger platform_crypto_suite_guard before update or delete on platform_crypto_suite for each row execute function platform_crypto_suite_guard();
create trigger platform_crypto_suite_no_truncate before truncate on platform_crypto_suite for each statement execute function platform_crypto_suite_guard();
grant select on platform_crypto_suite to guling_app, guling_dataplane, guling_gateway, guling_archiver;

-- The current suite; raises when the record is missing (no default, spec 021 AC1).
create function guling_crypto_suite() returns text
language plpgsql stable set search_path = pg_catalog, public, pg_temp
as $$
declare
  s text;
begin
  select p.suite into s from public.platform_crypto_suite p;
  if s is null then
    raise exception 'platform_crypto_suite is missing' using errcode = 'P0001';
  end if;
  return s;
end
$$;

-- New volumes (pnpm stack:up, before the first tenant): insert; same value again is a no-op, another value raises.
create function crypto_suite_init(p_suite text) returns text
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  cur text;
begin
  if p_suite is null or p_suite not in ('intl', 'sm') then
    raise exception 'crypto_suite_init: unknown suite %', p_suite using errcode = '22023';
  end if;
  lock table public.platform_crypto_suite in exclusive mode;
  select p.suite into cur from public.platform_crypto_suite p;
  if cur is not null then
    if cur = p_suite then
      return 'unchanged';
    end if;
    raise exception 'crypto_suite_init: the platform suite is % (requested %)', cur, p_suite using errcode = 'P0001';
  end if;
  if p_suite = 'sm' and exists (select 1 from public.tenants) then
    raise exception 'crypto_suite_init: tenants exist; an existing deployment switches with pnpm crypto:switch-sm' using errcode = 'P0001';
  end if;
  insert into public.platform_crypto_suite (suite, finalized_at) values (p_suite, now());
  return 'initialised';
end
$$;
revoke execute on function crypto_suite_init(text) from public;

create function crypto_suite_finalize() returns boolean
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  n integer;
begin
  update public.platform_crypto_suite set finalized_at = now() where suite = 'sm' and finalized_at is null and switch_phase is null;
  get diagnostics n = row_count;
  return n = 1;
end
$$;
revoke execute on function crypto_suite_finalize() from public;

-- The first tenant cannot exist before the record (spec 021 AC1).
create function tenants_require_crypto_suite() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform public.guling_crypto_suite();
  return new;
end
$$;
create trigger tenants_require_crypto_suite before insert on tenants for each row execute function tenants_require_crypto_suite();

-- ── 审计链：按套件选择 sha256 / sm3；若存在 sha256 行，第一条 sm3 行必须是 audit.alg-switched ──────
alter table audit_events drop constraint audit_events_alg_check;
alter table audit_events add constraint audit_events_alg_check check (alg in ('sha256', 'sm3'));
comment on column audit_events.alg is 'L1 加密:否 哈希算法（sha256 / sm3，规格 021；在哈希输入中）';
comment on column audit_events.hash is 'L1 加密:否 本条哈希（规格 005 设计中的 v1 输入格式；哈希函数按 alg）';

create or replace function audit_events_chain() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  head record;
  suite text;
begin
  perform pg_advisory_xact_lock(hashtextextended('audit:' || new.tenant_id::text, 0));
  suite := public.guling_crypto_suite();
  select e.seq, e.hash, e.alg into head from public.audit_events e where e.tenant_id = new.tenant_id order by e.seq desc limit 1;
  if head.alg = 'sm3' or (suite = 'sm' and head.seq is null) then
    new.alg := 'sm3';
  elsif suite = 'sm' then
    -- A sha256 head under the sm suite: only the switch procedure's row may follow (the reserved-type guard limits the type).
    if new.type <> 'audit.alg-switched' then
      raise exception 'audit_events: chain must switch to sm3 first' using errcode = 'P0001';
    end if;
    new.alg := 'sm3';
  else
    new.alg := 'sha256';
  end if;
  new.seq := coalesce(head.seq, 0) + 1;
  new.prev_hash := coalesce(head.hash, repeat('0', 64));
  new.created_at := clock_timestamp();
  new.hash := encode(public.guling_digest(new.alg, convert_to(concat_ws(E'\n',
    'guling-audit-v1', new.alg, new.tenant_id::text, new.seq::text,
    ((extract(epoch from new.created_at) * 1000000)::bigint)::text,
    new.type, new.actor, new.target, new.payload, new.prev_hash), 'UTF8')), 'hex');
  return new;
end
$$;

-- audit.alg-switched joins the owner-only types (written only by the switch procedure).
create or replace function audit_events_reserved_types() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if (new.type like 'crypto.%' or new.type = 'data.reencrypted' or new.type = 'audit.alg-switched')
     and current_user::text <> (select pg_get_userbyid(c.relowner)::text from pg_class c where c.oid = 'public.audit_events'::regclass) then
    raise exception 'audit_events: % is written only by the database functions', new.type using errcode = 'P0001';
  end if;
  return new;
end
$$;

-- ── 检查点：hash_alg、v: 3 组合、覆盖规则 ────────────────────────────────
alter table audit_checkpoints add column hash_alg text not null default 'sha256' check (hash_alg in ('sha256', 'sm3'));
comment on column audit_checkpoints.hash_alg is 'L1 加密:否 检查点自身哈希与会话事件摘要的算法：sha256（v ≤ 2）/ sm3（v = 3，规格 021）';
comment on column audit_checkpoints.hash is 'L1 加密:否 hash_alg(body)';
comment on column audit_checkpoints.prev_hash is 'L1 加密:否 上一检查点的 hash（按上一检查点的 hash_alg；首个为 64 个 0）';
comment on column audit_checkpoints.kid is 'L1 加密:否 签名公钥标识（SPKI DER 的 SHA-256（Ed25519）或 SM3（SM2）前 16 个十六进制字符）';
comment on column audit_checkpoints.signature is 'L1 加密:否 Ed25519 签名或 SM2 签名 r ‖ s（base64url，86 字符）';
comment on table audit_checkpoints is '审计签名检查点（规格 018 / 021）：每租户每个截止时间一条，Ed25519（v ≤ 2）或 SM2（v = 3）签名的规范 JSON，只追加';

create or replace function audit_checkpoints_chain() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  prev record;
  head text;
  suite text;
  b jsonb;
  v integer;
  body_alg text;
  expect_alg text;
begin
  perform pg_advisory_xact_lock(hashtextextended('checkpoint:' || new.tenant_id::text, 0));
  suite := public.guling_crypto_suite();
  select c.seq, c.hash, c.cutoff, c.audit_seq into prev from public.audit_checkpoints c where c.tenant_id = new.tenant_id order by c.seq desc limit 1;
  if new.seq is distinct from coalesce(prev.seq, 0) + 1 then
    raise exception 'audit_checkpoints: seq must follow the previous checkpoint' using errcode = 'P0001';
  end if;
  if new.prev_hash is distinct from coalesce(prev.hash, repeat('0', 64)) then
    raise exception 'audit_checkpoints: prev_hash does not link' using errcode = 'P0001';
  end if;
  if prev.seq is not null and new.cutoff <= prev.cutoff then
    raise exception 'audit_checkpoints: cutoff must increase' using errcode = 'P0001';
  end if;
  if new.cutoff > now() + interval '5 minutes' then
    raise exception 'audit_checkpoints: cutoff lies in the future' using errcode = 'P0001';
  end if;
  if prev.seq is not null and new.audit_seq < prev.audit_seq then
    raise exception 'audit_checkpoints: audit_seq must not decrease' using errcode = 'P0001';
  end if;
  -- Algorithm combination (spec 021 AC7): v = 3 ⇔ hash_alg sm3 ⇔ audit.alg sm3 ⇔ sig SM2; the sm suite writes only v = 3.
  b := new.body::jsonb;
  v := coalesce((b ->> 'v')::integer, 0);
  body_alg := b -> 'audit' ->> 'alg';
  if v >= 3 then
    if v <> 3 or new.hash_alg <> 'sm3' or b ->> 'hashAlg' is distinct from 'sm3' or body_alg is distinct from 'sm3'
       or b -> 'sessionEvents' ->> 'alg' is distinct from 'sm3' or b -> 'sig' ->> 'alg' is distinct from 'SM2' then
      raise exception 'audit_checkpoints: v 3 requires hashAlg, audit.alg and sessionEvents.alg sm3 and sig.alg SM2' using errcode = 'P0001';
    end if;
  elsif new.hash_alg <> 'sha256' or b ? 'hashAlg' or body_alg is distinct from 'sha256' or b -> 'sig' ->> 'alg' is distinct from 'Ed25519' then
    raise exception 'audit_checkpoints: v ≤ 2 requires sha256 and Ed25519' using errcode = 'P0001';
  end if;
  if suite = 'sm' and new.hash_alg <> 'sm3' then
    raise exception 'audit_checkpoints: the sm suite accepts only v 3 (sm3) checkpoints' using errcode = 'P0001';
  end if;
  if new.hash is distinct from encode(public.guling_digest(new.hash_alg, convert_to(new.body, 'UTF8')), 'hex') then
    raise exception 'audit_checkpoints: hash is not %(body)', new.hash_alg using errcode = 'P0001';
  end if;
  -- The head names the database's current row at audit_seq (genesis for 0).
  if new.audit_seq = 0 then
    head := repeat('0', 64);
  else
    select e.hash into head from public.audit_events e where e.tenant_id = new.tenant_id and e.seq = new.audit_seq;
  end if;
  if head is distinct from new.audit_head then
    raise exception 'audit_checkpoints: audit_head is not the hash of row audit_seq' using errcode = 'P0001';
  end if;
  -- Coverage rule (spec 021 AC5): audit.alg equals the alg of every covered row; with no new rows, the head row's;
  -- with no rows at all, the suite's hash.
  if exists (select 1 from public.audit_events e
              where e.tenant_id = new.tenant_id and e.seq > coalesce(prev.audit_seq, 0) and e.seq <= new.audit_seq
                and e.alg is distinct from body_alg) then
    raise exception 'audit_checkpoints: audit.alg does not match a covered row' using errcode = 'P0001';
  end if;
  if new.audit_seq = 0 then
    expect_alg := case suite when 'sm' then 'sm3' else 'sha256' end;
  else
    select e.alg into expect_alg from public.audit_events e where e.tenant_id = new.tenant_id and e.seq = new.audit_seq;
  end if;
  if expect_alg is distinct from body_alg then
    raise exception 'audit_checkpoints: audit.alg does not match the chain head' using errcode = 'P0001';
  end if;
  new.created_at := now();
  perform set_config('guling.checkpoint', new.tenant_id::text || ':' || new.seq::text, true);
  return new;
end
$$;

create or replace function audit_checkpoint_root_check() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  cp record;
  n integer;
  r bigint;
  root text;
  t uuid := new.tenant_id;
  s bigint;
begin
  if tg_table_name = 'audit_checkpoints' then
    s := new.seq;
  else
    s := new.checkpoint_seq;
  end if;
  select c.events_leaves, c.events_rows, c.events_root, c.hash_alg into cp from public.audit_checkpoints c where c.tenant_id = t and c.seq = s;
  select count(*), coalesce(sum(l.to_seq - l.from_seq), 0),
         encode(public.guling_digest(cp.hash_alg, convert_to(
           case cp.hash_alg when 'sm3' then 'guling-sessev-root-v1-sm3' else 'guling-sessev-root-v1' end
           || E'\n' || coalesce(string_agg(l.leaf, E'\n' order by l.leaf collate "C"), ''), 'UTF8')), 'hex')
    into n, r, root
    from public.audit_checkpoint_leaves l where l.tenant_id = t and l.checkpoint_seq = s;
  if cp.events_leaves is distinct from n or cp.events_rows is distinct from r or cp.events_root is distinct from root then
    raise exception 'audit_checkpoints: leaves do not match the checkpoint root (checkpoint %)', s using errcode = 'P0001';
  end if;
  return null;
end
$$;

-- ── 断点确认：hash_alg ────────────────────────────────────────────────
alter table audit_break_acks add column hash_alg text not null default 'sha256' check (hash_alg in ('sha256', 'sm3'));
comment on column audit_break_acks.hash_alg is 'L1 加密:否 hash 的算法（sha256 / sm3，规格 021；sm 套件下只接受 sm3）';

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
  if public.guling_crypto_suite() = 'sm' and new.hash_alg <> 'sm3' then
    raise exception 'audit_break_acks: the sm suite accepts only sm3 acknowledgements' using errcode = 'P0001';
  end if;
  select coalesce(max(a.seq), 0) + 1 into new.seq from public.audit_break_acks a where a.tenant_id = new.tenant_id;
  new.created_at := now();
  if new.hash is distinct from encode(public.guling_digest(new.hash_alg, convert_to(new.body, 'UTF8')), 'hex') then
    raise exception 'audit_break_acks: hash is not %(body)', new.hash_alg using errcode = 'P0001';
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

-- ── DEK：alg = 2 的包装格式；dek_insert 按套件限制 alg ─────────────────────────
alter table tenant_data_keys drop constraint tenant_data_keys_wrapped;
alter table tenant_data_keys add constraint tenant_data_keys_wrapped check (
  octet_length(wrapped) between 1 and 1024
  and (wrapped ~ '^vault:v[1-9][0-9]{0,5}:[A-Za-z0-9+/]+={0,2}$'
       or wrapped ~ '^smkek:v[1-9][0-9]{0,5}:[A-Za-z0-9+/]+={0,2}$'
       or wrapped ~ '^hsm:[a-z0-9-]{1,32}:v[1-9][0-9]{0,5}:[A-Za-z0-9+/]+={0,2}$')
  and (alg <> 1 or wrapped ~ ('^vault:v' || kek_version || ':'))
  and (alg <> 2 or wrapped ~ ('^(smkek:v' || kek_version || '|hsm:[a-z0-9-]{1,32}:v' || kek_version || '):'))
);
comment on column tenant_data_keys.alg is 'L1 加密:否 列密文算法：1 = AES-256-GCM；2 = SM4-CTR + HMAC-SM3（规格 021；sm 套件下只能新建 2）';
comment on column tenant_data_keys.wrapped is 'L1 加密:是 以对应系列的租户 KEK 包装的 DEK（alg 1：Transit vault:v<N>:；alg 2：软件 SM4 KEK smkek:v<N>: 或密码机 hsm:<适配器>:v<N>:）';

create or replace function dek_insert(p_purpose text, p_version integer, p_alg smallint, p_wrapped text, p_kek_version integer, p_kcv bytea)
returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := public.guling_tenant();
  who text := public.guling_caller();
  suite text := public.guling_crypto_suite();
  n integer;
begin
  if not ((who = 'guling_app' and p_purpose = 'columns') or (who = 'guling_dataplane' and p_purpose = 'handles')) then
    raise exception 'dek_insert: % may not create the % series', who, p_purpose using errcode = '42501';
  end if;
  if p_alg is distinct from (case suite when 'sm' then 2 else 1 end)::smallint then
    raise exception 'dek_insert: the % suite creates only alg % DEKs', suite, case suite when 'sm' then 2 else 1 end using errcode = 'P0001';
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

-- ── 句柄方案：按租户首次使用时固定 ────────────────────────────────────────
alter table tenants add column handle_scheme smallint check (handle_scheme in (1, 2));
comment on column tenants.handle_scheme is 'L1 加密:否 句柄方案（1 = HKDF-SHA256 + HMAC-SHA256；2 = HKDF-SM3 + HMAC-SM3）：首次创建句柄时由 handle_scheme_pin 按平台套件固定，之后不可改（规格 021 AC10）';
-- Tenants with handle mappings already use scheme 1 (spec 012).
update tenants t set handle_scheme = 1 where exists (select 1 from entity_handles h where h.tenant_id = t.id);
grant select (handle_scheme) on tenants to guling_dataplane;

create function tenants_handle_scheme_immutable() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.handle_scheme is not null and new.handle_scheme is distinct from old.handle_scheme then
    raise exception 'tenants: handle_scheme is fixed once set' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger tenants_handle_scheme_immutable before update of handle_scheme on tenants for each row execute function tenants_handle_scheme_immutable();

comment on column entity_handles.scheme is 'L1 加密:否 方案版本（1 = HKDF-SHA256 + HMAC-SHA256；2 = HKDF-SM3 + HMAC-SM3）；须等于所属租户的 handle_scheme；原值加密见 sealed_enc（句柄 DEK 系列）';
create function entity_handles_scheme_check() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  s smallint;
begin
  select t.handle_scheme into s from public.tenants t where t.id = new.tenant_id;
  if s is null or new.scheme is distinct from s then
    raise exception 'entity_handles: scheme must equal the tenant''s handle_scheme' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke execute on function entity_handles_scheme_check() from public;
create trigger entity_handles_scheme_check before insert on entity_handles for each row execute function entity_handles_scheme_check();

-- data-plane, before the tenant's first handle: fixes the scheme by the platform suite (intl → 1, sm → 2).
create function handle_scheme_pin() returns smallint
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := public.guling_tenant();
  s smallint;
begin
  if public.guling_caller() <> 'guling_dataplane' then
    raise exception 'handle_scheme_pin: only the data plane' using errcode = '42501';
  end if;
  update public.tenants t set handle_scheme = case public.guling_crypto_suite() when 'sm' then 2 else 1 end
   where t.id = tid and t.handle_scheme is null;
  select t.handle_scheme into s from public.tenants t where t.id = tid;
  if s is null then
    raise exception 'handle_scheme_pin: unknown tenant' using errcode = 'P0002';
  end if;
  return s;
end
$$;
revoke execute on function handle_scheme_pin() from public;
grant execute on function handle_scheme_pin() to guling_dataplane;

-- ── 成员：OIDC 主体 HMAC 的算法 ────────────────────────────────────────
alter table members add column idp_subject_alg text not null default 'sha256' check (idp_subject_alg in ('sha256', 'sm3'));
comment on column members.idp_subject_alg is 'L1 加密:否 idp_subject_hmac 的算法（sha256 / sm3；存量绑定在下次 SSO 登录成功时改写为 sm3）';
comment on column members.idp_subject_hmac is 'L2 加密:否 已绑定的 IdP 主体的 HMAC-SHA256 或 HMAC-SM3（按 idp_subject_alg；主体原值不落库）';
comment on column members.password_hash is 'L3 加密:否 口令哈希：scrypt$… 或 pbkdf2-sm3$…（前缀区分，规格 021）';
alter table members drop constraint members_idp_unique;
alter table members add constraint members_idp_unique unique (tenant_id, idp_issuer, idp_subject_alg, idp_subject_hmac);

drop function bind_member_idp(uuid, text, text);
create function bind_member_idp(p_member uuid, p_issuer text, p_subject_hmac text, p_alg text)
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
  if p_alg is distinct from (case public.guling_crypto_suite() when 'sm' then 'sm3' else 'sha256' end) then
    raise exception 'bind_member_idp: the subject HMAC algorithm must be the suite''s' using errcode = 'P0001';
  end if;
  update public.members
     set idp_issuer = p_issuer, idp_subject_hmac = p_subject_hmac, idp_subject_alg = p_alg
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
revoke execute on function bind_member_idp(uuid, text, text, text) from public;
grant execute on function bind_member_idp(uuid, text, text, text) to guling_app;

-- sm suite only: an existing sha256 binding of this member, matched exactly, is rewritten to its HMAC-SM3 value.
create function rebind_member_idp_alg(p_member uuid, p_old_hmac text, p_new_hmac text)
returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  n integer;
begin
  if tid is null then
    raise exception 'rebind_member_idp_alg requires a tenant context';
  end if;
  if public.guling_crypto_suite() <> 'sm' then
    raise exception 'rebind_member_idp_alg: only under the sm suite' using errcode = 'P0001';
  end if;
  if p_new_hmac is null or p_new_hmac !~ '^[0-9a-f]{64}$' then
    raise exception 'rebind_member_idp_alg: bad HMAC' using errcode = '22023';
  end if;
  update public.members
     set idp_subject_hmac = p_new_hmac, idp_subject_alg = 'sm3'
   where tenant_id = tid and id = p_member and status = 'active' and sso_enabled
     and idp_subject_alg = 'sha256' and idp_subject_hmac = p_old_hmac;
  get diagnostics n = row_count;
  return n = 1;
end
$$;
revoke execute on function rebind_member_idp_alg(uuid, text, text) from public;
grant execute on function rebind_member_idp_alg(uuid, text, text) to guling_app;

-- ── 凭据存储哈希：注释 ──────────────────────────────────────────────────
comment on column web_sessions.token_hash is 'L3 加密:否 Web 会话令牌的哈希（gws_：SHA-256；gws2_：SM3，按前缀选择；令牌本身不存储）';
comment on column kernel_credentials.credential_hash is 'L3 加密:否 会话凭据的哈希（gls_：SHA-256；gls2_：SM3，按前缀选择；凭据本身不存储）';

-- ── 实例模型凭据的算法 ──────────────────────────────────────────────────
alter table kernel_instances add column model_key_alg text check (model_key_alg in ('ed25519', 'sm2'));
update kernel_instances set model_key_alg = 'ed25519' where model_key_version is not null;
alter table kernel_instances add constraint kernel_instances_model_key_pair check ((model_key_alg is null) = (model_key_version is null));
comment on column kernel_instances.model_key_alg is 'L1 加密:否 实例模型凭据的签名算法：ed25519（glm3_，Transit）/ sm2（glm4_）；网关要求凭据前缀与之一致（规格 021）';
comment on column kernel_instances.model_key_version is 'L1 加密:否 实例模型凭据所用的签名密钥版本（Transit 或 SM2 私钥版本；为空表示 4.3a 之前启动、须重启）';

create function kernel_instances_model_key_alg() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.model_key_alg is not null and (tg_op = 'INSERT' or new.model_key_alg is distinct from old.model_key_alg or new.model_key_version is distinct from old.model_key_version)
     and new.model_key_alg is distinct from (case public.guling_crypto_suite() when 'sm' then 'sm2' else 'ed25519' end) then
    raise exception 'kernel_instances: model_key_alg % does not match the platform suite', new.model_key_alg using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger kernel_instances_model_key_alg before insert or update on kernel_instances for each row execute function kernel_instances_model_key_alg();

-- The gateway learns the instance's algorithm and whether a glm3_ credential is still inside the transition window
-- (database time: intl, or ed25519 instance and now() < switched_at + 24 hours).
-- Starting point: the 0028 definition (two arguments, the turn window and the spec 044 audit fields); spec 021 adds
-- the two trailing columns. The return type changes, so drop and create, and restore 0028's grant.
drop function auth_model_instance(text, integer);
create function auth_model_instance(p_instance_id text, p_grace_seconds integer)
returns table (tenant_id uuid, egress_allowed boolean, trial boolean, instance_class text, domain_only boolean, host_id text, turn_window_open boolean,
               kernel_version text, composition_hash bytea, member_id uuid, space_id uuid, model_key_alg text, legacy_ok boolean)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if p_grace_seconds is null or p_grace_seconds < 0 or p_grace_seconds > 300 then
    raise exception 'grace-out-of-range' using errcode = '22023';
  end if;
  return query
    select i.tenant_id, t.egress_allowed, i.trial, i.instance_class, i.domain_only, i.host_id,
           exists (select 1 from public.sessions s
                   where s.tenant_id = i.tenant_id and s.instance_id = i.id
                     and s.turn_started_at > pg_catalog.now() - interval '30 minutes'
                     and s.turn_seen_at > pg_catalog.now() - interval '120 seconds')
           or coalesce(i.last_turn_ended_at > pg_catalog.now() - pg_catalog.make_interval(secs => p_grace_seconds), false),
           i.kernel_version, i.composition_hash, i.member_id, i.space_id, i.model_key_alg,
           (p.suite = 'intl' or (i.model_key_alg = 'ed25519' and p.switched_at is not null and pg_catalog.now() < p.switched_at + interval '24 hours'))
    from public.kernel_instances i join public.tenants t on t.id = i.tenant_id cross join public.platform_crypto_suite p
    where i.id = p_instance_id and i.status in ('starting', 'ready', 'draining') and t.status = 'active';
end
$$;
revoke execute on function auth_model_instance(text, integer) from public;
grant execute on function auth_model_instance(text, integer) to guling_gateway;

drop function ops_model_key_versions();
create function ops_model_key_versions()
returns table (model_key_alg text, model_key_version integer)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select i.model_key_alg, i.model_key_version from public.kernel_instances i where i.status in ('starting', 'ready', 'draining')
$$;
revoke execute on function ops_model_key_versions() from public;

-- ── 单向切换（所有者；pnpm crypto:switch-sm 的数据库阶段）───────────────────────
-- Sessions of the given roles in this database (other than the caller's own backend).
create function ops_crypto_switch_busy(p_roles text[]) returns integer
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select count(*)::integer from pg_catalog.pg_stat_activity s
   where s.datname = current_database() and s.usename = any(p_roles) and s.pid <> pg_backend_pid()
$$;
revoke execute on function ops_crypto_switch_busy(text[]) from public;

-- Not SECURITY DEFINER and no SET clause: a procedure with either cannot run transaction control; every name in the
-- body is schema-qualified (pg_catalog is searched first). Only the owner (superuser) runs it.
-- 1. lock every login role except the caller, superusers and guling_bao (NOLOGIN, list recorded), commit;
-- 2. sessions of a locked role in this database → restore and raise;
-- 3. one transaction: suite sm, alg-switched per tenant, current DEKs retired, pre-switch credentials expire within
--    24 hours, tenants with handles pinned to scheme 1;
-- 4. restore LOGIN for the recorded roles only; re-raise a failure of 3.
-- Interrupted between 1 and 4: the roles stay NOLOGIN (fail closed) until ops_crypto_switch_resume().
-- Test seam (owner only): guling.switch_fail = 'interrupt' | 'busy' | 'tx'.
-- Step 4.3c part 1 (2026-11-16): the switch ships with part 2 (spec 021 T012). Until then the first statement refuses
-- before anything is read or changed (crypto.sm-not-enabled, fail closed); part 2 replaces the procedure in its own
-- migration without that guard. The body below is the part-2 procedure, tested with the guard removed in a scratch
-- database (crypto-switch.isolation.test.ts).
create procedure ops_crypto_switch_to_sm()
language plpgsql
as $$
declare
  me text := session_user;
  cur record;
  locked text[];
  r text;
  busy integer;
  err text;
  t record;
begin
  raise exception 'crypto.sm-not-enabled: 国密模式尚未启用（4.3c 第二部分）' using errcode = 'P0001'; -- part-1 guard
  select p.suite, p.switch_phase into cur from public.platform_crypto_suite p;
  if cur.suite is null then
    raise exception 'platform_crypto_suite is missing' using errcode = 'P0001';
  end if;
  if cur.switch_phase is not null then
    raise exception 'ops_crypto_switch_to_sm: a switch is in progress; run pnpm crypto:switch-sm --resume' using errcode = 'P0001';
  end if;
  if cur.suite <> 'intl' then
    raise exception 'ops_crypto_switch_to_sm: the platform suite is already %', cur.suite using errcode = 'P0001';
  end if;
  select coalesce(array_agg(a.rolname::text order by a.rolname), '{}') into locked
    from pg_catalog.pg_roles a where a.rolcanlogin and not a.rolsuper and a.rolname <> me and a.rolname <> 'guling_bao';
  update public.platform_crypto_suite set switch_phase = 'locked', switch_locked_roles = locked;
  foreach r in array locked loop
    execute format('alter role %I nologin', r);
  end loop;
  commit;
  if current_setting('guling.switch_fail', true) = 'interrupt' then
    raise exception 'ops_crypto_switch_to_sm: injected interruption' using errcode = 'P0001';
  end if;
  busy := public.ops_crypto_switch_busy(locked);
  if current_setting('guling.switch_fail', true) = 'busy' then
    busy := busy + 1;
  end if;
  if busy = 0 then
    begin
      lock table public.tenants in share mode;
      update public.platform_crypto_suite set suite = 'sm';
      update public.tenants x set handle_scheme = 1 where x.handle_scheme is null and exists (select 1 from public.entity_handles h where h.tenant_id = x.id);
      for t in select x.id from public.tenants x order by x.id loop
        insert into public.audit_events (tenant_id, type, actor, target, payload)
        values (t.id, 'audit.alg-switched', 'system', 'audit', '{"after":{"from":"sha256","to":"sm3"},"before":null}');
        perform public.ops_dek_retire_current(t.id, 'columns');
        perform public.ops_dek_retire_current(t.id, 'handles');
      end loop;
      update public.web_sessions set expires_at = least(expires_at, now() + interval '24 hours') where revoked_at is null;
      update public.kernel_credentials set expires_at = least(expires_at, now() + interval '24 hours') where revoked_at is null;
      if current_setting('guling.switch_fail', true) = 'tx' then
        raise exception 'injected failure';
      end if;
    exception when others then
      err := sqlerrm;
    end;
  else
    err := format('%s session(s) of locked roles are connected', busy);
  end if;
  foreach r in array locked loop
    execute format('alter role %I login', r);
  end loop;
  update public.platform_crypto_suite set switch_phase = null, switch_locked_roles = null;
  commit;
  if err is not null then
    raise exception 'ops_crypto_switch_to_sm: switch refused, roles restored: %', err using errcode = 'P0001';
  end if;
end
$$;
revoke execute on procedure ops_crypto_switch_to_sm() from public;

-- --resume: restores LOGIN for the recorded roles; returns the suite (sm: the switch transaction had committed).
create function ops_crypto_switch_resume() returns text
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  cur record;
  r text;
begin
  select p.suite, p.switch_locked_roles into cur from public.platform_crypto_suite p for update;
  if cur.suite is null then
    raise exception 'platform_crypto_suite is missing' using errcode = 'P0001';
  end if;
  if cur.switch_locked_roles is not null then
    foreach r in array cur.switch_locked_roles loop
      execute format('alter role %I login', r);
    end loop;
    update public.platform_crypto_suite set switch_phase = null, switch_locked_roles = null;
  end if;
  return cur.suite;
end
$$;
revoke execute on function ops_crypto_switch_resume() from public;
