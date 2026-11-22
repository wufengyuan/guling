-- 0040：准备记录的失败码允许 kernel-package-row（规格 050 实施偏离：设计"数据改动"写"无 SQL 迁移"，但流水线以该码结束
-- 准备记录时违反 0027 的检查约束，记录停在 preparing；全栈验证 2026-11-22 发现）。只放宽检查约束，不新增列。
alter table profile_preparations drop constraint profile_preparations_failure_code_check;
alter table profile_preparations add constraint profile_preparations_failure_code_check check (failure_code in ('prepare-failed', 'verify-failed',
  'verify-timeout', 'row-mismatch', 'build-not-approved', 'not-traceable', 'reference-missing', 'timeout', 'workspace-op-failed',
  'quarantine-fallback-failed', 'mount-type-mismatch', 'plugin-set-unavailable', 'host-error', 'build-failed', 'build-closure-unverifiable',
  'authoring-build-unsupported', 'draft-row-rejected', 'kernel-package-row'));
