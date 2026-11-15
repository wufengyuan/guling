-- 0017：审计签名检查点、WORM 归档回执、断点确认、会话保留期与清理（规格 018，ADR-0023）。
-- 新表全部带 tenant_id、启用并强制 RLS；检查点写入与清理只属于专用角色 guling_archiver（非超级用户、不能绕过 RLS）。
-- 本迁移不设置、也不改写任何口令：guling_archiver 以 nologin 创建，pnpm stack:up 在它尚无口令时以客户端计算的
-- SCRAM-SHA-256 校验值设置一次（规格 018 设计"部署"；4.3a 以 OpenBao 静态角色接管）。

-- ── 角色 ───────────────────────────────────────────────────────
do $$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'guling_archiver') then
    create role guling_archiver nologin nosuperuser nocreatedb nocreaterole nobypassrls;
  end if;
  execute format('grant connect on database %I to guling_archiver', current_database());
end
$$;
-- Column-level reads only where the archiver needs no more (security review L2): tenant id and code, the session's
-- tenant (RLS), id and timestamps. Audit rows and session events are read whole (hashing).
grant select (id, code) on tenants to guling_archiver;
grant select (id, tenant_id, created_at, closed_at) on sessions to guling_archiver;
grant select on audit_events, session_events to guling_archiver;

-- 通用只追加守护：报错带表名。
create function append_only_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = 'P0001';
end
$$;

-- ── 检查点 ─────────────────────────────────────────────────────
create table audit_checkpoints (
  tenant_id uuid not null references tenants (id),
  seq bigint not null check (seq > 0),
  cutoff timestamptz not null,
  status text not null check (status in ('ok', 'broken')),
  audit_seq bigint not null check (audit_seq >= 0),
  audit_head text not null check (audit_head ~ '^[0-9a-f]{64}$'),
  events_root text not null check (events_root ~ '^[0-9a-f]{64}$'),
  events_leaves integer not null check (events_leaves >= 0),
  events_rows bigint not null check (events_rows >= 0),
  anomalies integer not null check (anomalies >= 0),
  prev_hash text not null check (prev_hash ~ '^[0-9a-f]{64}$'),
  body text not null check (octet_length(body) between 2 and 65536 and position(E'\n' in body) = 0 and position(E'\r' in body) = 0),
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  kid text not null check (kid ~ '^[0-9a-f]{16}$'),
  signature text not null check (signature ~ '^[A-Za-z0-9_-]{86}$'),
  created_at timestamptz not null,
  primary key (tenant_id, seq),
  unique (tenant_id, cutoff)
);
comment on table audit_checkpoints is '审计签名检查点（规格 018）：每租户每个截止时间一条，Ed25519 签名的规范 JSON，只追加';
comment on column audit_checkpoints.tenant_id is 'L1 加密:否 所属租户';
comment on column audit_checkpoints.seq is 'L1 加密:否 租户内检查点序号（从 1 连续）';
comment on column audit_checkpoints.cutoff is 'L1 加密:否 截止时间（UTC 日结束，或运维即时检查点的数据库时间减 1 分钟）';
comment on column audit_checkpoints.status is 'L1 加密:否 ok / broken（有未处置的断点）';
comment on column audit_checkpoints.audit_seq is 'L1 加密:否 截止前最后一条审计记录的序号（无记录为 0）';
comment on column audit_checkpoints.audit_head is 'L1 加密:否 该审计记录的哈希（链头；无记录为 64 个 0）';
comment on column audit_checkpoints.events_root is 'L1 加密:否 本期会话事件摘要根';
comment on column audit_checkpoints.events_leaves is 'L1 加密:否 本期叶子数';
comment on column audit_checkpoints.events_rows is 'L1 加密:否 本期覆盖的会话事件行数';
comment on column audit_checkpoints.anomalies is 'L1 加密:否 本期会话异常数';
comment on column audit_checkpoints.prev_hash is 'L1 加密:否 上一检查点规范文本的 SHA-256（首个为 64 个 0）';
comment on column audit_checkpoints.body is 'L1 加密:否 规范 JSON 文本（签名对象，≤ 64 KiB，无换行）';
comment on column audit_checkpoints.hash is 'L1 加密:否 sha256(body)';
comment on column audit_checkpoints.kid is 'L1 加密:否 签名公钥标识（SPKI DER 的 SHA-256 前 16 个十六进制字符）';
comment on column audit_checkpoints.signature is 'L1 加密:否 Ed25519 签名（base64url，86 字符）';
comment on column audit_checkpoints.created_at is 'L1 加密:否 写入时间（触发器强制为数据库 now()）';

