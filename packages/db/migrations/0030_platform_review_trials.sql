-- 0030：平台市场版本的审核试用（规格 049，步骤 9.7a；ADR-0047 2026-11-22 注记"按成员的租户同意"）。
-- 平台版本当前被分配的审核人（在职平台管理员）在本人所属租户中、本人的创作实例里试用待审平台版本，须在所属租户的平台审核试用名单中。
-- 新增：tenants.platform_review_trial_members（名单，只经 tenant_platform_review_trial_grant / _revoke 修改）、authoring_trials.platform_version_id、
-- authoring_drafts.review_tainted、market_versions.source_review_tainted；可试用判定 platform_review_trial_admissible_internal；
-- 替换 authoring_trial_admissible、authoring_trials_guard（for share 复核）、authoring_drafts_state_guard、market_versions_origin_guard、
-- authoring_system_trials（另返回 platform）；应用 / 系统函数 platform_market_review_trial、platform_market_trial_ref、platform_market_review_mounted、
-- market_platform_exemption_shas。market_archive_visible、作者视图与包源函数不变（待审平台归档只经以试用行授权的准备视图）。
-- 全部为运维数据，无患者信息；新列均为 L1、不加密。

-- ── 平台审核试用名单（按成员的租户同意，规格 049 AC1）───────────────────
alter table tenants add column platform_review_trial_members uuid[] not null default '{}'
  check (cardinality(platform_review_trial_members) <= 50);
comment on column tenants.platform_review_trial_members is 'L1 加密:否 平台审核试用名单：本租户中被租户管理员同意在本人创作实例中试用待审平台版本的平台管理员成员（≤ 50，缺省为空；只经 tenant_platform_review_trial_grant / _revoke 修改）';
-- guling_app 对 tenants 只有列级 update（name, status）：新列不可直接写。

-- Grant (spec 049 AC1): only an active tenant admin of the current tenant (the platform flag never counts); the member must be an
-- active platform admin of this tenant. The audit row is written in the same transaction (grant: no audit, no change).
create function tenant_platform_review_trial_grant(p_member uuid, p_actor uuid) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := public.market_app_tenant();
  v_before uuid[];
begin
  select t.platform_review_trial_members into v_before from public.tenants t where t.id = tid for no key update;
  if not found then
    raise exception 'tenant not found' using errcode = '42501';
  end if;
  if p_actor is null or not public.market_is_tenant_admin(tid, p_actor) then
    raise exception 'only an active tenant administrator may change the platform review trial members' using errcode = '42501';
  end if;
  if p_member is null or not exists (select 1 from public.members m where m.tenant_id = tid and m.id = p_member and m.status = 'active' and m.platform_admin) then
    raise exception 'personal-settings-invalid' using errcode = '22023';
  end if;
  if p_member = any(v_before) then
    return false;
  end if;
  if cardinality(v_before) >= 50 then
    raise exception 'personal-settings-invalid' using errcode = '22023';
  end if;
  update public.tenants set platform_review_trial_members = v_before || p_member where id = tid;
  insert into public.audit_events (tenant_id, type, actor, target, payload) values (tid, 'tenant.personal-settings-changed', p_actor::text, tid::text,
    pg_catalog.jsonb_build_object(
      'before', pg_catalog.jsonb_build_object('platformReviewTrialMembers', pg_catalog.to_jsonb(v_before)),
      'after', pg_catalog.jsonb_build_object('change', 'platform-review-trial-members', 'op', 'grant', 'member', p_member,
                                             'platformReviewTrialMembers', pg_catalog.to_jsonb(v_before || p_member)))::text);
  return true;
end
$$;
revoke execute on function tenant_platform_review_trial_grant(uuid, uuid) from public;
grant execute on function tenant_platform_review_trial_grant(uuid, uuid) to guling_app;

-- Revoke (protective, security review L2): same actor check; no audit here — the server audits after the commit and retries.
create function tenant_platform_review_trial_revoke(p_member uuid, p_actor uuid) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  tid uuid := public.market_app_tenant();
  v_before uuid[];
