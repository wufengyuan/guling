-- 0037：auth_tool_context 返回评测标记 instance_evaluation（规格 027 安全审查 M2，AC17）。规格 035（评测）实施前不存在评测实例，
-- 恒为 false；035 实施时改为实例的评测运行标记（与规格 023 的显示判定共用）。数据平面把 NULL 或缺失的列视为"未知"，统计型
-- 连接器按评测实例拒绝（失败即拒绝）。只改函数返回列，不新增表或列（无数据级别标注项）。函数体与 0033 相同，只加最后一列。
drop function auth_tool_context(text);

create function auth_tool_context(p_credential_hash text)
returns table (
  tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid, purpose text,
  space_roles text[], config jsonb, regular_member boolean, grant_id uuid,
  break_glass_id uuid, break_glass_minutes integer, break_glass_elapsed_s double precision,
  preset_kind text, preset_tools text[], instance_trial boolean, preset_author boolean,
  plugin_drafts jsonb,
  instance_class text, host_id text, domain_only boolean, turn_active boolean, executable_since_rebuild boolean,
  session_kind text,
  kernel_version text, composition_hash bytea, turn_started_at timestamptz,
  instance_evaluation boolean
)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  return query
  select c.tenant_id, c.member_id, c.space_id, c.session_id, c.instance_id, c.parent_session_id, ss.purpose,
         coalesce(sm.roles, '{}'::text[]) || coalesce(g.roles, '{}'::text[]), s.config,
         sm.member_id is not null, g.id,
         bg.id, bg.minutes, bg.elapsed::double precision,
         rs.preset_kind, rs.preset_tools, ki.trial,
         coalesce(sm.roles && array['developer', 'space_owner']::text[], false),
         rs.plugin_drafts,
         ki.instance_class, ki.host_id, ki.domain_only,
         coalesce(ss.turn_started_at > pg_catalog.now() - interval '30 minutes'
                  and ss.turn_seen_at > pg_catalog.now() - interval '120 seconds', false),
         ki.executable_since_rebuild,
         ss.session_kind,
         ki.kernel_version, ki.composition_hash, ss.turn_started_at,
         false
  from public.kernel_credentials c
  join public.members m on m.tenant_id = c.tenant_id and m.id = c.member_id
  join public.spaces s on s.tenant_id = c.tenant_id and s.id = c.space_id
  join public.tenants t on t.id = c.tenant_id
  join public.sessions ss on ss.tenant_id = c.tenant_id and ss.id = c.session_id
  join public.kernel_instances ki on ki.tenant_id = c.tenant_id and ki.id = c.instance_id
  join public.sessions rs on rs.tenant_id = c.tenant_id and rs.id = coalesce(c.parent_session_id, c.session_id)
  left join public.space_members sm
    on sm.tenant_id = c.tenant_id and sm.space_id = c.space_id and sm.member_id = c.member_id
  left join lateral (
    select g.id, g.roles from public.space_grants g
    where g.tenant_id = c.tenant_id and g.space_id = c.space_id and g.member_id = c.member_id
      and g.status = 'approved' and g.starts_at <= pg_catalog.now() and g.expires_at > pg_catalog.now()
    limit 1) g on true
  left join lateral (
    select bg.id, bg.minutes, extract(epoch from pg_catalog.now() - bg.started_at) as elapsed
    from public.break_glass bg
    where bg.tenant_id = c.tenant_id and bg.session_id = c.session_id and bg.member_id = c.member_id
      and bg.space_id = c.space_id and c.parent_session_id is null
      and bg.ended_at is null and bg.expires_at > pg_catalog.now()
    limit 1) bg on true
  where c.credential_hash = p_credential_hash and public.credential_hash_ok(c.hash_alg, c.created_at) and c.revoked_at is null and c.expires_at > pg_catalog.now()
    and m.status = 'active' and s.status = 'active' and t.status = 'active'
    and ss.status in ('starting', 'active') and ss.expires_at > pg_catalog.now()
    and (sm.member_id is not null or g.id is not null);
end
$$;

revoke execute on function auth_tool_context(text) from public;
grant execute on function auth_tool_context(text) to guling_dataplane;
