-- 0071：规格 057 P0（原型期，用户确认 2026-11-30，决定 4）：团队空间的数据边界，在数据库兜底（服务先判定）。
-- 1. 团队空间的配置：默认数据范围只能是"本人负责"（own），紧急访问时长上限为 0（不能借紧急访问提升范围），不接受临时授权申请，
--    不按角色开放任何连接器工具（toolAllowlist 为空对象），创作会话工具允许清单为空（安全审查 H1：连接器工具同样是数据通道）。
-- 2. 团队空间不挂数据插件：会话的数据插件挂载（session_data_mounts）对团队空间一律不写入。数据网关凭挂载行放行调用
--    （auth_data_mount 找不到挂载即 data-mount-not-found），因此团队空间中的会话调用不到任何数据插件——包括租户范围安装的数据插件。
--    跳过而不是报错：会话照常创建，只是没有数据插件（失败即拒绝的方向）。
-- 本迁移不新增列。

alter table spaces add constraint spaces_team_config check (
  kind <> 'team' or (
    coalesce(config ->> 'defaultScope', 'own') = 'own'
    and coalesce(config -> 'breakGlassMaxMinutes', '0'::jsonb) = '0'::jsonb
    and coalesce(config -> 'grantRequestsAllowed', 'false'::jsonb) = 'false'::jsonb
    and coalesce(config -> 'toolAllowlist', '{}'::jsonb) = '{}'::jsonb
    and coalesce(config -> 'authoringToolAllowlist', '[]'::jsonb) = '[]'::jsonb
  )
);

create function session_data_mounts_team_guard() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  -- Tenant taken from the row; the row's own tenant is then checked by RLS (WITH CHECK runs after this BEFORE trigger,
  -- so a foreign-tenant row is still refused). A session that cannot be found, or whose space cannot be found, is
  -- treated like a team space: nothing is mounted.
  if not exists (
    select 1 from public.sessions ss join public.spaces s on s.tenant_id = ss.tenant_id and s.id = ss.space_id
    where ss.tenant_id = new.tenant_id and ss.id = new.session_id and s.kind <> 'team'
  ) then
    return null;
  end if;
  return new;
end
$$;
revoke execute on function session_data_mounts_team_guard() from public;
create trigger session_data_mounts_team_guard before insert on session_data_mounts for each row execute function session_data_mounts_team_guard();