begin
  select t.platform_review_trial_members into v_before from public.tenants t where t.id = tid for no key update;
  if not found then
    raise exception 'tenant not found' using errcode = '42501';
  end if;
  if p_actor is null or not public.market_is_tenant_admin(tid, p_actor) then
    raise exception 'only an active tenant administrator may change the platform review trial members' using errcode = '42501';
  end if;
  if p_member is null or not (p_member = any(v_before)) then
    return false;
  end if;
  update public.tenants set platform_review_trial_members = pg_catalog.array_remove(v_before, p_member) where id = tid;
  return true;
end
$$;
revoke execute on function tenant_platform_review_trial_revoke(uuid, uuid) from public;
grant execute on function tenant_platform_review_trial_revoke(uuid, uuid) to guling_app;

-- ── 试用行：平台审核项（规格 049 决定 4）────────────────────────────────
alter table authoring_trials add column platform_version_id uuid references platform_plugin_versions (id);
comment on column authoring_trials.platform_version_id is 'L1 加密:否 待审的平台市场版本（origin = review 且来源为平台；与 version_id 恰有一个非空）';
-- The two unnamed table checks of 0027 (origin ↔ draft_id / version_id) are dropped by their actual names.
do $$
declare
  c record;
begin
  for c in select conname from pg_catalog.pg_constraint
           where conrelid = 'public.authoring_trials'::regclass and contype = 'c'
             and pg_catalog.pg_get_constraintdef(oid) like '%draft_id%' and pg_catalog.pg_get_constraintdef(oid) like '%origin%' loop
    execute pg_catalog.format('alter table public.authoring_trials drop constraint %I', c.conname);
  end loop;
end
$$;
alter table authoring_trials add constraint authoring_trials_origin_draft
  check ((origin = 'draft') = (draft_id is not null and version_id is null and platform_version_id is null));
alter table authoring_trials add constraint authoring_trials_origin_review
  check ((origin = 'review') = (draft_id is null and num_nonnulls(version_id, platform_version_id) = 1));
create index authoring_trials_platform_version on authoring_trials (platform_version_id) where platform_version_id is not null;

-- ── 审核污染期间打包的草稿与其提交的版本（规格 049 AC4，安全审查 L6）──────────
alter table authoring_drafts add column review_tainted boolean not null default false;
comment on column authoring_drafts.review_tainted is 'L1 加密:否 打包时该创作实例挂载的代被审核污染（装有审核试用项）；插入时写入，不可修改';
alter table market_versions add column source_review_tainted boolean not null default false;
alter table market_versions add constraint market_versions_source_review_tainted_authoring check (origin = 'authoring' or not source_review_tainted);
comment on column market_versions.source_review_tainted is 'L1 加密:否 对话创作版本打包时作者的创作实例装有审核试用项（复制自草稿；上传版本恒为 false）';
grant select (source_review_tainted), insert (source_review_tainted) on market_versions to guling_app;

-- Latest definition (0027) plus: review_tainted is immutable.
create or replace function authoring_drafts_state_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if new.id <> old.id or new.tenant_id <> old.tenant_id or new.member_id <> old.member_id or new.instance_id <> old.instance_id
     or new.space_id <> old.space_id or new.source_path <> old.source_path or new.purpose <> old.purpose
     or new.review_tainted is distinct from old.review_tainted then
    raise exception 'draft identity is immutable' using errcode = '42501';
  end if;
  if old.state in ('ready', 'submitted') and new.archive_sha256 is distinct from old.archive_sha256 then
    raise exception 'draft archive is immutable' using errcode = '42501';
  end if;
  if old.state in ('rejected', 'discarded') and new.state <> old.state then
    raise exception 'state-conflict' using errcode = 'P0001';
  end if;
  if new.state not in ('ready', 'submitted') and old.state in ('ready', 'submitted') then
    delete from public.authoring_draft_chunks c where c.tenant_id = old.tenant_id and c.draft_id = old.id;
  end if;
  return new;
end
$$;

-- Latest definition (0027) plus: a version cannot drop the taint of the draft it was submitted from, and the flag is immutable.
create or replace function market_versions_origin_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' then
    if new.origin is distinct from old.origin or new.source_draft_id is distinct from old.source_draft_id
       or new.source_review_tainted is distinct from old.source_review_tainted then
      raise exception 'version origin is immutable' using errcode = '42501';
    end if;
    return new;
  end if;
  if new.origin = 'authoring' then
    if new.source_draft_id is null or not exists (select 1 from public.market_entries e where e.tenant_id = new.tenant_id and e.id = new.entry_id
                   and e.author_member_id = new.submitted_by) then
      raise exception 'entry-owned-by-other' using errcode = '42501';
    end if;
    if not new.source_review_tainted and exists (select 1 from public.authoring_drafts d where d.tenant_id = new.tenant_id and d.id = new.source_draft_id
                                                 and d.review_tainted) then
      raise exception 'version origin invalid' using errcode = '42501';
    end if;
  elsif new.source_draft_id is not null then
    raise exception 'version origin invalid' using errcode = '42501';
  end if;
  return new;
