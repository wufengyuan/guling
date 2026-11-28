-- 0061：市场入库 kernel-package-row 可重新检查（2026-11-28，原型期，规格 050 修订）：插件行配置中带 name 键的普通字段（如脱敏插件的
-- identifierPolicy.name）曾被当作分组子项判为受限，判定已收窄，因此以 kernel-package-row 被拒的版本可以重新入库（rejected → checking，
-- 按当前规则重新检查；规则未变者仍被拒）。函数体同 0055，只在可重试原因码中加入 kernel-package-row。无新表、无新列（不涉及数据级别与加密）。

create or replace function market_version_state_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  ok boolean;
begin
  if tg_op = 'DELETE' then
    raise exception 'market versions cannot be deleted' using errcode = 'P0001';
  end if;
  if new.id <> old.id or new.archive_sha256 <> old.archive_sha256 or new.archive_bytes <> old.archive_bytes or new.entry_id <> old.entry_id
     or new.submitted_by <> old.submitted_by or new.created_at <> old.created_at then
    raise exception 'market version identity is immutable' using errcode = 'P0001';
  end if;
  if new.state <> old.state then
    ok := case old.state
      when 'checking' then new.state in ('pending-review', 'needs-decision', 'rejected')
      when 'needs-decision' then new.state = 'checking'
      when 'rejected' then new.state = 'checking'
        and old.reject_code in ('vulndb-unavailable', 'intake-timeout', 'intake-crash', 'reference-failed', 'intake-unavailable', 'sensitive-root', 'icon-unsafe', 'kernel-package-row')
      when 'pending-review' then new.state in ('published', 'returned')
      when 'published' then new.state in ('withdrawn', 'revoked')
      when 'withdrawn' then new.state = 'revoked'
      else false
    end;
    if not ok then
      raise exception 'state-conflict' using errcode = 'P0001', detail = old.state || ' -> ' || new.state;
    end if;
    if new.state = 'pending-review' and new.reviewer_id is null then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
    -- The decision is the assigned reviewer's (spec 041 AC12): the database refuses any other decider.
    if new.state in ('published', 'returned') and (new.decided_by is null or new.decided_by is distinct from old.reviewer_id) then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
  end if;
  if old.state in ('published', 'withdrawn', 'revoked')
     and (new.version, new.packages, new.files, new.intake, new.kernel_versions, new.reference_rows, new.mcp_servers, new.readme, new.icon,
          new.icon_type, new.skills, new.executable_static, new.has_skills, new.categories_detected, new.sbom_sha256, new.vulndb_import_id,
          new.reviewer_id, new.decided_by, new.decided_at, new.published_at, new.decision_comment)
       is distinct from
         (old.version, old.packages, old.files, old.intake, old.kernel_versions, old.reference_rows, old.mcp_servers, old.readme, old.icon,
          old.icon_type, old.skills, old.executable_static, old.has_skills, old.categories_detected, old.sbom_sha256, old.vulndb_import_id,
          old.reviewer_id, old.decided_by, old.decided_at, old.published_at, old.decision_comment) then
    raise exception 'published market versions are immutable' using errcode = 'P0001';
  end if;
  -- Spec 042: the recorded skill bodies of a published (or later) version may only be cleared.
  if old.state in ('published', 'withdrawn', 'revoked') and new.skill_bodies is distinct from old.skill_bodies and new.skill_bodies is not null then
    raise exception 'published market versions are immutable' using errcode = 'P0001';
  end if;
  return new;
end
$$;
revoke execute on function market_version_state_guard() from public;