create function audit_checkpoints_chain() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  prev record;
  head text;
begin
  perform pg_advisory_xact_lock(hashtextextended('checkpoint:' || new.tenant_id::text, 0));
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
  if new.hash is distinct from encode(sha256(convert_to(new.body, 'UTF8')), 'hex') then
    raise exception 'audit_checkpoints: hash is not sha256(body)' using errcode = 'P0001';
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
  new.created_at := now();
  -- Leaves may only be added to this checkpoint, in this transaction (savepoint-safe, unlike xmin).
  perform set_config('guling.checkpoint', new.tenant_id::text || ':' || new.seq::text, true);
  return new;
end
$$;
create trigger audit_checkpoints_chain before insert on audit_checkpoints for each row execute function audit_checkpoints_chain();
create trigger audit_checkpoints_no_update before update or delete on audit_checkpoints for each row execute function append_only_guard();
create trigger audit_checkpoints_no_truncate before truncate on audit_checkpoints for each statement execute function append_only_guard();
alter table audit_checkpoints enable row level security;
alter table audit_checkpoints force row level security;
create policy tenant_isolation on audit_checkpoints
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select on audit_checkpoints to guling_app;
grant select, insert on audit_checkpoints to guling_archiver;

-- ── 叶子 ───────────────────────────────────────────────────────
create table audit_checkpoint_leaves (
  tenant_id uuid not null,
  checkpoint_seq bigint not null,
  session_id uuid not null,
  from_seq bigint not null check (from_seq >= 0),
  to_seq bigint not null,
  segment_hash text not null check (segment_hash ~ '^[0-9a-f]{64}$'),
  leaf text not null check (leaf ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null,
  primary key (tenant_id, checkpoint_seq, session_id),
  foreign key (tenant_id, checkpoint_seq) references audit_checkpoints (tenant_id, seq),
  check (to_seq > from_seq)
);
comment on table audit_checkpoint_leaves is '检查点叶子（规格 018）：每个会话在一期内新增的一段 (from, to]；会话被清理后保留，只追加';
comment on column audit_checkpoint_leaves.tenant_id is 'L1 加密:否 所属租户';
comment on column audit_checkpoint_leaves.checkpoint_seq is 'L1 加密:否 所属检查点序号';
comment on column audit_checkpoint_leaves.session_id is 'L1 加密:否 会话标识（无外键：会话可被清理，叶子保留）';
comment on column audit_checkpoint_leaves.from_seq is 'L1 加密:否 段起点（不含），等于该会话上一叶子的 to_seq';
comment on column audit_checkpoint_leaves.to_seq is 'L1 加密:否 段终点（含）';
comment on column audit_checkpoint_leaves.segment_hash is 'L1 加密:否 段哈希（各行哈希按序号以换行连接后的 SHA-256）';
comment on column audit_checkpoint_leaves.leaf is 'L1 加密:否 叶子哈希';
comment on column audit_checkpoint_leaves.created_at is 'L1 加密:否 写入时间（触发器强制为数据库 now()）';
create index audit_checkpoint_leaves_session on audit_checkpoint_leaves (tenant_id, session_id, to_seq desc);

create function audit_checkpoint_leaves_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  watermark bigint;
  made timestamptz;
begin
  if current_setting('guling.checkpoint', true) is distinct from new.tenant_id::text || ':' || new.checkpoint_seq::text then
    raise exception 'audit_checkpoint_leaves: leaves may only be added with their checkpoint, in the same transaction' using errcode = 'P0001';
  end if;
  -- Second line: the checkpoint row itself was written in this transaction (its created_at is this transaction's now()).
  select c.created_at into made from public.audit_checkpoints c where c.tenant_id = new.tenant_id and c.seq = new.checkpoint_seq;
  if made is distinct from now() then
    raise exception 'audit_checkpoint_leaves: the checkpoint was not written in this transaction' using errcode = 'P0001';
  end if;
  -- Covered sequence = the later of the session's last leaf and a session acknowledgement's reset watermark (the same
  -- rule as the archiver's; rows between them were acknowledged as uncovered).
  select greatest(
           coalesce((select max(l.to_seq) from public.audit_checkpoint_leaves l where l.tenant_id = new.tenant_id and l.session_id = new.session_id), 0),
           coalesce((select max(a.watermark) from public.audit_break_acks a where a.tenant_id = new.tenant_id and a.kind = 'session' and a.session_id = new.session_id), 0))
    into watermark;
  if new.from_seq is distinct from watermark then
    raise exception 'audit_checkpoint_leaves: from_seq must equal the session''s covered sequence' using errcode = 'P0001';
  end if;
  new.created_at := now();
  return new;
end
$$;
create trigger audit_checkpoint_leaves_guard before insert on audit_checkpoint_leaves for each row execute function audit_checkpoint_leaves_guard();
create trigger audit_checkpoint_leaves_no_update before update or delete on audit_checkpoint_leaves for each row execute function append_only_guard();
create trigger audit_checkpoint_leaves_no_truncate before truncate on audit_checkpoint_leaves for each statement execute function append_only_guard();

-- At commit: the checkpoint's leaf count, row count and byte-ordered root equal its columns. Fires for the checkpoint and
-- again for every leaf added later (a leaf smuggled into an old checkpoint breaks that checkpoint's root).
create function audit_checkpoint_root_check() returns trigger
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
  select c.events_leaves, c.events_rows, c.events_root into cp from public.audit_checkpoints c where c.tenant_id = t and c.seq = s;
  select count(*), coalesce(sum(l.to_seq - l.from_seq), 0),
         encode(sha256(convert_to('guling-sessev-root-v1' || E'\n' || coalesce(string_agg(l.leaf, E'\n' order by l.leaf collate "C"), ''), 'UTF8')), 'hex')
    into n, r, root
    from public.audit_checkpoint_leaves l where l.tenant_id = t and l.checkpoint_seq = s;
  if cp.events_leaves is distinct from n or cp.events_rows is distinct from r or cp.events_root is distinct from root then
    raise exception 'audit_checkpoints: leaves do not match the checkpoint root (checkpoint %)', s using errcode = 'P0001';
  end if;
  return null;
end
$$;
create constraint trigger audit_checkpoints_root after insert on audit_checkpoints deferrable initially deferred for each row execute function audit_checkpoint_root_check();
create constraint trigger audit_checkpoint_leaves_root after insert on audit_checkpoint_leaves deferrable initially deferred for each row execute function audit_checkpoint_root_check();

alter table audit_checkpoint_leaves enable row level security;
alter table audit_checkpoint_leaves force row level security;
create policy tenant_isolation on audit_checkpoint_leaves
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select on audit_checkpoint_leaves to guling_app;
grant select, insert on audit_checkpoint_leaves to guling_archiver;

-- ── 断点确认（只有所有者可插入）─────────────────────────────────
create table audit_break_acks (
  tenant_id uuid not null references tenants (id),
  id uuid not null default gen_random_uuid(),
  seq bigint not null,
  kind text not null check (kind in ('chain', 'session', 'archive')),
  checkpoint_seq bigint,
  session_id uuid,
  watermark bigint,
  objects jsonb check (objects is null or (jsonb_typeof(objects) = 'array' and octet_length(objects::text) <= 16384)),
  code text not null check (code ~ '^[a-z][a-z0-9-]{2,40}$'),
  ticket text not null check (ticket ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$'),
  rebase_seq bigint,
  rebase_head text check (rebase_head ~ '^[0-9a-f]{64}$'),
  body text not null check (octet_length(body) <= 32768 and position(E'\n' in body) = 0),
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, seq),
  constraint audit_break_acks_chain check (kind <> 'chain' or (checkpoint_seq is not null and rebase_seq is not null and rebase_head is not null and session_id is null and watermark is null and objects is null)),
  constraint audit_break_acks_session check (kind <> 'session' or (session_id is not null and watermark is not null and checkpoint_seq is null and rebase_seq is null and objects is null)),
  constraint audit_break_acks_archive check (kind <> 'archive' or (checkpoint_seq is not null and objects is not null and session_id is null and rebase_seq is null and watermark is null))
);
comment on table audit_break_acks is '断点确认（规格 018）：数据库所有者以 pnpm audit:ack 登记，只追加；应用与 archiver 只读';
comment on column audit_break_acks.tenant_id is 'L1 加密:否 所属租户';
comment on column audit_break_acks.id is 'L1 加密:否 确认标识';
comment on column audit_break_acks.seq is 'L1 加密:否 租户内确认序号（触发器分配，从 1 连续；归档重发键 -r<序号>）';
comment on column audit_break_acks.kind is 'L1 加密:否 chain（断点）/ session（会话异常）/ archive（归档不一致）';
comment on column audit_break_acks.checkpoint_seq is 'L1 加密:否 chain：被确认的 broken 检查点；archive：不一致的检查点';
comment on column audit_break_acks.session_id is 'L1 加密:否 session：被确认的会话';
comment on column audit_break_acks.watermark is 'L1 加密:否 session：重置后的水位（登记时该会话最大事件序号）';
comment on column audit_break_acks.objects is 'L1 加密:否 archive：登记时所见的对象键与版本（≤ 16 KiB）';
comment on column audit_break_acks.code is 'L1 加密:否 原因码（受格式约束，不接受自由文本）';
comment on column audit_break_acks.ticket is 'L1 加密:否 工单号（受格式约束）';
comment on column audit_break_acks.rebase_seq is 'L1 加密:否 chain：重新锚定的审计序号';
comment on column audit_break_acks.rebase_head is 'L1 加密:否 chain：重新锚定的链头（登记时该序号行的哈希）';
comment on column audit_break_acks.body is 'L1 加密:否 规范 JSON 文本';
comment on column audit_break_acks.hash is 'L1 加密:否 sha256(body)';
comment on column audit_break_acks.created_at is 'L1 加密:否 登记时间';

create function audit_break_acks_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  st text;
  head text;
  wm bigint;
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
  else
    if not exists (select 1 from public.audit_checkpoints c where c.tenant_id = new.tenant_id and c.seq = new.checkpoint_seq) then
      raise exception 'audit_break_acks: unknown checkpoint' using errcode = 'P0001';
    end if;
  end if;
  return new;
end
$$;
create trigger audit_break_acks_guard before insert on audit_break_acks for each row execute function audit_break_acks_guard();
create trigger audit_break_acks_no_update before update or delete on audit_break_acks for each row execute function append_only_guard();
create trigger audit_break_acks_no_truncate before truncate on audit_break_acks for each statement execute function append_only_guard();
alter table audit_break_acks enable row level security;
alter table audit_break_acks force row level security;
create policy tenant_isolation on audit_break_acks
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select on audit_break_acks to guling_app, guling_archiver;

-- ── 归档回执 ───────────────────────────────────────────────────
create table audit_archive_receipts (
  tenant_id uuid not null,
  checkpoint_seq bigint not null,
  part smallint not null check (part between 0 and 999),
  parts smallint not null check (parts between 1 and 1000),
  attempt bigint not null default 0 check (attempt >= 0),
  object_key text not null check (length(object_key) between 1 and 200),
  version_id text not null check (length(version_id) between 1 and 1024),
  etag text not null check (length(etag) <= 200),
  checksum_sha256 text not null check (checksum_sha256 ~ '^[A-Za-z0-9+/]{43}=$'),
  retain_until timestamptz not null,
  archived_at timestamptz not null,
  primary key (tenant_id, checkpoint_seq, part, attempt),
  foreign key (tenant_id, checkpoint_seq) references audit_checkpoints (tenant_id, seq),
  check (part < parts)
);
comment on table audit_archive_receipts is '归档回执（规格 018）：每个检查点每部分一条（归档类确认后的重发另起 attempt），只追加';
comment on column audit_archive_receipts.tenant_id is 'L1 加密:否 所属租户';
comment on column audit_archive_receipts.checkpoint_seq is 'L1 加密:否 检查点序号';
comment on column audit_archive_receipts.part is 'L1 加密:否 部分号（从 0 起）';
comment on column audit_archive_receipts.parts is 'L1 加密:否 该检查点的总部分数';
comment on column audit_archive_receipts.attempt is 'L1 加密:否 0 为首次归档；重发时为归档类确认的序号';
comment on column audit_archive_receipts.object_key is 'L1 加密:否 对象键';
comment on column audit_archive_receipts.version_id is 'L1 加密:否 对象版本号';
comment on column audit_archive_receipts.etag is 'L1 加密:否 ETag';
comment on column audit_archive_receipts.checksum_sha256 is 'L1 加密:否 该部分内容的 SHA-256（base64）';
comment on column audit_archive_receipts.retain_until is 'L1 加密:否 对象锁保留截止时间';
comment on column audit_archive_receipts.archived_at is 'L1 加密:否 写入时间（触发器强制为数据库 now()）';

create function audit_archive_receipts_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  prev_parts smallint;
  prev_done bigint;
  same_parts smallint;
  done bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended('receipt:' || new.tenant_id::text, 0));
  -- The previous checkpoint is fully archived (every part has a receipt of some attempt).
  if new.checkpoint_seq > 1 then
    select max(r.parts), count(distinct r.part) into prev_parts, prev_done
      from public.audit_archive_receipts r where r.tenant_id = new.tenant_id and r.checkpoint_seq = new.checkpoint_seq - 1;
    if prev_parts is null or prev_done < prev_parts then
      raise exception 'audit_archive_receipts: the previous checkpoint is not fully archived' using errcode = 'P0001';
    end if;
  end if;
  -- Parts of one attempt arrive in order and agree on the part count.
  select max(r.parts), count(*) into same_parts, done
    from public.audit_archive_receipts r where r.tenant_id = new.tenant_id and r.checkpoint_seq = new.checkpoint_seq and r.attempt = new.attempt;
  if done > 0 and same_parts is distinct from new.parts then
    raise exception 'audit_archive_receipts: part count differs within one attempt' using errcode = 'P0001';
  end if;
  if new.part <> done then
    raise exception 'audit_archive_receipts: parts must be recorded in order' using errcode = 'P0001';
  end if;
  if new.attempt > 0 and not exists (
    select 1 from public.audit_break_acks a
    where a.tenant_id = new.tenant_id and a.seq = new.attempt and a.kind = 'archive' and a.checkpoint_seq = new.checkpoint_seq) then
    raise exception 'audit_archive_receipts: a re-send needs an archive acknowledgement for this checkpoint' using errcode = 'P0001';
  end if;
  new.archived_at := now();
  return new;
end
$$;
create trigger audit_archive_receipts_guard before insert on audit_archive_receipts for each row execute function audit_archive_receipts_guard();
create trigger audit_archive_receipts_no_update before update or delete on audit_archive_receipts for each row execute function append_only_guard();
create trigger audit_archive_receipts_no_truncate before truncate on audit_archive_receipts for each statement execute function append_only_guard();
alter table audit_archive_receipts enable row level security;
alter table audit_archive_receipts force row level security;
create policy tenant_isolation on audit_archive_receipts
  using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
grant select on audit_archive_receipts to guling_app;
grant select, insert on audit_archive_receipts to guling_archiver;

-- ── 租户保留期 ─────────────────────────────────────────────────
alter table tenants add column session_retention_days integer check (session_retention_days is null or session_retention_days between 186 and 3650);
alter table tenants add column session_pending_retention_days integer check (session_pending_retention_days is null or session_pending_retention_days between 186 and 3650);
alter table tenants add column session_purge_not_before timestamptz;
comment on column tenants.session_retention_days is 'L1 加密:否 会话保留天数（186–3650；null 为永不清理，默认）';
comment on column tenants.session_pending_retention_days is 'L1 加密:否 待生效的缩短值（冷静期结束后生效；null 为无）';
comment on column tenants.session_purge_not_before is 'L1 加密:否 冷静期截止：此前该租户不清理任何会话';

-- Effective retention: a pending shortening applies once its cooling period has passed (no job rewrites the columns).
create function tenant_effective_retention(p_days integer, p_pending integer, p_not_before timestamptz)
returns integer
language sql stable set search_path = pg_catalog
as $$
  select case when p_pending is not null and p_not_before is not null and p_not_before <= pg_catalog.now() then p_pending else p_days end
$$;

-- ── 管理员与审计员互斥（应用层已检查，此为数据库兜底）──────────────
do $$
begin
  if exists (select 1 from public.members m where 'tenant_admin' = any(m.tenant_roles) and 'auditor' = any(m.tenant_roles)) then
    raise exception '迁移 0017 失败：存在同时持有 tenant_admin 与 auditor 的成员，请先在控制台调整其角色';
  end if;
end
$$;
alter table members add constraint members_admin_auditor_exclusive check (not ('tenant_admin' = any(tenant_roles) and 'auditor' = any(tenant_roles)));

-- ── 审计查询的会话筛选索引（2.10 推迟项）────────────────────────
-- jsonb operators are not leakproof, so under RLS they can never become index conditions: a leakproof wrapper (it never
-- raises — errors map to null) lets the session filter use the index and the OR become a BitmapOr. LEAKPROOF needs a
-- superuser; without one the function is created without it (the index still exists, the plan is just less precise).
do $do$
begin
  execute $f$create function audit_payload_session(p text) returns text
    language plpgsql immutable strict leakproof parallel safe set search_path = pg_catalog
    as $b$ begin return (p::jsonb -> 'after' ->> 'sessionId'); exception when others then return null; end $b$$f$;
exception when insufficient_privilege then
  execute $f$create function audit_payload_session(p text) returns text
    language plpgsql immutable strict parallel safe set search_path = pg_catalog
    as $b$ begin return (p::jsonb -> 'after' ->> 'sessionId'); exception when others then return null; end $b$$f$;
end
$do$;
grant execute on function audit_payload_session(text) to guling_app;
create index audit_events_target on audit_events (tenant_id, target);
create index audit_events_session on audit_events (tenant_id, audit_payload_session(payload));

-- ── sessions.closed_at 由数据库独占写入 ──────────────────────────
revoke update (closed_at) on sessions from guling_app;
create function sessions_closed_at() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'INSERT' then
    new.closed_at := null;
  elsif old.status not in ('closed', 'interrupted') and new.status in ('closed', 'interrupted') then
    new.closed_at := now();
  else
    new.closed_at := old.closed_at;
  end if;
  return new;
end
$$;
create trigger sessions_closed_at before insert or update on sessions for each row execute function sessions_closed_at();
comment on column sessions.closed_at is 'L1 加密:否 结束时间：状态首次进入 closed 或 interrupted 时由触发器写入，此后不变（规格 018；保留期起算点）';

-- ── session_events：数据库决定时间与序号，只追加（清理除外）────────
revoke insert on session_events from guling_app;
grant insert (tenant_id, session_id, seq, type, payload) on session_events to guling_app;
create index session_events_created on session_events (tenant_id, created_at);

create function session_events_stamp() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  top bigint;
begin
  new.created_at := now();
  -- An invisible / foreign session is left to the foreign key (and RLS) to refuse.
  if exists (select 1 from public.sessions s where s.tenant_id = new.tenant_id and s.id = new.session_id) then
    select max(e.seq) into top from public.session_events e where e.session_id = new.session_id;
    if new.seq is distinct from coalesce(top, 0) + 1 then
      raise exception 'session_events: seq must be the session''s maximum plus one' using errcode = 'P0001';
    end if;
  end if;
  return new;
end
$$;
create trigger session_events_stamp before insert on session_events for each row execute function session_events_stamp();

create function session_events_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' and current_setting('guling.purging_session', true) = old.session_id::text then
    return old;
  end if;
  raise exception 'session_events is append-only (deletion only through purge_session)' using errcode = 'P0001';
end
$$;
create trigger session_events_guard before update or delete on session_events for each row execute function session_events_guard();
create trigger session_events_no_truncate before truncate on session_events for each statement execute function session_events_guard();
comment on column session_events.created_at is 'L1 加密:否 记录时间（触发器强制为数据库 now()，应用不可写入；参与检查点行哈希）';

-- ── 函数 ───────────────────────────────────────────────────────
-- Times in audit payloads: UTC, millisecond ISO (same shape as JavaScript's toISOString()).
create function audit_iso(p timestamptz) returns text
language sql immutable set search_path = pg_catalog
as $$
  select case when p is null then 'null' else '"' || pg_catalog.to_char(p at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') || '"' end
$$;

create function set_tenant_session_retention(p_days integer, p_actor uuid)
returns table (before_days integer, effective_days integer, pending_days integer, purge_not_before timestamptz)
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  t record;
  effective integer;
  new_days integer;
  new_pending integer;
  new_not_before timestamptz;
begin
  if tid is null then
    raise exception 'set_tenant_session_retention requires a tenant context';
  end if;
  if p_days is not null and (p_days < 186 or p_days > 3650) then
    raise exception 'session retention must be null or between 186 and 3650 days' using errcode = '22023';
  end if;
  -- FOR NO KEY UPDATE: compatible with the audit foreign key's KEY SHARE (migration 0013).
  select x.session_retention_days, x.session_pending_retention_days, x.session_purge_not_before into t
    from public.tenants x where x.id = tid for no key update;
  if not found then
    raise exception 'tenant not found';
  end if;
  if not exists (select 1 from public.members m where m.tenant_id = tid and m.id = p_actor and m.status = 'active' and 'tenant_admin' = any(m.tenant_roles)) then
    raise exception 'only an active tenant administrator may change the session retention' using errcode = '42501';
  end if;
  effective := public.tenant_effective_retention(t.session_retention_days, t.session_pending_retention_days, t.session_purge_not_before);
  new_not_before := t.session_purge_not_before;
  if p_days is not null and (effective is null or p_days < effective) then
    -- Shortening (the first setting counts as one): pending until a 7-day cooling period has passed.
    new_days := effective;
    new_pending := p_days;
    new_not_before := greatest(coalesce(t.session_purge_not_before, '-infinity'::timestamptz), now() + interval '7 days');
  else
    -- Longer, equal or back to "never": immediately, cooling period unchanged.
    new_days := p_days;
    new_pending := null;
  end if;
  update public.tenants set session_retention_days = new_days, session_pending_retention_days = new_pending, session_purge_not_before = new_not_before where id = tid;
  insert into public.audit_events (tenant_id, type, actor, target, payload) values (tid, 'tenant.retention-changed', p_actor::text, tid::text,
    '{"after":{"days":' || coalesce(new_days::text, 'null') || ',"pendingDays":' || coalesce(new_pending::text, 'null') || ',"purgeNotBefore":' || public.audit_iso(new_not_before)
    || ',"requestedDays":' || coalesce(p_days::text, 'null') || '},"before":{"days":' || coalesce(effective::text, 'null') || '}}');
  return query select effective, new_days, new_pending, new_not_before;
end
$$;
revoke execute on function set_tenant_session_retention(integer, uuid) from public;
grant execute on function set_tenant_session_retention(integer, uuid) to guling_app;

create function sessions_to_purge(p_limit integer)
returns table (id uuid)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  t record;
  days integer;
begin
  if tid is null then
    raise exception 'sessions_to_purge requires a tenant context';
  end if;
  select x.session_retention_days, x.session_pending_retention_days, x.session_purge_not_before into t from public.tenants x where x.id = tid;
  days := public.tenant_effective_retention(t.session_retention_days, t.session_pending_retention_days, t.session_purge_not_before);
  if days is null or (t.session_purge_not_before is not null and t.session_purge_not_before > now()) then
    return;
  end if;
  return query
    select s.id from public.sessions s
    where s.tenant_id = tid and s.status in ('closed', 'interrupted') and s.closed_at is not null
      and s.closed_at < now() - make_interval(days => days)
    order by s.closed_at
    limit least(greatest(coalesce(p_limit, 1), 1), 500);
end
$$;
revoke execute on function sessions_to_purge(integer) from public;
grant execute on function sessions_to_purge(integer) to guling_archiver;

create function purge_session(p_session uuid, p_max_lag_days integer)
returns table (outcome text, events bigint, max_seq bigint, approvals bigint, tool_writes bigint, break_glass bigint, checkpoint_seq bigint)
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  t record;
  s record;
  days integer;
  n_events bigint;
  top bigint;
  covered bigint;
  cover_cp bigint;
  first_cp bigint;
  archived_cp bigint;
  archived_cutoff timestamptz;
  latest_status text;
  n_approvals bigint;
  n_writes bigint;
  n_bg bigint;
  n_cred bigint;
  lag integer := least(greatest(coalesce(p_max_lag_days, 1), 1), 30);
begin
  if tid is null then
    raise exception 'purge_session requires a tenant context';
  end if;
  select x.session_retention_days, x.session_pending_retention_days, x.session_purge_not_before into t from public.tenants x where x.id = tid;
  days := public.tenant_effective_retention(t.session_retention_days, t.session_pending_retention_days, t.session_purge_not_before);
  select x.id, x.space_id, x.member_id, x.status, x.created_at, x.closed_at into s from public.sessions x where x.tenant_id = tid and x.id = p_session for update;
  if not found then
    return query select 'not-found'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 1. Ended, retention on, expired.
  if s.status not in ('closed', 'interrupted') or s.closed_at is null then
    return query select 'not-ended'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 2. Cooling period.
  if t.session_purge_not_before is not null and t.session_purge_not_before > now() then
    return query select 'cooling'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  if days is null then
    return query select 'retention-off'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  if s.closed_at >= now() - make_interval(days => days) then
    return query select 'not-expired'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 3. Open to-dos and writes.
  if exists (select 1 from public.approvals a where a.tenant_id = tid and a.session_id = p_session and a.status = 'pending')
     or exists (select 1 from public.tool_writes w join public.approvals a on a.tenant_id = w.tenant_id and a.id = w.approval_id
                where w.tenant_id = tid and a.session_id = p_session and w.status in ('awaiting', 'approved', 'executing', 'unknown')) then
    return query select 'pending'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 4. Break-glass access still running or not yet reviewed (spec 017).
  if exists (select 1 from public.break_glass b where b.tenant_id = tid and b.session_id = p_session and (b.ended_at is null or b.review_status = 'pending')) then
    return query select 'review-pending'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- An acknowledged session anomaly left rows between its last leaf and the reset watermark unsigned: never purged
  -- (leaves resume from the watermark, so the coverage check below alone would not notice).
  if exists (select 1 from public.audit_break_acks a where a.tenant_id = tid and a.kind = 'session' and a.session_id = p_session) then
    return query select 'acknowledged'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 5. Covered by leaves and by an archived checkpoint whose cutoff is not before the end.
  select count(*), max(e.seq) into n_events, top from public.session_events e where e.tenant_id = tid and e.session_id = p_session;
  select max(l.to_seq) into covered from public.audit_checkpoint_leaves l where l.tenant_id = tid and l.session_id = p_session;
  if top is not null and (covered is null or covered < top) then
    return query select 'not-covered'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  first_cp := 0;
  if top is not null then
    select min(l.checkpoint_seq) into first_cp from public.audit_checkpoint_leaves l where l.tenant_id = tid and l.session_id = p_session and l.to_seq >= top;
  end if;
  select min(c.seq) into cover_cp from public.audit_checkpoints c where c.tenant_id = tid and c.cutoff >= s.closed_at and c.seq >= first_cp;
  if cover_cp is null then
    return query select 'not-covered'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- Archiving is sequential (receipt trigger): the fully archived checkpoints form a prefix.
  select max(r.checkpoint_seq) into archived_cp from (
    select x.checkpoint_seq from public.audit_archive_receipts x where x.tenant_id = tid
    group by x.checkpoint_seq having count(distinct x.part) = max(x.parts)) r;
  if archived_cp is null or archived_cp < cover_cp then
    return query select 'not-archived'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 6. Archive lag.
  select c.cutoff into archived_cutoff from public.audit_checkpoints c where c.tenant_id = tid and c.seq = archived_cp;
  if archived_cutoff <= now() - make_interval(days => lag) then
    return query select 'lagging'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- 7. Unresolved breaks.
  select c.status into latest_status from public.audit_checkpoints c where c.tenant_id = tid order by c.seq desc limit 1;
  if latest_status is distinct from 'ok' then
    return query select 'chain-broken'::text, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint, null::bigint;
    return;
  end if;
  -- Delete, every statement filtered by tenant.
  perform set_config('guling.purging_session', p_session::text, true);
  delete from public.tool_writes w using public.approvals a
    where w.tenant_id = tid and a.tenant_id = tid and a.id = w.approval_id and a.session_id = p_session;
  get diagnostics n_writes = row_count;
  delete from public.approvals a where a.tenant_id = tid and a.session_id = p_session;
  get diagnostics n_approvals = row_count;
  delete from public.break_glass b where b.tenant_id = tid and b.session_id = p_session;
  get diagnostics n_bg = row_count;
  delete from public.kernel_credentials k where k.tenant_id = tid and k.session_id = p_session;
  get diagnostics n_cred = row_count;
  delete from public.session_events e where e.tenant_id = tid and e.session_id = p_session;
  delete from public.sessions x where x.tenant_id = tid and x.id = p_session;
  perform set_config('guling.purging_session', '', true);
  insert into public.audit_events (tenant_id, type, actor, target, payload) values (tid, 'session.purged', 'system', p_session::text,
    '{"after":{"approvals":' || n_approvals || ',"breakGlass":' || n_bg || ',"checkpointSeq":' || cover_cp || ',"closedAt":' || public.audit_iso(s.closed_at)
    || ',"createdAt":' || public.audit_iso(s.created_at) || ',"credentials":' || n_cred || ',"events":' || n_events || ',"maxSeq":' || coalesce(top, 0)
    || ',"memberId":"' || s.member_id || '","retentionDays":' || days || ',"sessionId":"' || p_session || '","spaceId":"' || s.space_id || '","toolWrites":' || n_writes || '},"before":null}');
  return query select 'purged'::text, n_events, coalesce(top, 0), n_approvals, n_writes, n_bg, cover_cp;
end
$$;
revoke execute on function purge_session(uuid, integer) from public;
grant execute on function purge_session(uuid, integer) to guling_archiver;
