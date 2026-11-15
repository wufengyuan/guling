-- 0018：按服务的最小授权数据库角色（规格 019，ADR-0024；R18、R19 (e)、R10）。
-- 四个服务角色 guling_app（server）、guling_dataplane、guling_gateway、guling_archiver（0017）由 OpenBao 静态角色轮换口令；
-- guling_bao 是 OpenBao 数据库引擎的连接角色（CREATEROLE + 对四个服务角色的 ADMIN OPTION，权限上等同于全部服务角色，
-- 由来源地址、只有 OpenBao 知道的口令与 pg_auth_members 基线控制）。
-- 本迁移不读取、不设置、不改写任何口令：角色缺失时以无口令创建，已存在时只校正属性（ALTER ROLE 属性不改 SCRAM 校验值，
-- T001 实测）。可重复执行（隔离测试重放本文件并比对 pg_authid）。

-- ── 角色 ───────────────────────────────────────────────────────
do $$
declare
  r text;
begin
  foreach r in array array['guling_app', 'guling_dataplane', 'guling_gateway', 'guling_archiver'] loop
    if not exists (select 1 from pg_catalog.pg_roles where rolname = r) then
      execute format('create role %I login nosuperuser nocreatedb nocreaterole nobypassrls noinherit', r);
    end if;
    execute format('alter role %I login nosuperuser nocreatedb nocreaterole nobypassrls noinherit', r);
  end loop;
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'guling_bao') then
    create role guling_bao login nosuperuser nocreatedb createrole nobypassrls noinherit;
  end if;
  alter role guling_bao login nosuperuser nocreatedb createrole nobypassrls noinherit;
  foreach r in array array['guling_app', 'guling_dataplane', 'guling_gateway', 'guling_archiver', 'guling_bao'] loop
    execute format('grant connect on database %I to %I', current_database(), r);
    execute format('alter role %I set search_path = public', r);
  end loop;
end
$$;
-- OpenBao rotates the four service roles' passwords through guling_bao: ADMIN OPTION without inheriting or switching.
grant guling_app, guling_dataplane, guling_gateway, guling_archiver to guling_bao with admin true, inherit false, set false;

-- ── 新增列 ─────────────────────────────────────────────────────
alter table kernel_instances add column if not exists model_key_version integer check (model_key_version is null or model_key_version > 0);
comment on column kernel_instances.model_key_version is 'L1 加密:否 实例模型凭据所用的 Transit 签名密钥版本（规格 019；为空表示 4.3a 之前启动、须重启）';
-- guling_app already holds table-level UPDATE on kernel_instances (0003), which covers the new column.

-- Running instances' credential key versions across tenants, for `pnpm secrets:retire model-token` (owner only).
create or replace function ops_model_key_versions()
returns table (model_key_version integer)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select i.model_key_version from public.kernel_instances i where i.status in ('starting', 'ready', 'draining')
$$;
revoke execute on function ops_model_key_versions() from public;

-- ── data-plane（guling_dataplane）：列级只读，不含 L3 自由文本列与口令哈希 ─────────────────
grant select (id, code, status, egress_allowed) on tenants to guling_dataplane;
grant select (id, tenant_id, login, display_name, tenant_roles, platform_admin, status, sso_enabled) on members to guling_dataplane;
grant select (id, tenant_id, name, status, config, config_revision) on spaces to guling_dataplane;
grant select on space_members to guling_dataplane;
grant select (id, tenant_id, space_id, member_id, duration_minutes, status, end_reason, roles, requested_at, request_expires_at, decided_by, decided_at, starts_at, expires_at, ended_at, ended_by) on space_grants to guling_dataplane;
grant select (id, tenant_id, session_id, space_id, member_id, minutes, cap_set_by_self, started_at, expires_at, ended_at, end_reason, review_status, reviewed_by, reviewed_at) on break_glass to guling_dataplane;
grant select (id, tenant_id, space_id, member_id, instance_id, kernel_session_id, purpose, preset, status, created_at, updated_at, expires_at, closed_at) on sessions to guling_dataplane;
grant select (id, tenant_id, session_id, space_id, member_id, kind, status, decided_by, created_at, expires_at, decided_at) on approvals to guling_dataplane;
-- tool_writes.args / result: needed to execute the approved write (documented exception, R12 until step 4.3b).
grant select on tool_writes to guling_dataplane;
grant update (status, result, updated_at) on tool_writes to guling_dataplane;
grant select, insert on entity_handles to guling_dataplane;
-- The audit chain trigger reads the chain head with the caller's rights.
grant select, insert on audit_events to guling_dataplane;
grant execute on function auth_kernel_credential(text) to guling_dataplane;
grant execute on function auth_tool_context(text) to guling_dataplane;
grant execute on function register_handle_key(smallint, text) to guling_dataplane;

-- ── 模型网关（guling_gateway） ───────────────────────────────────────
grant select on model_catalog to guling_gateway;
grant select, insert on model_usage to guling_gateway;
grant update (requests, prompt_tokens, completion_tokens, updated_at) on model_usage to guling_gateway;
grant select, insert on audit_events to guling_gateway;
grant execute on function auth_model_instance(text) to guling_gateway;

-- ── server（guling_app）收回 ─────────────────────────────────────────
-- R19 (e): the server can neither read nor write the handle mappings nor register the handle key fingerprint.
revoke all on entity_handles from guling_app;
revoke execute on function register_handle_key(smallint, text) from guling_app;
revoke execute on function auth_tool_context(text) from guling_app;
revoke execute on function auth_model_instance(text) from guling_app;
-- Usage is metered by the gateway; the console only reads it (revoking table-level INSERT / UPDATE also revokes the
-- column-level grants of 0012).
revoke insert, update on model_usage from guling_app;
