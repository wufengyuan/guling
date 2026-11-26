-- 0053：server（guling_app）对 sessions.model 的列级 insert 权限（规格 054；0051 新增该列时没有授予，server 创建会话的
-- insert 语句带这一列，全部会话创建因 permission denied for table sessions 失败——测试服 2026-11-26 部署 5fed357 后发现，
-- 与 0042 同类）。不新增列；会话所用模型创建后不改，故不授予 update。
grant insert (model) on sessions to guling_app;
