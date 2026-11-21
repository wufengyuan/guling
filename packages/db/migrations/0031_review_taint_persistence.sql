-- 0031：审核污染的持久化与平台审核试用的安全审查修订（规格 049，步骤 9.7a 安全审查 M1、L2、L3）。
-- M1：kernel_instances.workspace_review_tainted——实例的工作区曾被审核污染的代挂载（插入审核污染的准备记录时在同一事务中置位），
--     只在重置工作区或删除实例数据时清除（workspace_review_taint_clear）；草稿的污染标记取它与挂载代标记的或。
-- L2：platform_plugin_versions.source_review_tainted——晋升自审核污染的创作版本时由触发器从来源版本复制，平台审核页显示标记。
-- L3：platform_market_review_mounted 只在实例持有或曾持有平台审核试用行、或成员是（曾是）平台审核人时返回 role / consent，否则为 review。
-- 不修改已应用的 0030。全部为运维数据，无患者信息；新列均为 L1、不加密。

-- ── M1：实例级的工作区审核污染（粘滞）──────────────────────────────
alter table kernel_instances add column workspace_review_tainted boolean not null default false;
comment on column kernel_instances.workspace_review_tainted is 'L1 加密:否 工作区曾被审核污染的代挂载（插入审核污染的准备记录时置位；只在重置工作区或删除实例数据时清除，规格 049 安全审查 M1）';
-- guling_app holds table-level UPDATE on kernel_instances (0003): setting is harmless, clearing is refused unless it comes from
-- the definer function below (invoker trigger: current_user is the role running the statement).
create function kernel_instances_review_taint_guard() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
begin
  if old.workspace_review_tainted and not new.workspace_review_tainted and current_user = 'guling_app' then
    raise exception 'workspace-review-taint-sticky' using errcode = '42501';
  end if;
  return new;
end
$$;
revoke execute on function kernel_instances_review_taint_guard() from public;
create trigger kernel_instances_review_taint_guard before update of workspace_review_tainted on kernel_instances
  for each row execute function kernel_instances_review_taint_guard();

-- Same transaction as the tainted preparation record.
create function profile_preparations_review_taint() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.review_tainted then
    update public.kernel_instances set workspace_review_tainted = true
     where tenant_id = new.tenant_id and id = new.instance_id and not workspace_review_tainted;
  end if;
  return new;
end
$$;
revoke execute on function profile_preparations_review_taint() from public;
create trigger profile_preparations_review_taint after insert or update of review_tainted on profile_preparations
  for each row execute function profile_preparations_review_taint();
-- Existing tainted records (instances that already mounted a tainted generation).
update kernel_instances i set workspace_review_tainted = true
 where exists (select 1 from profile_preparations p where p.tenant_id = i.tenant_id and p.instance_id = i.id and p.review_tainted);

-- Clearing: only after a workspace reset or when the instance's data is deleted (the server calls it then). Tenant from app.tenant_id.
create function workspace_review_taint_clear(p_instance text, p_reason text) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t uuid := public.market_app_tenant();
  n integer;
begin
  if p_reason is null or p_reason not in ('workspace-reset', 'instance-dropped') then
    raise exception 'taint clear reason invalid' using errcode = '22023';
  end if;
  update public.kernel_instances set workspace_review_tainted = false where tenant_id = t and id = p_instance and workspace_review_tainted;
  get diagnostics n = row_count;
  return n > 0;
end
$$;
revoke execute on function workspace_review_taint_clear(text, text) from public;
grant execute on function workspace_review_taint_clear(text, text) to guling_app;

-- ── L2：晋升版本携带审核污染标记 ───────────────────────────────────
alter table platform_plugin_versions add column source_review_tainted boolean not null default false;
comment on column platform_plugin_versions.source_review_tainted is 'L1 加密:否 晋升自审核污染期间打包的创作版本（插入时由触发器从来源版本复制，不可修改）';
create function platform_versions_review_taint() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' then
    if new.source_review_tainted is distinct from old.source_review_tainted then
      raise exception 'version origin is immutable' using errcode = '42501';
    end if;
    return new;
  end if;
  new.source_review_tainted := new.source_tenant_id is not null
    and coalesce((select mv.source_review_tainted from public.market_versions mv where mv.tenant_id = new.source_tenant_id and mv.id = new.source_version_id), false);
  return new;
end
$$;
revoke execute on function platform_versions_review_taint() from public;
create trigger platform_versions_review_taint before insert or update of source_review_tainted on platform_plugin_versions
  for each row execute function platform_versions_review_taint();
update platform_plugin_versions v set source_review_tainted = true
 where v.source_tenant_id is not null
   and exists (select 1 from market_versions mv where mv.tenant_id = v.source_tenant_id and mv.id = v.source_version_id and mv.source_review_tainted);

