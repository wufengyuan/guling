-- 0050：规格 053（原型期，2026-11-26）："修改此插件"——成员把自己个人实例当前代中已安装的插件版本作为草稿放进创作工作区。
-- 归档字节照旧经 plugin_app_archive 取得（只有该实例当前代、且对租户可见的归档）；本函数在同样的条件下给出该归档的文件清单
-- （包、版本、路径、大小、杂凑；路径命中敏感规则的已在入库时以占位保存），供 server 逐个经入库宿主的读文件沙箱读出、核对杂凑。
-- 普通成员看不到版本内容（content_visible 只给提交人与审核人），所以以定义者函数给出，只对个人实例、只对当前代中的归档。
-- 无新表、无新列（不涉及数据级别与加密）。

create function plugin_fork_files(p_instance_id text, p_sha text)
returns jsonb
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_tenant uuid := nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid;
  v_class text;
  v_view text[];
  v_sha bytea;
  v_files jsonb;
begin
  if p_sha is null or p_sha !~ '^[0-9a-f]{64}$' then
    raise exception 'archive hash must be 64 lowercase hex digits' using errcode = '22023';
  end if;
  if v_tenant is null then
    return null;
  end if;
  select i.instance_class into v_class from public.kernel_instances i
   where i.id = p_instance_id and i.tenant_id = v_tenant and i.instance_class = 'personal';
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
  if not public.market_archive_visible(v_tenant, v_sha) then
    return null;
  end if;
  select v.files into v_files from public.market_versions v
   where v.tenant_id = v_tenant and v.archive_sha256 = v_sha and v.state in ('published', 'withdrawn')
   order by v.created_at desc limit 1;
  if v_files is null then
    select v.files into v_files from public.platform_plugin_versions v
     where v.archive_sha256 = v_sha and v.state in ('published', 'withdrawn')
     order by v.decided_at desc nulls last limit 1;
  end if;
  return v_files;
end
$$;
revoke execute on function plugin_fork_files(text, text) from public;
grant execute on function plugin_fork_files(text, text) to guling_app;
