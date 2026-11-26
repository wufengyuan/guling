-- 0048：规格 051 修订（2026-11-26）：创作实例中的草稿与试用插件也有插件界面（磁贴与面板）。
-- 创作实例当前代（最近一次成功准备）中的归档：草稿试用（origin = draft，字节在 authoring_draft_chunks，草稿须属于该实例的成员）与审核试用
-- （市场中待审的版本）——它们进入该代本身已经过试用授权与审计（规格 043），因此对**创作实例**以"属于当前代"为可用条件；
-- 个人实例照旧要求 market_archive_visible（已发布、未撤回、已开放）。另加 plugin_app_drafts：列出创作实例当前代中的草稿（根包名、版本、
-- 入库提示），供 server 判断是否带界面模块。无新表、无新列（不涉及数据级别与加密）。

create or replace function plugin_app_archive(p_instance_id text, p_sha text)
returns bytea
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_tenant uuid := nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid;
  v_class text;
  v_member uuid;
  v_view text[];
  v_sha bytea;
  v_data bytea;
begin
  if p_sha is null or p_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'archive hash must be 64 lowercase hex digits' using errcode = '22023';
  end if;
  if v_tenant is null then
    return null;
  end if;
  select i.instance_class, i.member_id into v_class, v_member from public.kernel_instances i
   where i.id = p_instance_id and i.tenant_id = v_tenant and i.instance_class in ('personal', 'authoring');
  if v_class is null then
    return null;
  end if;
  select coalesce(array_agg(distinct e->>'sha256'), '{}'::text[]) into v_view
  from (select p.plugins from public.profile_preparations p
        where p.tenant_id = v_tenant and p.instance_id = p_instance_id and p.outcome = 'ok'
        order by p.started_at desc, p.generation desc, p.attempt desc limit 1) pp,
       lateral jsonb_array_elements(pp.plugins) e;
  if not (p_sha = any(v_view)) then
    return null;
  end if;
  v_sha := pg_catalog.decode(p_sha, 'hex');
  if v_class = 'personal' and not public.market_archive_visible(v_tenant, v_sha) then
    return null;
  end if;
  select pg_catalog.string_agg(c.data, ''::bytea order by c.seq) into v_data
  from public.market_archive_chunks c where c.tenant_id = v_tenant and c.archive_sha256 = v_sha;
  if v_data is null then
    select pg_catalog.string_agg(c.data, ''::bytea order by c.seq) into v_data
    from public.platform_archive_chunks c where c.archive_sha256 = v_sha;
  end if;
  if v_data is null and v_class = 'authoring' then
    select pg_catalog.string_agg(c.data, ''::bytea order by c.seq) into v_data
    from public.authoring_draft_chunks c
    where c.tenant_id = v_tenant and c.member_id = v_member
      and c.draft_id = (select d.id from public.authoring_drafts d
                         where d.tenant_id = v_tenant and d.member_id = v_member and d.archive_sha256 = v_sha
                         order by d.created_at desc limit 1);
  end if;
  return v_data;
end
$$;
revoke execute on function plugin_app_archive(text, text) from public;
grant execute on function plugin_app_archive(text, text) to guling_app;

create or replace function plugin_app_visible(p_instance_id text, p_sha text)
returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_tenant uuid := nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid;
  v_class text;
  v_view text[];
begin
  if p_sha is null or p_sha !~ '^[0-9a-f]{64}$' or v_tenant is null then
    return false;
  end if;
  select i.instance_class into v_class from public.kernel_instances i
   where i.id = p_instance_id and i.tenant_id = v_tenant and i.instance_class in ('personal', 'authoring');
  if v_class is null then
    return false;
  end if;
  select coalesce(array_agg(distinct e->>'sha256'), '{}'::text[]) into v_view
  from (select p.plugins from public.profile_preparations p
        where p.tenant_id = v_tenant and p.instance_id = p_instance_id and p.outcome = 'ok'
        order by p.started_at desc, p.generation desc, p.attempt desc limit 1) pp,
       lateral jsonb_array_elements(pp.plugins) e;
  return p_sha = any(v_view) and (v_class = 'authoring' or public.market_archive_visible(v_tenant, pg_catalog.decode(p_sha, 'hex')));
end
$$;
revoke execute on function plugin_app_visible(text, text) from public;
grant execute on function plugin_app_visible(text, text) to guling_app;

-- 创作实例当前代中的草稿（只有该实例成员自己的草稿）：杂凑、根包名与版本、入库提示。
create function plugin_app_drafts(p_instance_id text)
returns table (sha256 text, root_name text, root_version text, hints jsonb)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_tenant uuid := nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid;
  v_member uuid;
  v_view text[];
begin
  if v_tenant is null then
    return;
  end if;
  select i.member_id into v_member from public.kernel_instances i
   where i.id = p_instance_id and i.tenant_id = v_tenant and i.instance_class = 'authoring';
  if v_member is null then
    return;
  end if;
  select coalesce(array_agg(distinct e->>'sha256'), '{}'::text[]) into v_view
  from (select p.plugins from public.profile_preparations p
        where p.tenant_id = v_tenant and p.instance_id = p_instance_id and p.outcome = 'ok'
        order by p.started_at desc, p.generation desc, p.attempt desc limit 1) pp,
       lateral jsonb_array_elements(pp.plugins) e;
  return query
    select distinct on (d.archive_sha256) pg_catalog.encode(d.archive_sha256, 'hex'), d.root_name, d.root_version, d.hints
      from public.authoring_drafts d
     where d.tenant_id = v_tenant and d.member_id = v_member and d.archive_sha256 is not null
       and pg_catalog.encode(d.archive_sha256, 'hex') = any(v_view)
     order by d.archive_sha256, d.created_at desc;
end
$$;
revoke execute on function plugin_app_drafts(text) from public;
grant execute on function plugin_app_drafts(text) to guling_app;
