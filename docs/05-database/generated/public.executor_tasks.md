# public.executor_tasks

## Description

执行者元数据（规格 024）：不含 task、输出与任何业务内容

## Columns

| Name                            | Type                     | Default                        | Nullable | Children | Parents                               | Comment                                                                                                                 |
| ------------------------------- | ------------------------ | ------------------------------ | -------- | -------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| id                              | uuid                     |                                | false    |          |                                       | L1 加密:否 执行者标识（= data-plane 预先生成的 executorId，幂等键）                                                                        |
| tenant_id                       | uuid                     |                                | false    |          | [public.sessions](public.sessions.md) | L1 加密:否 所属租户（RLS 键）                                                                                                     |
| parent_session_id               | uuid                     |                                | false    |          | [public.sessions](public.sessions.md) | L1 加密:否 父会话                                                                                                             |
| child_session_id                | uuid                     |                                | false    |          | [public.sessions](public.sessions.md) | L1 加密:否 子会话（唯一）                                                                                                         |
| number                          | integer                  |                                | false    |          |                                       | L1 加密:否 父会话内编号（1–20）                                                                                                    |
| member_id                       | uuid                     |                                | false    |          |                                       | L1 加密:否 成员（冗余，供限额与清扫）                                                                                                   |
| space_id                        | uuid                     |                                | false    |          |                                       | L1 加密:否 空间（冗余，供路由变化时查找）                                                                                                 |
| routing                         | text                     |                                | false    |          |                                       | L1 加密:否 执行者形态：per-session / shared（池实例缺省模型）                                                                             |
| model                           | text                     |                                | false    |          |                                       | L1 加密:否 执行模型名（目录名或 guling-default）                                                                                      |
| in_domain_at_start              | boolean                  |                                | false    |          |                                       | L1 加密:否 创建时执行模型的域内判定（只用于显示与审计，判定不依赖它）                                                                                   |
| parent_route_in_domain_at_start | boolean                  |                                | false    |          |                                       | L1 加密:否 创建时父会话路由是否全部在域内（只决定执行者说明的措辞）                                                                                    |
| tools                           | text[]                   |                                | true     |          |                                       | L1 加密:否 委派时给出的工具子集（总线工具名，≤ 20）                                                                                          |
| human_turn_id                   | uuid                     |                                | true     |          |                                       | L1 加密:否 发起委派的人工回合（父会话 turn_id；每人工回合委派上限，AC23）                                                                           |
| status                          | text                     | 'starting'::text               | false    |          |                                       | L1 加密:否 starting / running / sealing / completed / failed / expired / cancelled / interrupted                           |
| end_reason                      | text                     |                                | true     |          |                                       | L1 加密:否 结束原因码（sealed、seal-refused:<码>、kernel-error、deadline、route-changed、user-cancel、parent-ended 等）                   |
| deadline_at                     | timestamp with time zone | (now() + '00:10:00'::interval) | false    |          |                                       | L1 加密:否 截止时间（创建后 10 分钟，硬性；即子会话凭据的到期时间）                                                                                  |
| l3_served_at                    | timestamp with time zone |                                | true     |          |                                       | L1 加密:否 首次交出 L3 的时间（数据平面写入，与 tool.called 同事务）                                                                           |
| ledger_epoch                    | text                     |                                | true     |          |                                       | L1 加密:否 首次交出 L3 时数据平面进程的纪元（128 位随机值的十六进制）                                                                               |
| unverifiable_at                 | timestamp with time zone |                                | true     |          |                                       | L1 加密:否 纪元不一致被标记为不可核验的时间                                                                                                |
| seal_mode                       | text                     |                                | true     |          |                                       | L1 加密:否 封装方式 A / B / B2 / C                                                                                             |
| replaced                        | integer                  |                                | true     |          |                                       | L1 加密:否 封装时替换的高敏值个数                                                                                                     |
| truncated                       | boolean                  |                                | true     |          |                                       | L1 加密:否 结果是否被截断                                                                                                         |
| rows                            | integer                  |                                | true     |          |                                       | L1 加密:否 方式 C 的行数                                                                                                        |
| created_at                      | timestamp with time zone | now()                          | false    |          |                                       | L1 加密:否 创建时间                                                                                                            |
| ended_at                        | timestamp with time zone |                                | true     |          |                                       | L1 加密:否 结束时间                                                                                                            |

## Constraints

