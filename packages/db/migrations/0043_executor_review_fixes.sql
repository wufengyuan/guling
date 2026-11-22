-- 0043：规格 024（步骤 4.10a）安全审查修订。
-- 1. L6：server 对 executor_tasks 的 insert 改为列级（只能写创建时的列；数据平面的三列 l3_served_at / ledger_epoch /
--    unverifiable_at、状态列与封装统计列都不能在 insert 时写入，status 取缺省 starting、deadline_at 取缺省）。
--    另：0039 中"guling_app 已有表级 insert（0003）"一句不正确——0018 起 sessions 的 insert 为列级，parent_session_id 的
--    insert 权限由 0042 补上；0039 已按校验和锁定，不再改动，以本说明为准。
-- 2. M3：sessions.l3_wrapped_at——父会话收到过方式 B（整体包在 L3 标记中）的执行者结果的时间。此后父会话路由中任一模型
--    变为可能出域时，server 结束该会话（"路由锁"），不依赖内核与网关。
-- 3. M1：共享实例会话也写回合标记（turn_id / turn_started_at / turn_origin），auth_tool_context 因而对它们返回回合来源；
--    只用既有列，无 DDL。
-- 新列不含 L3，不在规格 020 的加密列清单中。

revoke insert on executor_tasks from guling_app;
grant insert (id, tenant_id, parent_session_id, child_session_id, number, member_id, space_id, routing, model, in_domain_at_start, parent_route_in_domain_at_start, tools, human_turn_id) on executor_tasks to guling_app;

alter table sessions add column l3_wrapped_at timestamptz;
comment on column sessions.l3_wrapped_at is 'L1 加密:否 首次收到方式 B（包在 L3 标记中）的执行者结果的时间（规格 024 安全审查 M3：此后路由含可能出域模型即结束会话）';
grant update (l3_wrapped_at) on sessions to guling_app;
grant select (l3_wrapped_at) on sessions to guling_dataplane;
create index sessions_l3_wrapped on sessions (tenant_id, space_id) where l3_wrapped_at is not null and status in ('starting', 'active');