-- Latest definition (0029) plus source_review_tainted.
drop function platform_market_version(uuid, uuid);
create function platform_market_version(p_actor uuid, p_version uuid)
returns table (version_id uuid, entry_id uuid, entry_title text, package_name text, version text, state text, reject_code text,
               install_suspended boolean, submitted_by uuid, reviewer_id uuid, created_at timestamptz, decided_at timestamptz, archive_sha256 bytea,
               content_visible boolean, intake jsonb, files jsonb, packages jsonb, reference_rows jsonb, kernel_versions text[], promotion jsonb,
               origin text, source_review_tainted boolean)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query
  select v.id, e.id, e.title, e.package_name, v.version, v.state, v.reject_code, v.install_suspended, v.submitted_by, v.reviewer_id, v.created_at,
         v.decided_at, v.archive_sha256, c.ok,
         case when c.ok then v.intake end, case when c.ok then v.files end, case when c.ok then v.packages end,
         case when c.ok then v.reference_rows end, case when c.ok then v.kernel_versions end,
         case when c.ok and v.source_tenant_id is not null then jsonb_build_object('sourceTenantId', v.source_tenant_id, 'sourceVersionId', v.source_version_id,
           'sourceSubmittedBy', v.source_submitted_by, 'consentBy', v.consent_by, 'consentAt', v.consent_at, 'attribution', v.attribution) end,
         case when v.source_tenant_id is not null then 'promotion' else 'import' end,
         v.source_review_tainted
  from public.platform_plugin_versions v join public.platform_plugin_entries e on e.id = v.entry_id
  cross join lateral (select v.submitted_by = p_actor or v.reviewer_id = p_actor or v.state in ('published', 'withdrawn', 'revoked') as ok) c
  where v.id = p_version;
end
$$;
revoke execute on function platform_market_version(uuid, uuid) from public;
grant execute on function platform_market_version(uuid, uuid) to guling_app;

-- ── L3：停止的理由只给与平台审核有关的成员 ─────────────────────────
-- Latest definition (0030): `role` / `consent` only when the instance holds or held a platform trial row (the row, or its
-- `authoring.trial-added { source: platform }` audit), or the member is the version's reviewer or a platform admin now;
-- anything else is `review` (restart, never a stop on behalf of someone unrelated to platform review).
create or replace function platform_market_review_mounted()
returns table (tenant_id uuid, member_id uuid, instance_id text, platform_version_id uuid, reason text)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  r record;
  n integer := 0;
begin
  for r in
    select distinct i.tenant_id tid, i.member_id mid, i.id iid, v.id vid,
      case when not (exists (select 1 from public.authoring_trials tr where tr.tenant_id = i.tenant_id and tr.instance_id = i.id and tr.platform_version_id is not null)
                     or exists (select 1 from public.audit_events a where a.tenant_id = i.tenant_id and a.type = 'authoring.trial-added' and a.target = i.id
                                and a.payload like '%"source":"platform"%')
                     or v.reviewer_id = i.member_id
                     or exists (select 1 from public.members m where m.tenant_id = i.tenant_id and m.id = i.member_id and m.platform_admin)) then 'review'
           when not exists (select 1 from public.members m where m.tenant_id = i.tenant_id and m.id = i.member_id and m.status = 'active' and m.platform_admin) then 'role'
           when not exists (select 1 from public.tenants t where t.id = i.tenant_id and i.member_id = any(t.platform_review_trial_members)) then 'consent'
           else 'review' end why
    from public.kernel_instances i
    join public.profile_preparations p on p.tenant_id = i.tenant_id and p.instance_id = i.id
      and ((p.generation = i.profile_generation and p.outcome = 'ok') or p.outcome = 'preparing')
    cross join lateral jsonb_array_elements(p.plugins) e
    join public.platform_plugin_versions v on e->>'origin' = 'review' and coalesce(e->>'sha256', '') ~ '^[0-9a-f]{64}$'
      and v.archive_sha256 = pg_catalog.decode(e->>'sha256', 'hex')
    where i.instance_class = 'authoring' and i.status in ('starting', 'ready', 'draining')
      and not public.platform_review_trial_admissible_internal(i.tenant_id, i.member_id, v.id)
      and not exists (select 1 from public.market_versions mv where mv.tenant_id = i.tenant_id and mv.archive_sha256 = v.archive_sha256
                      and public.review_trial_admissible_internal(i.tenant_id, i.member_id, mv.id))
    order by 1, 3
    limit 5001
  loop
    n := n + 1;
    if n > 5000 then
      raise exception 'result-too-large' using errcode = '54000';
    end if;
    tenant_id := r.tid; member_id := r.mid; instance_id := r.iid; platform_version_id := r.vid; reason := r.why;
    return next;
  end loop;
end
$$;
