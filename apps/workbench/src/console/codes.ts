// Spec 045 design 4: error and reason codes to Chinese, in one place. Unknown codes show the raw code with "未知原因".

export const STATE_TEXT: Record<string, string> = {
  checking: '入库检查中', 'needs-decision': '待平台决定', rejected: '已拒绝', 'pending-review': '待审核', returned: '已退回', published: '已发布', withdrawn: '已撤回', revoked: '已安全撤回',
};
export const REJECT_TEXT: Record<string, string> = {
  'root-mismatch': '根包与条目不符', 'unsafe-path': '归档含不安全路径', 'non-registry-spec': '依赖不是注册表版本', 'name-version-conflict': '与已有包版本冲突',
  'sensitive-root': '根包含敏感数据', 'sensitive-unexemptable': '敏感数据命中不可豁免', 'sensitive-registered-format': '命中登记的标识格式（不可豁免）', vulnerable: '存在未处理的高危漏洞',
  'build-closure-unverifiable': '有构建脚本但依赖不全在公共注册表中', 'decision-unverifiable': '包决定无法核对', 'vulndb-unavailable': '漏洞库不可用或过旧（可重试）',
  'intake-timeout': '入库检查超时（可重试）', 'intake-crash': '入库检查失败（可重试）', 'reference-failed': '参考准备失败（可重试）', 'intake-unavailable': '入库服务不可用（可重试）',
  'row-collides-base': '插件行与内核基础行冲突', 'readme-too-large': '说明文件过大', 'too-many-findings': '敏感命中过多',
  // Spec 050: plugin rows may load only the kernel packages the kernel version allows (or the plugin's own code).
  'kernel-package-row': '插件行加载了不允许的包（内核包，或不属于本插件的包）',
};
export const ORIGIN_TEXT: Record<string, string> = { upload: '上传', authoring: '对话创作', import: '平台导入', promotion: '晋升' };
export const INSTALL_STATE_TEXT: Record<string, string> = {
  active: '可用', withdrawn: '已撤回（已有安装照常生效）', revoked: '已安全撤回（不生效）', blocked: '在本单位被冲突阻断（不生效）', 'not-opened': '平台条目已关闭开放，安装不生效', suspended: '暂停安装（已有安装照常生效）',
};
export const DECISION_KIND_TEXT: Record<string, string> = { 'build-approval': '构建批准', 'sensitive-exemption': '敏感数据豁免', 'vuln-acceptance': '漏洞接受' };
export const DECISION_STATUS_TEXT: Record<string, string> = { effective: '生效', 'awaiting-confirmation': '待第二确认', lapsed: '已过期', revoked: '已撤销' };
export const SANDBOX_TEXT: Record<string, string> = { none: '未启动', installing: '安装中', starting: '启动中', ready: '就绪', exited: '已退出', draining: '排空中', stopped: '已停止', disabled: '已停用' };
export const SOURCE_DISABLED_TEXT: Record<string, string> = {
  'always-denied': '地址属于始终拒绝的网段', 'outside-allowlist': '不在允许清单内', 'resolve-failed': '无法解析', mixed: '解析结果部分不在允许范围内', 'allowlist-removed': '允许清单条目已删除',
};
export const RUNTIME_DISABLED_TEXT: Record<string, string> = { 'crash-loop': '反复崩溃', 'credential-leak': '凭据曾被回显，须轮换', revoked: '版本已撤回', 'source-disabled': '数据源已停用' };
export const ALLOWLIST_RULE_TEXT: Record<string, string> = {
  'cidr-invalid': 'CIDR 格式不正确', 'cidr-too-wide': '网段过大', 'always-denied': '与始终拒绝的网段重叠', 'ports-invalid': '端口不正确', 'host-suffix-invalid': '主机名后缀不正确',
};

/** Text of a code from one of the tables above; unknown codes keep the raw code. */
export function codeText(table: Record<string, string>, code: string | null | undefined): string {
  if (code === null || code === undefined || code === '') return '—';
  return table[code] ?? `${code}（未知原因）`;
}
