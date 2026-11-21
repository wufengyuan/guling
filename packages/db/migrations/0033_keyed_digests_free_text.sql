-- 0033：规格 021 第一部分（步骤 4.3c）的审查修订——不带密钥的摘要改为租户 HMAC（任务 T024，协调者决定 1、4），
-- 外部自由文本列改标 L2（任务 T025，AC19 第三条）。只改注释与未决定的内核权限待办，不改表结构与其他数据。

-- ── T024：approvals.kernel_input_sha256 自本版本起存放租户 HMAC ────────────────────────────────
-- 列名与长度（32 字节）不变；core 在持久化边界对内核交来的冻结参数 SHA-256 做 TenantKeyring.hmac（intl 为 Transit
-- HMAC-SHA256，sm 为 HMAC-SM3），库中从不出现内核交来的原值。迁移前写入的待办存放的是原值：尚未决定的全部过期
-- （内核侧按超时拒绝），不做原值换算；已决定的行保留（审计链不可改写，残余风险 R158）。
comment on column approvals.kernel_input_sha256 is 'L1 加密:否 请求时冻结的工具参数（规范化 JSON）SHA-256 的租户 HMAC（域分隔 kernel-input:，intl HMAC-SHA256 / sm HMAC-SM3；规格 021 T024，0033 之前的行为不带密钥的 SHA-256）；与 kernel_tool_call_id 同为空或同非空';
update approvals set status = 'expired', decided_at = pg_catalog.now()
 where kind = 'kernel-permission' and status = 'pending';

-- ── T025：来自外部输入的自由文本不得为未经检测的 L1（AC19）──────────────────────────────────────
-- 两列改标 L2（进入 AC19 的明文 L2 例外清单，设计表 B），不加密：第三方插件报告的工具说明与输入模式由租户的审核流程读取，
-- 管理员填写的停用原因只在控制台显示；列加密不改变谁能读。
comment on column data_tools.observed is 'L2 加密:否 运行中观察到的名称、说明与输入模式（第三方文本，经回显检查与输入防护；规格 021 T025 改标 L2：外部自由文本）';
comment on column data_sources.disabled_reason is 'L2 加密:否 停用原因（管理员填写的自由文本；规格 021 T025 改标 L2）';
comment on column data_tools.observed_signature is 'L1 加密:否 观察到的工具签名（部署套件的杂凑：intl SHA-256，sm SM3；规格 021 表 A A7）';
