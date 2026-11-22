-- 0034：规格 022（步骤 4.4）——模型后端按名称配置（AC1）与 NFR-PERF-003 基准宿主的运维登记函数（AC15，协调者决定 3）。

-- ── AC1：model_catalog.backend / model_usage.backend 由固定枚举改为名称格式 ─────────────────────────────
-- 后端名称由部署的 MODEL_BACKENDS_FILE 自定（server 写目录项时核对名称在配置中，网关路由时核对）；已有行中的四个旧名称
-- （sim、ollama、deepseek、openai-compatible）仍符合格式，部署须在配置中登记它们才可用。"sim / ollama 不得出域""deepseek 必须
-- 出域"两条按名称的约束一并删除：是否出域是部署对后端的声明（规格 013 AC4），网关取"后端声明 ∪ 目录标志"。
do $$
declare
  c record;
begin
  for c in select t.relname, k.conname
             from pg_catalog.pg_constraint k join pg_catalog.pg_class t on t.oid = k.conrelid
            where t.relname in ('model_catalog', 'model_usage') and t.relnamespace = 'public'::regnamespace and k.contype = 'c'
              and pg_catalog.pg_get_constraintdef(k.oid) ~ '\mbackend\M' and pg_catalog.pg_get_constraintdef(k.oid) !~ 'backend_model'
  loop
    execute format('alter table public.%I drop constraint %I', c.relname, c.conname);
  end loop;
end
$$;
alter table model_catalog add constraint model_catalog_backend_name check (backend ~ '^[a-z][a-z0-9-]{1,31}$');
alter table model_usage add constraint model_usage_backend_name check (backend ~ '^[a-z][a-z0-9-]{1,31}$');
comment on column model_catalog.backend is 'L1 加密:否 后端名称（部署 MODEL_BACKENDS_FILE 中的名称，规格 022 AC1）';
comment on column model_usage.backend is 'L1 加密:否 后端名称（部署 MODEL_BACKENDS_FILE 中的名称，规格 022 AC1）';

-- ── AC15：基准测试宿主只经运维函数登记 ─────────────────────────────────────────────────────────────
-- `pnpm bench:egress` 经个人监听测量时需要一行宿主登记（标注公钥）。只有运维连接（迁移所有者，tools/stack 以所有者连接
-- 调用）能执行：不授予 guling_app、guling_dataplane 或任何服务角色；server 没有任何测试宿主登记路由（规格 022 设计第 5 小节）。
-- 只接受 `bench-` 前缀的宿主 id；不覆盖非 bench- 行；该宿主 id 已固定在其他租户时拒绝（与 runtime_host_pin 的"不接管他租户"一致）。
-- host_class 写 personal（不改检查约束）；supervisor_instance 写 'bench:' || 宿主 id（基准宿主没有监督进程，只为满足非空约束，
-- 并以 bench: 前缀与真实监督进程的实例标识区分）。
create function ops_bench_host_pin(p_host text, p_tenant uuid, p_public_key text, p_key_id text)
returns void
language plpgsql volatile security definer set search_path = pg_catalog, public, pg_temp
as $$
declare
  cur record;
begin
  if p_host is null or p_host !~ '^bench-[a-z0-9-]{1,56}$' then
    raise exception 'ops_bench_host_pin: host id must start with bench-' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('personal-host:' || p_host));
  select * into cur from public.runtime_host_pins where host_id = p_host for update;
  if found and cur.tenant_id <> p_tenant then
    raise exception 'host-pinned-elsewhere' using errcode = '42501';
  end if;
  insert into public.runtime_host_pins (host_id, tenant_id, host_class, stamp_public_key, stamp_key_id, supervisor_instance)
    values (p_host, p_tenant, 'personal', p_public_key, p_key_id, 'bench:' || p_host)
  on conflict (host_id) do update set stamp_public_key = excluded.stamp_public_key, stamp_key_id = excluded.stamp_key_id,
    supervisor_instance = excluded.supervisor_instance, pinned_at = pg_catalog.now();
  insert into public.audit_events (tenant_id, type, actor, target, payload) values (p_tenant, 'runtime.host-pinned', 'system', p_host,
    pg_catalog.jsonb_build_object('hostId', p_host, 'stampKeyId', p_key_id, 'supervisorInstance', 'bench:' || p_host, 'by', 'ops_bench_host_pin')::text);
end
$$;
revoke execute on function ops_bench_host_pin(text, uuid, text, text) from public;
