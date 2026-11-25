-- 0046：规格 051（DSH 插件应用）：server 读取插件界面模块所需的归档。
-- server（guling_app）在租户事务（app.tenant_id）中，按实例**当前代**（最近一次成功准备，outcome = 'ok'）的插件集取回某个归档的全部字节，
-- 交入库宿主的 read-file 沙箱读出 package.json 与 exports["./client"] 指向的文件（server 不解包，规格 041）。
-- 只在归档属于该实例当前代、且对本租户仍可见（market_archive_visible：已发布或已撤回、未被安全撤回、平台条目已对本租户开放）时返回；
-- 否则返回 null（不区分原因）。实例须属于本租户且为个人或创作实例。无新表、无新列（不涉及数据级别与加密）。

create function plugin_app_archive(p_instance_id text, p_sha text)
returns bytea
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_tenant uuid := nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid;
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
  if not exists (select 1 from public.kernel_instances i where i.id = p_instance_id and i.tenant_id = v_tenant and i.instance_class in ('personal', 'authoring')) then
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
  if not public.market_archive_visible(v_tenant, v_sha) then
    return null;
  end if;
  select pg_catalog.string_agg(c.data, ''::bytea order by c.seq) into v_data
  from public.market_archive_chunks c where c.tenant_id = v_tenant and c.archive_sha256 = v_sha;
  if v_data is null then
    select pg_catalog.string_agg(c.data, ''::bytea order by c.seq) into v_data
    from public.platform_archive_chunks c where c.archive_sha256 = v_sha;
  end if;
  return v_data;
end
$$;
revoke execute on function plugin_app_archive(text, text) from public;
grant execute on function plugin_app_archive(text, text) to guling_app;

-- 是否仍可用（安全审查 M1）：同一判定的布尔形式，不取字节；server 在每次列出应用时逐个复核（撤回、平台条目关闭即不再可用）。
create function plugin_app_visible(p_instance_id text, p_sha text)
returns boolean
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_tenant uuid := nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid;
  v_view text[];
begin
  if p_sha is null or p_sha !~ '^[0-9a-f]{64}$' or v_tenant is null then
    return false;
  end if;
  if not exists (select 1 from public.kernel_instances i where i.id = p_instance_id and i.tenant_id = v_tenant and i.instance_class in ('personal', 'authoring')) then
    return false;
  end if;
  select coalesce(array_agg(distinct e->>'sha256'), '{}'::text[]) into v_view
  from (select p.plugins from public.profile_preparations p
        where p.tenant_id = v_tenant and p.instance_id = p_instance_id and p.outcome = 'ok'
        order by p.started_at desc, p.generation desc, p.attempt desc limit 1) pp,
       lateral jsonb_array_elements(pp.plugins) e;
  return p_sha = any(v_view) and public.market_archive_visible(v_tenant, pg_catalog.decode(p_sha, 'hex'));
end
$$;
revoke execute on function plugin_app_visible(text, text) from public;
grant execute on function plugin_app_visible(text, text) to guling_app;
