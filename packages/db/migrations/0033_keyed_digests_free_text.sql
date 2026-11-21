-- 0033：规格 021 第一部分（步骤 4.3c）的审查修订——不带密钥的摘要改为租户 HMAC（任务 T024，协调者决定 1、4；
-- 安全复审 M1），外部自由文本列改标 L2（任务 T025，AC19 第三条），旧前缀凭据只对切换前的行有效（安全复审 M2）。

-- ── T024：approvals.kernel_input_sha256 自本版本起存放租户 HMAC ────────────────────────────────
-- 列名与长度（32 字节）不变；core 在持久化边界对内核交来的冻结参数 SHA-256 做 TenantKeyring.hmac（intl 为 Transit
-- HMAC-SHA256，sm 为 HMAC-SM3），库中从不出现内核交来的原值。迁移前写入的待办存放的是原值：尚未决定的全部过期
-- （内核侧按超时拒绝），不做原值换算；已决定的行保留（审计链不可改写，残余风险 R158）。
comment on column approvals.kernel_input_sha256 is 'L1 加密:否 请求时冻结的工具参数（规范化 JSON）SHA-256 的租户 HMAC（域分隔 kernel-input:，intl HMAC-SHA256 / sm HMAC-SM3；规格 021 T024，0033 之前的行为不带密钥的 SHA-256）；与 kernel_tool_call_id 同为空或同非空';
-- 安全复审 L2：每条被本迁移过期的待办在其租户链上写一条审计（`by: migration-0033`，不含参数杂凑）。原值不能在库内换算为
-- Transit HMAC，列约束要求它与 kernel_tool_call_id 同为非空，因此迁移前写入的原值保留（风险 R158 扩展）。
with expired as (
  update approvals set status = 'expired', decided_at = pg_catalog.now()
   where kind = 'kernel-permission' and status = 'pending'
  returning tenant_id, id, session_id, title_enc
)
insert into audit_events (tenant_id, type, actor, target, payload)
select e.tenant_id, 'kernel.permission-decided', 'system', e.id::text,
       format('{"approvalId":%s,"by":"migration-0033","result":"reject","sessionId":%s}', to_json(e.id::text)::text, to_json(e.session_id::text)::text)
  from expired e
 order by e.tenant_id, e.id;

-- ── T025：来自外部输入的自由文本不得为未经检测的 L1（AC19）──────────────────────────────────────
-- 两列改标 L2（进入 AC19 的明文 L2 例外清单，设计表 B），不加密：第三方插件报告的工具说明与输入模式由租户的审核流程读取，
-- 管理员填写的停用原因只在控制台显示；列加密不改变谁能读。
comment on column data_tools.observed is 'L2 加密:否 运行中观察到的名称、说明与输入模式（第三方文本，经回显检查与输入防护；规格 021 T025 改标 L2：外部自由文本）';
comment on column data_sources.disabled_reason is 'L2 加密:否 停用原因（管理员填写的自由文本；规格 021 T025 改标 L2）';
comment on column data_tools.observed_signature is 'L1 加密:否 观察到的工具签名（部署套件的杂凑：intl SHA-256，sm SM3；规格 021 表 A A7）';

-- ── 安全复审 M1：平台撤回清单不保存撤回原因的摘要 ─────────────────────────────────────────────
-- revoked_archives 是无租户的平台表：撤回原因只在平台管理员所在租户的审计中以租户 HMAC（reasonMac）出现。
drop function platform_market_withdraw(uuid, uuid, text, boolean, bytea);
drop function platform_market_revocation_resolve(uuid, bytea, text, bytea, uuid);
alter table revoked_archives drop column reason_sha256;

