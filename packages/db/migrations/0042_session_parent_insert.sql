-- 0042：server（guling_app）对 sessions.parent_session_id 的列级 insert 权限（规格 024；0039 新增该列时只授予了数据平面的
-- select，server 创建会话的 insert 语句带这一列，全部会话创建因 permission denied 失败；全栈验证 2026-11-23 发现）。
-- 不新增列；该列在创建后不可改（0039 的触发器 sessions_child_matches_parent），故不授予 update。
grant insert (parent_session_id) on sessions to guling_app;
