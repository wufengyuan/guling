-- 0020：删除明文列（规格 020 AC9，ADR-0025）。只在全部明文为零时执行：否则整体回滚并列出计数。
-- 存量数据卷的顺序：migrate --to 0019 → 只启动 server 与 data-plane → 句柄子命令 → 业务列回填 → 停止 → 本迁移 → 启动全部服务。
-- 停机：计数扫描、约束验证与 analyze 与表大小成正比（运维文档给出估算）。本迁移不读取、不设置任何口令。

-- 1. 明文必须为零（ops_crypto_plaintext_counts 每表一次扫描）。
do $$
declare
  left_over text;
begin
  select string_agg(format('%s.%s=%s', table_name, column_name, rows), ', ' order by table_name, column_name) into left_over
    from public.ops_crypto_plaintext_counts() where rows > 0;
  if left_over is not null then
    raise exception '0020: plaintext rows remain (%): finish the backfill first (pnpm crypto:backfill status)', left_over using errcode = 'P0001';
  end if;
end
$$;

-- 6（先于删除列）. 回填函数、计数与窗口函数、一次性角色与窗口表。
drop function backfill_sessions_title(uuid, bytea, bytea);
drop function backfill_session_events_payload(uuid, bigint, bytea, bytea);
drop function backfill_approvals_title(uuid, bytea, bytea);
drop function backfill_approvals_question(uuid, bytea, bytea);
drop function backfill_approvals_options(uuid, bytea, bytea);
drop function backfill_approvals_answer(uuid, bytea, bytea);
drop function backfill_tool_writes_args(uuid, bytea, bytea);
drop function backfill_tool_writes_result(uuid, bytea, bytea);
drop function backfill_space_grants_reason(uuid, bytea, bytea);
drop function backfill_break_glass_reason(uuid, bytea, bytea);
drop function backfill_break_glass_review_note(uuid, bytea, bytea);
drop function backfill_entity_handles_sealed(text, bytea, bytea);
drop function backfill_apply(text, text, text, text, text, text, text, text, text, bytea, bytea);
drop function backfill_audit(text, text, integer, text, text, jsonb);
drop function ops_crypto_plaintext_counts();
drop function ops_crypto_pending_counts();
drop function ops_backfill_window(text, timestamptz, text);
-- The outside-window check stays (it reports "no such role" from now on).
create or replace function backfill_identity_state()
returns table (can_login boolean, hba_rule boolean, window_until timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select (select r.rolcanlogin from pg_catalog.pg_roles r where r.rolname = 'guling_backfill'),
         exists (select 1 from pg_catalog.pg_hba_file_rules h where 'guling_backfill' = any (h.user_name) and h.error is null),
         null::timestamptz
$$;
drop table crypto_backfill_window;
-- The role is cluster-wide: privileges in this database go; the role itself is dropped unless another database on the
-- same cluster still holds privileges for it (then it stays NOLOGIN, harmless).
do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'guling_backfill') then
    alter role guling_backfill nologin;
    execute 'drop owned by guling_backfill';
    begin
      execute 'drop role guling_backfill';
    exception when dependent_objects_still_exist then
      raise warning '0020: guling_backfill still has privileges in another database; left NOLOGIN';
    end;
  end if;
end
$$;

-- 2. 删除 12 个明文列（成对约束与依赖明文的"已回答"约束随列删除），重建"已回答"约束。
alter table sessions drop column title;
alter table session_events drop column payload;
alter table approvals drop column title, drop column question, drop column options, drop column answer;
alter table tool_writes drop column args, drop column result;
alter table space_grants drop column reason;
alter table break_glass drop column reason, drop column review_note;
alter table entity_handles drop column sealed;
alter table approvals drop constraint if exists approvals_answered;
alter table approvals add constraint approvals_answered check (status <> 'answered' or (answer_enc is not null and decided_by is not null));

-- 3. 8 个必填密文列：NOT VALID 的 CHECK → VALIDATE（扫描）→ SET NOT NULL（已验证的 CHECK 使其不再扫描）→ 删除辅助 CHECK。
do $$
declare
  c record;
begin
  for c in select * from (values ('session_events', 'payload_enc'), ('approvals', 'title_enc'), ('approvals', 'question_enc'), ('approvals', 'options_enc'),
                                  ('tool_writes', 'args_enc'), ('space_grants', 'reason_enc'), ('break_glass', 'reason_enc'), ('entity_handles', 'sealed_enc')) v(t, col) loop
    execute format('alter table public.%I add constraint %I check (%I is not null) not valid', c.t, c.t || '_' || c.col || '_nn', c.col);
    execute format('alter table public.%I validate constraint %I', c.t, c.t || '_' || c.col || '_nn');
    execute format('alter table public.%I alter column %I set not null', c.t, c.col);
    execute format('alter table public.%I drop constraint %I', c.t, c.t || '_' || c.col || '_nn');
  end loop;
end
$$;

-- 4. 验证 0019 中以 NOT VALID 添加的长度约束与 dek 类确认约束。
alter table sessions validate constraint sessions_title_enc_length;
alter table session_events validate constraint session_events_payload_enc_length;
alter table approvals validate constraint approvals_title_enc_length;
alter table approvals validate constraint approvals_question_enc_length;
alter table approvals validate constraint approvals_options_enc_length;
alter table approvals validate constraint approvals_answer_enc_length;
alter table tool_writes validate constraint tool_writes_args_enc_length;
alter table tool_writes validate constraint tool_writes_result_enc_length;
alter table space_grants validate constraint space_grants_reason_enc_length;
alter table break_glass validate constraint break_glass_reason_enc_length;
alter table break_glass validate constraint break_glass_review_note_enc_length;
alter table entity_handles validate constraint entity_handles_sealed_enc_length;
alter table audit_break_acks validate constraint audit_break_acks_dek;

-- 5. session_events 守护恢复为拒绝一切 UPDATE（0017 的定义）。
create or replace function session_events_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'DELETE' and current_setting('guling.purging_session', true) = old.session_id::text then
    return old;
  end if;
  raise exception 'session_events is append-only (deletion only through purge_session)' using errcode = 'P0001';
end
$$;

-- 7. 注释。
comment on column entity_handles.scheme is 'L1 加密:否 方案版本（1 = HKDF-SHA256 + HMAC-SHA256（句柄）；原值加密见 sealed_enc（句柄 DEK 系列））';
comment on column session_events.payload_enc is 'L3 加密:是 标准化事件载荷 JSON（必填；AES-256-GCM 信封加密，HKDF 派生的会话密钥，附加数据绑定租户 / 表 / 列 / 行键，规格 020）';

-- 8. 统计信息。
analyze sessions;
analyze session_events;
analyze approvals;
analyze tool_writes;
analyze space_grants;
analyze break_glass;
analyze entity_handles;