create function platform_market_withdraw(p_actor uuid, p_version uuid, p_reason text, p_security boolean)
returns table (archive_sha256 bytea, entry_id uuid, from_state text)
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  v public.platform_plugin_versions%rowtype;
begin
  perform public.market_require_platform_admin(p_actor);
  select * into v from public.platform_plugin_versions x where x.id = p_version for update;
  if not found then
    raise exception 'version-not-found' using errcode = 'P0001';
  end if;
  if p_security then
    if v.state not in ('published', 'withdrawn') then
      raise exception 'state-conflict' using errcode = 'P0001';
    end if;
    update public.platform_plugin_versions set state = 'revoked', revoked_at = pg_catalog.now(),
      withdrawn_by = coalesce(withdrawn_by, p_actor), withdrawn_at = coalesce(withdrawn_at, pg_catalog.now()), withdrawn_reason = coalesce(withdrawn_reason, p_reason)
      where id = p_version;
    insert into public.revoked_archives (archive_sha256, version_id, revoked_by) values (v.archive_sha256, p_version, p_actor)
      on conflict (archive_sha256) do nothing;
  else
    if v.state <> 'published' then
      raise exception 'state-conflict' using errcode = 'P0001';
    end if;
    update public.platform_plugin_versions set state = 'withdrawn', withdrawn_by = p_actor, withdrawn_at = pg_catalog.now(), withdrawn_reason = p_reason
      where id = p_version;
  end if;
  return query select v.archive_sha256, v.entry_id, v.state;
end
$$;
revoke execute on function platform_market_withdraw(uuid, uuid, text, boolean) from public;
grant execute on function platform_market_withdraw(uuid, uuid, text, boolean) to guling_app;

-- `revoke`: the global list (and, with p_version, the platform version is revoked too); `dismiss`: only marked resolved.
create function platform_market_revocation_resolve(p_actor uuid, p_sha bytea, p_action text, p_version uuid) returns void
language plpgsql security definer set search_path = pg_catalog, public, pg_temp
as $$
begin
  perform public.market_require_platform_admin(p_actor);
  update public.platform_revocation_requests set resolved_at = pg_catalog.now(), resolved_by = p_actor where archive_sha256 = p_sha and resolved_at is null;
  if not found then
    raise exception 'request-not-found' using errcode = 'P0001';
  end if;
  if p_action = 'revoke' then
    if p_version is not null then
      update public.platform_plugin_versions set state = 'revoked', revoked_at = pg_catalog.now() where id = p_version and archive_sha256 = p_sha
        and state in ('published', 'withdrawn');
      if not found then
        raise exception 'state-conflict' using errcode = 'P0001';
      end if;
    end if;
    insert into public.revoked_archives (archive_sha256, version_id, revoked_by) values (p_sha, p_version, p_actor)
      on conflict (archive_sha256) do nothing;
  elsif p_action <> 'dismiss' then
    raise exception 'invalid action' using errcode = '22023';
  end if;
end
$$;
revoke execute on function platform_market_revocation_resolve(uuid, bytea, text, uuid) from public;
grant execute on function platform_market_revocation_resolve(uuid, bytea, text, uuid) to guling_app;

-- ── 安全复审 M2：旧前缀凭据只对切换前创建的行有效，由查找函数自身强制 ─────────────────────────────
-- 每行记录其存储哈希的算法（gws_ / gls_ → sha256；gws2_ / gls2_ → sm3，由签发方按前缀写入）。插入时须与平台套件一致：
-- intl 只能 sha256，sm 只能 sm3（切换后签发的旧前缀凭据无法登记）；平台记录缺失即拒绝。查找函数另行判定：intl 只接受
-- sha256；sm 接受 sm3，sha256 只接受切换前创建、且在切换后 24 小时内（数据库时间）的行。
alter table web_sessions add column hash_alg text not null default 'sha256' check (hash_alg in ('sha256', 'sm3'));
alter table kernel_credentials add column hash_alg text not null default 'sha256' check (hash_alg in ('sha256', 'sm3'));
comment on column web_sessions.hash_alg is 'L1 加密:否 token_hash 的算法：sha256（gws_）/ sm3（gws2_）；插入时须与平台套件一致（规格 021 安全复审 M2）';
comment on column kernel_credentials.hash_alg is 'L1 加密:否 credential_hash 的算法：sha256（gls_）/ sm3（gls2_）；插入时须与平台套件一致（规格 021 安全复审 M2）';

create function credential_hash_alg_check() returns trigger
language plpgsql set search_path = pg_catalog, public, pg_temp
as $$
declare
  s text := public.guling_crypto_suite();
