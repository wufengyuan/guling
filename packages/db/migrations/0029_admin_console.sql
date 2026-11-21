-- 0029：管理控制台（规格 045，步骤 9.7，ADR-0047 2026-11-21 注记）。
-- 平台包决定的列表（定义者函数 platform_market_decisions_list，核对调用者为平台管理员，至多 1 001 行，由 server 判定超上限）与只供列表使用的
-- 决定级状态 market_decision_effective（入库判定 platform_intake_decisions 不变）；market_assign_reviewer 收紧（以 0027 的定义为起点）：
-- 非 null 的审核人只能是本租户在职、非提交者的租户管理员，平台管理员只能经 null 分支（不透明的 platform-fallback）兜底；
-- 既有平台列表 platform_market_versions / platform_market_requests / platform_market_revocation_requests 由静默截断（limit 500）改为读取 501 行
-- （server 见到第 501 行即 503 result-too-large），平台版本的列表与详情另给出来源 origin（import / promotion）。
-- 不新增表与列（返回列的数据级别同 plugin_package_decisions：reason、compensating_control 为 L2，其余 L1，均不加密）。全部数据为运维数据，无患者信息。

-- ── 决定级状态（只供列表）──────────────────────────────────────────
-- revoked → lapsed（漏洞接受已到期或已做过期处理）→ awaiting-confirmation（严重漏洞接受尚无第二确认）→ effective。
create function market_decision_effective(p_kind text, p_severity text, p_expires_at timestamptz, p_second_approver uuid, p_revoked_at timestamptz,
                                          p_lapsed_at timestamptz, p_now timestamptz) returns text
language sql immutable set search_path = pg_catalog, public, pg_temp
as $$
  select case
    when p_revoked_at is not null then 'revoked'
    when p_kind = 'vuln-acceptance' and (p_lapsed_at is not null or p_expires_at is null or p_expires_at <= p_now) then 'lapsed'
    when p_kind = 'vuln-acceptance' and p_severity = 'CRITICAL' and p_second_approver is null then 'awaiting-confirmation'
    else 'effective'
  end
$$;
revoke execute on function market_decision_effective(text, text, timestamptz, uuid, timestamptz, timestamptz, timestamptz) from public;

-- ── 平台包决定的列表（R122：调用者即会话主体；guling_app 对表没有任何直接权限）──────────
create function platform_market_decisions_list(p_actor uuid)
returns table (id uuid, kind text, name text, version text, integrity text, detail jsonb, reason text, compensating_control text, severity text,
               expires_at timestamptz, decided_by uuid, decided_at timestamptz, second_approver uuid, second_approved_at timestamptz,
               revoked_at timestamptz, status text)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query
  select d.id, d.kind, d.name, d.version, d.integrity, d.detail, d.reason, d.compensating_control, d.severity, d.expires_at, d.decided_by, d.decided_at,
         d.second_approver, d.second_approved_at, d.revoked_at,
         public.market_decision_effective(d.kind, d.severity, d.expires_at, d.second_approver, d.revoked_at, d.lapsed_at, pg_catalog.now())
  from public.plugin_package_decisions d
  order by d.decided_at desc, d.id
  limit 1001;
end
$$;
revoke execute on function platform_market_decisions_list(uuid) from public;
grant execute on function platform_market_decisions_list(uuid) to guling_app;

-- ── 审核人指派（以 0027 的定义为起点；规格 045 决定 7）─────────────────────
create or replace function market_assign_reviewer(p_actor uuid, p_version uuid, p_reviewer uuid) returns boolean
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t uuid := public.market_app_tenant();
  v record;
  v_reviewer uuid := p_reviewer;
  v_fallback boolean;
