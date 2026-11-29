-- 0062：按模型的回复上限（2026-11-29，原型期，规格 054 注记）。f8aa08a 给所有目录模型统一回复上限 32768；部分后端只允许更少
-- （DeepSeek 类端点只允许 8 K 输出，超出时上游 400）。管理员在"设置 › 模型"中为租户提供商与平台行添加的模型设置回复上限，
-- 成员为自己的提供商设置；空值 / 未列出时按模型名族的缺省（如 claude-haiku-4-5 为 64000、deepseek-chat 为 8192、未知为 8192）。
-- 内核配置（profile）的模型条目带此上限，模型网关在转发前再把 max_tokens / max_completion_tokens 收紧到它（安全网）。
-- 只加列：两张表已启用并强制 RLS（0007 / 0054 的 tenant_isolation 策略不变），已有表级授权（guling_app 读写、guling_gateway 只读）
-- 覆盖新列；数据平面（guling_dataplane）在 model_catalog 上只有列级授权（0039），不含本列。

alter table model_catalog
  add column max_output_tokens integer check (max_output_tokens between 256 and 1048576);
comment on column model_catalog.max_output_tokens is 'L1 加密:否 回复上限（token；空值为按模型名族的缺省；2026-11-29）';

alter table member_model_providers
  add column model_max_output_tokens jsonb not null default '{}'::jsonb check (jsonb_typeof(model_max_output_tokens) = 'object');
comment on column member_model_providers.model_max_output_tokens is 'L1 加密:否 各后端模型的回复上限（{"<后端模型名>": token 数}；未列出的按模型名族的缺省；2026-11-29）';