begin
  if new.hash_alg is distinct from (case s when 'sm' then 'sm3' else 'sha256' end) then
    raise exception '%: hash_alg % does not match the platform suite %', tg_table_name, new.hash_alg, s using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger web_sessions_hash_alg before insert or update of hash_alg on web_sessions for each row execute function credential_hash_alg_check();
create trigger kernel_credentials_hash_alg before insert or update of hash_alg on kernel_credentials for each row execute function credential_hash_alg_check();

create function credential_hash_ok(p_alg text, p_created timestamptz) returns boolean
language sql stable set search_path = pg_catalog, public, pg_temp
as $$
  select case p.suite
           when 'intl' then p_alg = 'sha256'
           else p_alg = 'sm3' or (p_alg = 'sha256' and p.switched_at is not null and p_created < p.switched_at and pg_catalog.now() < p.switched_at + interval '24 hours')
         end
    from public.platform_crypto_suite p
$$;
revoke execute on function credential_hash_ok(text, timestamptz) from public;

create or replace function auth_web_session(p_token_hash text)
returns table (tenant_id uuid, member_id uuid, current_space_id uuid, last_seen_at timestamptz, expires_at timestamptz)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select s.tenant_id, s.member_id, s.current_space_id, s.last_seen_at, s.expires_at
  from public.web_sessions s
  join public.members m on m.tenant_id = s.tenant_id and m.id = s.member_id
  join public.tenants t on t.id = s.tenant_id
  where s.token_hash = p_token_hash and public.credential_hash_ok(s.hash_alg, s.created_at) and s.revoked_at is null and s.expires_at > pg_catalog.now()
    and m.status = 'active' and t.status = 'active'
$$;

create or replace function auth_kernel_credential(p_credential_hash text)
returns table (tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid)
language sql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
  select c.tenant_id, c.member_id, c.space_id, c.session_id, c.instance_id, c.parent_session_id
  from public.kernel_credentials c
  join public.members m on m.tenant_id = c.tenant_id and m.id = c.member_id
  join public.spaces s on s.tenant_id = c.tenant_id and s.id = c.space_id
  join public.tenants t on t.id = c.tenant_id
  join public.sessions ss on ss.tenant_id = c.tenant_id and ss.id = c.session_id
  where c.credential_hash = p_credential_hash and public.credential_hash_ok(c.hash_alg, c.created_at) and c.revoked_at is null and c.expires_at > pg_catalog.now()
    and m.status = 'active' and s.status = 'active' and t.status = 'active'
    and ss.status in ('starting', 'active') and ss.expires_at > pg_catalog.now()
$$;