begin
  select * into v from public.market_versions mv where mv.tenant_id = t and mv.id = p_version
    and mv.state in ('checking', 'needs-decision', 'pending-review');
  if not found then
    raise exception 'version-not-found' using errcode = 'P0001';
  end if;
  if not public.market_is_tenant_admin(t, p_actor) then
    -- The author of an authored version may assign once, while it has no reviewer.
    if not (v.origin = 'authoring' and v.submitted_by = p_actor and v.reviewer_id is null
            and exists (select 1 from public.members m where m.tenant_id = t and m.id = p_actor and m.status = 'active')) then
      raise exception 'market-forbidden' using errcode = '42501';
    end if;
  end if;
  if p_reviewer is not null then
    -- Spec 045 decision 7: a named reviewer is only an active tenant admin of this tenant who is not the submitter; a
    -- platform admin is reachable only through the opaque fallback (null), never by member id.
    if p_reviewer = v.submitted_by or not public.market_is_tenant_admin(t, p_reviewer) then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
    v_fallback := false;
  else
    -- Fallback (spec 041 AC12): only when the tenant has no active tenant admin other than the submitter; an active platform
    -- admin who is not the submitter, the one with the fewest open fallback reviews first.
    if exists (select 1 from public.members m where m.tenant_id = t and m.id <> v.submitted_by and m.status = 'active'
               and 'tenant_admin' = any(m.tenant_roles)) then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
    select m.id into v_reviewer from public.members m join public.tenants tt on tt.id = m.tenant_id
      where m.platform_admin and m.status = 'active' and tt.status = 'active' and m.id <> v.submitted_by
      order by (select count(*) from public.market_versions x where x.reviewer_id = m.id and x.fallback_review and x.state = 'pending-review'), m.id
      limit 1;
    if v_reviewer is null or not public.market_is_platform_admin(v_reviewer) then
      raise exception 'reviewer-invalid' using errcode = 'P0001';
    end if;
    v_fallback := true;
  end if;
  update public.market_versions set reviewer_id = v_reviewer, fallback_review = v_fallback where tenant_id = t and id = p_version;
  return v_fallback;
end
$$;

-- ── 既有平台列表：读取上限 + 1 行，不再静默截断；平台版本给出来源 ─────────────────
drop function platform_market_versions(uuid, text);
create function platform_market_versions(p_actor uuid, p_state text)
returns table (version_id uuid, entry_id uuid, entry_title text, package_name text, version text, state text, reject_code text,
               install_suspended boolean, submitted_by uuid, reviewer_id uuid, created_at timestamptz, decided_at timestamptz, archive_sha256 bytea,
               origin text)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query
  select v.id, e.id, e.title, e.package_name, v.version, v.state, v.reject_code, v.install_suspended, v.submitted_by, v.reviewer_id, v.created_at,
         v.decided_at, v.archive_sha256, case when v.source_tenant_id is not null then 'promotion' else 'import' end
  from public.platform_plugin_versions v join public.platform_plugin_entries e on e.id = v.entry_id
  where p_state is null or v.state = p_state order by v.created_at desc limit 501;
end
$$;
revoke execute on function platform_market_versions(uuid, text) from public;
grant execute on function platform_market_versions(uuid, text) to guling_app;

drop function platform_market_version(uuid, uuid);
create function platform_market_version(p_actor uuid, p_version uuid)
returns table (version_id uuid, entry_id uuid, entry_title text, package_name text, version text, state text, reject_code text,
               install_suspended boolean, submitted_by uuid, reviewer_id uuid, created_at timestamptz, decided_at timestamptz, archive_sha256 bytea,
               content_visible boolean, intake jsonb, files jsonb, packages jsonb, reference_rows jsonb, kernel_versions text[], promotion jsonb,
               origin text)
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
         case when v.source_tenant_id is not null then 'promotion' else 'import' end
  from public.platform_plugin_versions v join public.platform_plugin_entries e on e.id = v.entry_id
  cross join lateral (select v.submitted_by = p_actor or v.reviewer_id = p_actor or v.state in ('published', 'withdrawn', 'revoked') as ok) c
  where v.id = p_version;
end
$$;
revoke execute on function platform_market_version(uuid, uuid) from public;
grant execute on function platform_market_version(uuid, uuid) to guling_app;

create or replace function platform_market_requests(p_actor uuid)
returns table (kind text, name text, version text, integrity text, detail jsonb, detail_sha256 bytea, first_at timestamptz, last_at timestamptz, count integer)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query select q.kind, q.name, q.version, q.integrity, q.detail, q.detail_sha256, q.first_at, q.last_at, q.count
    from public.plugin_package_requests q
    where not exists (select 1 from public.plugin_package_decisions d where d.revoked_at is null and d.kind = q.kind and d.name = q.name
                      and d.version = q.version and d.integrity = q.integrity and d.detail_sha256 = q.detail_sha256)
    order by q.last_at desc limit 501;
end
$$;

create or replace function platform_market_revocation_requests(p_actor uuid)
returns table (archive_sha256 bytea, first_at timestamptz, last_at timestamptz, count integer, resolved_at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
begin
  perform public.market_require_platform_admin(p_actor);
  return query select r.archive_sha256, r.first_at, r.last_at, r.count, r.resolved_at from public.platform_revocation_requests r order by r.last_at desc limit 501;
end
$$;