| Name                                                  | Type        | Definition                                                                                                                                                                     |
| ----------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| executor_tasks_check                                  | CHECK       | CHECK (((l3_served_at IS NULL) = (ledger_epoch IS NULL)))                                                                                                                      |
| executor_tasks_end_reason_check                       | CHECK       | CHECK (((end_reason IS NULL) OR (end_reason ~ '^[a-z][a-z0-9:-]{1,63}$'::text)))                                                                                               |
| executor_tasks_ledger_epoch_check                     | CHECK       | CHECK (((ledger_epoch IS NULL) OR (ledger_epoch ~ '^[0-9a-f]{32}$'::text)))                                                                                                    |
| executor_tasks_model_check                            | CHECK       | CHECK ((model ~ '^[a-z0-9][a-z0-9._-]{1,63}$'::text))                                                                                                                          |
| executor_tasks_number_check                           | CHECK       | CHECK (((number >= 1) AND (number <= 20)))                                                                                                                                     |
| executor_tasks_replaced_check                         | CHECK       | CHECK (((replaced IS NULL) OR (replaced >= 0)))                                                                                                                                |
| executor_tasks_routing_check                          | CHECK       | CHECK ((routing = ANY (ARRAY['per-session'::text, 'shared'::text])))                                                                                                           |
| executor_tasks_rows_check                             | CHECK       | CHECK (((rows IS NULL) OR ((rows >= 0) AND (rows <= 50))))                                                                                                                     |
| executor_tasks_seal_mode_check                        | CHECK       | CHECK (((seal_mode IS NULL) OR (seal_mode = ANY (ARRAY['A'::text, 'B'::text, 'B2'::text, 'C'::text]))))                                                                        |
| executor_tasks_status_check                           | CHECK       | CHECK ((status = ANY (ARRAY['starting'::text, 'running'::text, 'sealing'::text, 'completed'::text, 'failed'::text, 'expired'::text, 'cancelled'::text, 'interrupted'::text]))) |
| executor_tasks_tools_check                            | CHECK       | CHECK (((tools IS NULL) OR ((cardinality(tools) >= 1) AND (cardinality(tools) <= 20))))                                                                                        |
| executor_tasks_tenant_id_child_session_id_fkey        | FOREIGN KEY | FOREIGN KEY (tenant_id, child_session_id) REFERENCES sessions(tenant_id, id)                                                                                                   |
| executor_tasks_tenant_id_parent_session_id_fkey       | FOREIGN KEY | FOREIGN KEY (tenant_id, parent_session_id) REFERENCES sessions(tenant_id, id)                                                                                                  |
| executor_tasks_pkey                                   | PRIMARY KEY | PRIMARY KEY (id)                                                                                                                                                               |
| executor_tasks_tenant_id_id_key                       | UNIQUE      | UNIQUE (tenant_id, id)                                                                                                                                                         |
| executor_tasks_tenant_id_child_session_id_key         | UNIQUE      | UNIQUE (tenant_id, child_session_id)                                                                                                                                           |
| executor_tasks_tenant_id_parent_session_id_number_key | UNIQUE      | UNIQUE (tenant_id, parent_session_id, number)                                                                                                                                  |

## Indexes

| Name                                                  | Definition                                                                                                                                                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| executor_tasks_pkey                                   | CREATE UNIQUE INDEX executor_tasks_pkey ON public.executor_tasks USING btree (id)                                                                                                               |
| executor_tasks_tenant_id_id_key                       | CREATE UNIQUE INDEX executor_tasks_tenant_id_id_key ON public.executor_tasks USING btree (tenant_id, id)                                                                                        |
| executor_tasks_tenant_id_child_session_id_key         | CREATE UNIQUE INDEX executor_tasks_tenant_id_child_session_id_key ON public.executor_tasks USING btree (tenant_id, child_session_id)                                                            |
| executor_tasks_tenant_id_parent_session_id_number_key | CREATE UNIQUE INDEX executor_tasks_tenant_id_parent_session_id_number_key ON public.executor_tasks USING btree (tenant_id, parent_session_id, number)                                           |
| executor_tasks_running_parent                         | CREATE INDEX executor_tasks_running_parent ON public.executor_tasks USING btree (tenant_id, parent_session_id) WHERE (status = ANY (ARRAY['starting'::text, 'running'::text, 'sealing'::text])) |
| executor_tasks_running_member                         | CREATE INDEX executor_tasks_running_member ON public.executor_tasks USING btree (tenant_id, member_id) WHERE (status = ANY (ARRAY['starting'::text, 'running'::text, 'sealing'::text]))         |
| executor_tasks_running_model                          | CREATE INDEX executor_tasks_running_model ON public.executor_tasks USING btree (tenant_id, model) WHERE (status = ANY (ARRAY['starting'::text, 'running'::text]))                               |
| executor_tasks_running_space                          | CREATE INDEX executor_tasks_running_space ON public.executor_tasks USING btree (tenant_id, space_id) WHERE (status = ANY (ARRAY['starting'::text, 'running'::text]))                            |
| executor_tasks_human_turn                             | CREATE INDEX executor_tasks_human_turn ON public.executor_tasks USING btree (tenant_id, parent_session_id, human_turn_id) WHERE (human_turn_id IS NOT NULL)                                     |
| executor_tasks_deadline                               | CREATE INDEX executor_tasks_deadline ON public.executor_tasks USING btree (deadline_at) WHERE (status = ANY (ARRAY['starting'::text, 'running'::text]))                                         |

## Relations

![er](public.executor_tasks.svg)

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