create or replace function auth_tool_context(p_credential_hash text)
returns table (
  tenant_id uuid, member_id uuid, space_id uuid, session_id uuid, instance_id text, parent_session_id uuid, purpose text,
  space_roles text[], config jsonb, regular_member boolean, grant_id uuid,
  break_glass_id uuid, break_glass_minutes integer, break_glass_elapsed_s double precision,
  preset_kind text, preset_tools text[], instance_trial boolean, preset_author boolean,
  plugin_drafts jsonb,
  instance_class text, host_id text, domain_only boolean, turn_active boolean, executable_since_rebuild boolean,
  session_kind text,
  kernel_version text, composition_hash bytea, turn_started_at timestamptz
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
         ki.kernel_version, ki.composition_hash, ss.turn_started_at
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

create or replace function auth_data_mount(p_credential_hash text, p_mount text)
returns table (
  tenant_id uuid, session_id uuid, instance_id text, space_id uuid, install_id uuid, entry_id uuid, version_source text, version_id uuid,
  archive_sha256 bytea, server text, kernel_version text, sandbox_key text, runner_id text, ceiling_roles text[], roles text[],
  generation bigint, refusal text
)
language plpgsql stable security definer set search_path = pg_catalog, public, pg_temp
as $$
#variable_conflict use_column
declare
  c record;
  m record;
  i record;
  r record;
  sr record;
  v_refusal text;
  v_generation bigint;
begin
  if p_mount is null or p_mount !~ '^[a-z2-7]{16}$' then
    return;
  end if;
  select k.tenant_id, k.session_id, k.instance_id, k.space_id, k.member_id, k.parent_session_id into c
  from public.kernel_credentials k
  join public.members mb on mb.tenant_id = k.tenant_id and mb.id = k.member_id
  join public.spaces s on s.tenant_id = k.tenant_id and s.id = k.space_id
  join public.tenants t on t.id = k.tenant_id
  join public.sessions ss on ss.tenant_id = k.tenant_id and ss.id = k.session_id
  where k.credential_hash = p_credential_hash and public.credential_hash_ok(k.hash_alg, k.created_at) and k.revoked_at is null and k.expires_at > pg_catalog.now()
    and mb.status = 'active' and s.status = 'active' and t.status = 'active'
    and ss.status in ('starting', 'active') and ss.expires_at > pg_catalog.now()
    and (exists (select 1 from public.space_members sm where sm.tenant_id = k.tenant_id and sm.space_id = k.space_id and sm.member_id = k.member_id)
         or exists (select 1 from public.space_grants g where g.tenant_id = k.tenant_id and g.space_id = k.space_id and g.member_id = k.member_id
                    and g.status = 'approved' and g.starts_at <= pg_catalog.now() and g.expires_at > pg_catalog.now()));
  if not found or c.parent_session_id is not null then
    return;
  end if;
  select * into m from public.session_data_mounts x where x.tenant_id = c.tenant_id and x.session_id = c.session_id and x.mount_id = p_mount;
  if not found then
    return;
  end if;
  select x.id, x.scope, x.space_id, x.entry_id, x.package_name, x.archive_sha256 into i
  from public.plugin_installs x where x.tenant_id = c.tenant_id and x.id = m.install_id and x.kind = 'install';
  select x.* into r from public.data_plugin_runtime x
  where x.tenant_id = c.tenant_id and x.install_id = m.install_id and x.archive_sha256 = m.archive_sha256 and x.server = m.server;
  select x.ceiling_roles, x.roles into sr from public.data_plugin_space_roles x
  where x.tenant_id = c.tenant_id and x.install_id = m.install_id and x.space_id = c.space_id;
  select g.generation into v_generation from public.data_catalog_generations g where g.tenant_id = c.tenant_id and g.install_id = m.install_id;
  if i.id is null then
    v_refusal := 'data-plugin-unavailable';
  elsif i.scope = 'member' or (i.scope = 'space' and i.space_id is distinct from c.space_id) then
    v_refusal := 'data-plugin-unavailable';
  elsif exists (select 1 from public.plugin_installs d where d.tenant_id = c.tenant_id and d.kind = 'disable' and d.scope = 'space'
                and d.space_id = c.space_id and d.package_name = i.package_name) then
    v_refusal := 'data-plugin-unavailable';
  elsif public.market_sha_revoked(c.tenant_id, m.archive_sha256) then
    v_refusal := 'data-plugin-unavailable';
  elsif r.sandbox_key is null then
    v_refusal := case when i.archive_sha256 is distinct from m.archive_sha256 then 'data-version-retired' else 'data-plugin-unavailable' end;
  elsif r.state = 'stopped' or (r.retire_after is not null and r.retire_after <= pg_catalog.now()) then
    v_refusal := 'data-version-retired';
  elsif r.state <> 'ready' and r.state <> 'draining' or r.leak_reported_at is not null then
    v_refusal := 'data-plugin-unavailable';
  elsif exists (select 1 from public.data_plugin_bindings b join public.data_sources ds on ds.tenant_id = b.tenant_id and ds.id = b.data_source_id
                where b.tenant_id = c.tenant_id and b.install_id = m.install_id and b.server = m.server and ds.state <> 'active') then
    v_refusal := 'data-plugin-unavailable';
  end if;
  return query select c.tenant_id, c.session_id, c.instance_id, c.space_id, m.install_id, i.entry_id, m.version_source, m.version_id,
    m.archive_sha256, m.server, m.kernel_version, r.sandbox_key, r.runner_id, sr.ceiling_roles, sr.roles, coalesce(v_generation, 0), v_refusal;
end
$$;
