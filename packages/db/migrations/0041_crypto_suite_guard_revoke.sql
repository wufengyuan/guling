-- 0041：0032 的触发器函数 platform_crypto_suite_guard() 未收回 PUBLIC 的执行权（规格 021 第一部分全栈验证 2026-11-22 发现；
-- 平台函数一律不对 public 授予执行权，规格 041 的门禁用例）。触发器照常以表属主身份执行，不需要任何角色的执行权。
revoke execute on function platform_crypto_suite_guard() from public;