end
$$;
drop trigger market_versions_origin_guard on market_versions;
create trigger market_versions_origin_guard before insert or update of origin, source_draft_id, source_review_tainted on market_versions
  for each row execute function market_versions_origin_guard();

-- ── 可试用判定（规格 049 AC3）────────────────────────────────────────
-- Everything but the consent list: the version is pending review and assigned to the member; the member is an active platform
-- admin of p_tenant (an active tenant); the entry is an active dsh entry; no matching package decision was revoked or lapsed
-- (security L5: revoked, lapsed, or a vulnerability acceptance past its expiry); the hash is on neither revocation list.
-- Package-source context: the tenant comes from the caller's instance row, never from a GUC. No grant (internal).
create function platform_review_trial_base_internal(p_tenant uuid, p_member uuid, p_version uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select exists (
    select 1 from public.platform_plugin_versions v
    join public.platform_plugin_entries e on e.id = v.entry_id
    join public.members m on m.tenant_id = p_tenant and m.id = p_member
    join public.tenants t on t.id = p_tenant
    where v.id = p_version and v.state = 'pending-review' and v.reviewer_id = p_member
      and e.kind = 'dsh' and e.status = 'active'
      and m.status = 'active' and m.platform_admin and t.status = 'active'
      and not public.market_sha_revoked(p_tenant, v.archive_sha256)
      and not exists (select 1 from jsonb_array_elements(coalesce(v.packages, '[]'::jsonb)) p
                      join public.plugin_package_decisions d on d.name = p->>'name' and d.version = p->>'version' and d.integrity = p->>'integrity'
                      where d.revoked_at is not null or d.lapsed_at is not null
                         or (d.kind = 'vuln-acceptance' and (d.expires_at is null or d.expires_at <= pg_catalog.now()))))
$$;
revoke execute on function platform_review_trial_base_internal(uuid, uuid, uuid) from public;

-- The full judgement: the base conditions and the member in p_tenant's platform review trial list.
create function platform_review_trial_admissible_internal(p_tenant uuid, p_member uuid, p_version uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select public.platform_review_trial_base_internal(p_tenant, p_member, p_version)
     and exists (select 1 from public.tenants t where t.id = p_tenant and p_member = any(t.platform_review_trial_members))
$$;
revoke execute on function platform_review_trial_admissible_internal(uuid, uuid, uuid) from public;

-- Latest definition (0027) with the review branch split by the referenced column.
create or replace function authoring_trial_admissible(p_tenant uuid, p_instance text, p_sha bytea) returns boolean
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select not public.market_sha_revoked(p_tenant, p_sha) and exists (
    select 1 from public.authoring_trials tr
    join public.kernel_instances i on i.tenant_id = tr.tenant_id and i.id = tr.instance_id and i.instance_class = 'authoring' and i.member_id = tr.member_id
    where tr.tenant_id = p_tenant and tr.instance_id = p_instance and tr.archive_sha256 = p_sha
      and ((tr.origin = 'draft' and exists (select 1 from public.authoring_drafts d where d.tenant_id = tr.tenant_id and d.id = tr.draft_id
                                            and d.member_id = i.member_id and d.state in ('ready', 'submitted') and d.archive_sha256 = p_sha))
           or (tr.origin = 'review' and tr.version_id is not null and public.review_trial_admissible_internal(i.tenant_id, i.member_id, tr.version_id)
               and exists (select 1 from public.market_versions v where v.tenant_id = tr.tenant_id and v.id = tr.version_id and v.archive_sha256 = p_sha))
           or (tr.origin = 'review' and tr.platform_version_id is not null
               and public.platform_review_trial_admissible_internal(i.tenant_id, i.member_id, tr.platform_version_id)
               and exists (select 1 from public.platform_plugin_versions v where v.id = tr.platform_version_id and v.archive_sha256 = p_sha))))
$$;

-- Latest definition (0027) plus the platform branch: re-checked under `for share` on the platform version and the tenant row
-- (security L3: serialised with a concurrent reassignment, decision or consent removal).
create or replace function authoring_trials_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  if not exists (select 1 from public.kernel_instances i where i.tenant_id = new.tenant_id and i.id = new.instance_id
                 and i.instance_class = 'authoring' and i.member_id = new.member_id and i.space_id = new.space_id) then
    raise exception 'trial-instance-invalid' using errcode = '42501';
  end if;
  if new.origin = 'draft' and not exists (select 1 from public.authoring_drafts d where d.tenant_id = new.tenant_id and d.id = new.draft_id
                 and d.member_id = new.member_id and d.state in ('ready', 'submitted') and d.archive_sha256 = new.archive_sha256) then
    raise exception 'trial-draft-invalid' using errcode = '42501';
  end if;
  if new.origin = 'review' and new.version_id is not null and not (public.review_trial_admissible_internal(new.tenant_id, new.member_id, new.version_id)
       and exists (select 1 from public.market_versions v where v.tenant_id = new.tenant_id and v.id = new.version_id and v.archive_sha256 = new.archive_sha256)) then
    raise exception 'review-trial-forbidden' using errcode = '42501';
  end if;
  if new.origin = 'review' and new.platform_version_id is not null then
    perform 1 from public.platform_plugin_versions v where v.id = new.platform_version_id for share;
    perform 1 from public.tenants t where t.id = new.tenant_id for share;
    if not (public.platform_review_trial_admissible_internal(new.tenant_id, new.member_id, new.platform_version_id)
            and exists (select 1 from public.platform_plugin_versions v where v.id = new.platform_version_id and v.archive_sha256 = new.archive_sha256)) then
      raise exception 'review-trial-forbidden' using errcode = '42501';
    end if;
  end if;
  return new;
end
$$;

-- ── 应用与系统函数（规格 049 设计 2.4；只由 packages/db/src/market.ts 调用，docs-gate 锁定）──────
-- Creation only (R122 / R155: p_actor comes from the authenticated principal). The tenant is app.tenant_id (the caller's own
-- tenant); p_actor must be an active member and an active platform admin there. `admissible`: every condition but the consent
-- list; the content columns only when admissible (otherwise null, the reason is never told apart).
create function platform_market_review_trial(p_actor uuid, p_version uuid)
returns table (admissible boolean, allowed boolean, entry_id uuid, root_name text, version text, archive_sha256 bytea, kernel_versions text[],
               authoring_kernels text[], build_required boolean, conflicts text[])
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  t uuid := public.market_app_tenant();
  v record;
begin
  if p_actor is null or not exists (select 1 from public.members m join public.tenants tt on tt.id = m.tenant_id
                                    where m.tenant_id = t and m.id = p_actor and m.status = 'active' and m.platform_admin and tt.status = 'active') then
    raise exception 'not a platform admin of this tenant' using errcode = '42501';
  end if;
  if p_version is null or not public.platform_review_trial_base_internal(t, p_actor, p_version) then
    return query select false, false, null::uuid, null::text, null::text, null::bytea, null::text[], null::text[], null::boolean, null::text[];
    return;
  end if;
  select pv.entry_id, e.package_name, pv.version, pv.archive_sha256, pv.kernel_versions, pv.reference_rows, pv.packages into v
    from public.platform_plugin_versions pv join public.platform_plugin_entries e on e.id = pv.entry_id where pv.id = p_version;
  return query select true,
    exists (select 1 from public.tenants tt where tt.id = t and p_actor = any(tt.platform_review_trial_members)),
    v.entry_id, v.package_name, v.version, v.archive_sha256, v.kernel_versions,
    array(select k from jsonb_object_keys(coalesce(v.reference_rows, '{}'::jsonb)) k
          where jsonb_typeof(v.reference_rows->k->'authoring') = 'array' and (v.reference_rows->k->'prepareFails') is distinct from 'true'::jsonb order by k),
    exists (select 1 from jsonb_array_elements(coalesce(v.packages, '[]'::jsonb)) p where p->'hasInstallScript' = 'true'::jsonb),
    array(select c from unnest(public.market_conflicts_with(v.packages, t, v.entry_id, false)) c order by c limit 50);
end
$$;
revoke execute on function platform_market_review_trial(uuid, uuid) from public;
grant execute on function platform_market_review_trial(uuid, uuid) to guling_app;

-- Composition only (security L1): no actor parameter. The tenant is app.tenant_id, the member comes from the instance row, the
-- version from the trial row; a row only while the full judgement (consent list included) holds.
create function platform_market_trial_ref(p_instance text, p_trial uuid)
returns table (platform_version_id uuid, entry_id uuid, root_name text, version text, archive_sha256 bytea, packages jsonb, reference_rows jsonb,
               kernel_versions text[], executable_static boolean, has_skills boolean, skills jsonb, kind text)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select v.id, v.entry_id, e.package_name, v.version, v.archive_sha256, v.packages, v.reference_rows, v.kernel_versions, v.executable_static, v.has_skills, v.skills, e.kind
  from public.authoring_trials tr
  join public.kernel_instances i on i.tenant_id = tr.tenant_id and i.id = tr.instance_id and i.instance_class = 'authoring' and i.member_id = tr.member_id
  join public.platform_plugin_versions v on v.id = tr.platform_version_id and v.archive_sha256 = tr.archive_sha256
  join public.platform_plugin_entries e on e.id = v.entry_id
  where tr.tenant_id = public.market_app_tenant() and tr.instance_id = p_instance and tr.id = p_trial
    and tr.origin = 'review' and tr.platform_version_id is not null and v.packages is not null
    and public.platform_review_trial_admissible_internal(i.tenant_id, i.member_id, v.id)
$$;
revoke execute on function platform_market_trial_ref(text, uuid) from public;
grant execute on function platform_market_trial_ref(text, uuid) to guling_app;

-- Reconciliation (system; security M1 / L4): running authoring instances whose mounted generation or ongoing preparation holds a
-- review item whose hash is a platform version's that is no longer admissible for the instance's member — found from the
-- preparation records (never from trial rows, which may be gone). Ids and a reason only: `role` (the member is no longer an
-- active platform admin), `consent` (not in the tenant's list), `review` (anything else). More than 5 000 rows: an error.
create function platform_market_review_mounted()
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
      case when not exists (select 1 from public.members m where m.tenant_id = i.tenant_id and m.id = i.member_id and m.status = 'active' and m.platform_admin) then 'role'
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
      -- the same bytes as a tenant version this member may still review (a promoted archive) is a tenant review item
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
revoke execute on function platform_market_review_mounted() from public;
grant execute on function platform_market_review_mounted() to guling_app;

-- Rebuild exemption facts (spec 043 exemption condition 1, spec 049 AC4): the given hashes that equal any of this tenant's market
-- versions, any platform version in any state, or any review trial row of this tenant (not limited by the member RLS). Hashes
-- only; more than 2 000 inputs is an error (the caller then counts every hash as a market hash).
create function market_platform_exemption_shas(p_shas bytea[]) returns setof bytea
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  t uuid := public.market_app_tenant();
begin
  if p_shas is null or cardinality(p_shas) > 2000 then
    raise exception 'too many hashes' using errcode = '22023';
  end if;
  return query
    select distinct s from unnest(p_shas) s
    where exists (select 1 from public.market_versions v where v.tenant_id = t and v.archive_sha256 = s)
       or exists (select 1 from public.platform_plugin_versions v where v.archive_sha256 = s)
       or exists (select 1 from public.authoring_trials tr where tr.tenant_id = t and tr.origin = 'review' and tr.archive_sha256 = s);
end
$$;
revoke execute on function market_platform_exemption_shas(bytea[]) from public;
grant execute on function market_platform_exemption_shas(bytea[]) to guling_app;

-- Trial rows with their admissibility (reconciliation; replaces 0027): also whether the row is a platform review item (audit
-- `source`). Metadata only.
drop function authoring_system_trials();
create function authoring_system_trials()
returns table (tenant_id uuid, member_id uuid, instance_id text, trial_id uuid, origin text, admissible boolean, platform boolean)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select tr.tenant_id, tr.member_id, tr.instance_id, tr.id, tr.origin, public.authoring_trial_admissible(tr.tenant_id, tr.instance_id, tr.archive_sha256),
         tr.platform_version_id is not null
  from public.authoring_trials tr order by tr.created_at limit 5000
$$;
revoke execute on function authoring_system_trials() from public;
grant execute on function authoring_system_trials() to guling_app;
