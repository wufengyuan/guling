// Spec 043 (AC1, AC6, AC9–AC11, AC13): the workbench's authoring calls (same-origin `/api/authoring/*` only). Types come
// from the generated `authoring.yaml` contract.
import type { AuthoringComponents, AuthoringOperations, InternalComponents } from '@guling/contracts';
import { request, requestBinary } from './client.ts';

type S = AuthoringComponents['schemas'];
export type AuthoringSession = S['AuthoringSession'];
export type Draft = S['Draft'];
export type TrialItem = S['TrialItem'];
export type Submission = S['Submission'];
export type Finding = S['Finding'];
export type TrialSet = AuthoringOperations['getAuthoringTrials']['responses']['200']['content']['application/json'];
export type PluginDirs = AuthoringOperations['listAuthoringPluginDirs']['responses']['200']['content']['application/json'];
export type ReviewerCandidates = AuthoringOperations['listAuthoringReviewerCandidates']['responses']['200']['content']['application/json'];
export type SubmissionList = AuthoringOperations['listAuthoringSubmissions']['responses']['200']['content']['application/json'];
export type ForkResult = AuthoringOperations['forkInstalledPlugin']['responses']['201']['content']['application/json'];
export type VersionMeta = InternalComponents['schemas']['MarketVersionMeta'];
export type SubmitInput = { sessionId: string; path: string; entry: { title: string; description: string; categories?: string[]; labels?: string[] }; reviewer: string };

const enc = encodeURIComponent;

/** The server's `npm pack` file name from Content-Disposition, accepted only when it is a plain `.tgz` name. */
export function tgzFileName(disposition: string | null): string {
  const m = /filename="?([^";]+)"?/i.exec(disposition ?? '');
  const name = m?.[1]?.trim() ?? '';
  return /^[A-Za-z0-9._~-]{1,214}\.tgz$/.test(name) ? name : 'plugin.tgz';
}

async function downloadPackage(path: string): Promise<string> {
  const { blob, headers } = await requestBinary(path);
  const fileName = tgzFileName(headers.get('content-disposition'));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return fileName;
}

export const authoring = {
  createSession: (spaceId: string) => request<AuthoringSession>('POST', '/api/authoring/sessions', { spaceId }),
  /** Spec 053: "修改此插件" — the installed version (of the personal session's instance) as a draft in a new authoring session. */
  fork: (body: { sessionId: string; packageName: string }) => request<ForkResult>('POST', '/api/authoring/forks', body),
  pluginDirs: (sessionId: string) => request<PluginDirs>('GET', `/api/authoring/sessions/${enc(sessionId)}/plugin-dirs`),
  trials: (sessionId: string) => request<TrialSet>('GET', `/api/authoring/sessions/${enc(sessionId)}/trials`),
  requestTrial: (sessionId: string, body: { path: string; requestId?: string }) => request<Draft>('POST', `/api/authoring/sessions/${enc(sessionId)}/trials`, body),
  reset: (sessionId: string) => request<unknown>('POST', `/api/authoring/sessions/${enc(sessionId)}/reset`, { confirm: true }),
  draft: (draftId: string) => request<Draft>('GET', `/api/authoring/drafts/${enc(draftId)}`),
  discardDraft: (draftId: string) => request<void>('DELETE', `/api/authoring/drafts/${enc(draftId)}`),
  /** "导出插件包": the draft's npm package (`.tgz`, unchanged) as a file download. */
  exportDraftPackage: (draftId: string) => downloadPackage(`/api/authoring/drafts/${enc(draftId)}/package`),
  /** "导出插件包" of the caller's own submitted version. */
  exportSubmissionPackage: (versionId: string) => downloadPackage(`/api/authoring/submissions/${enc(versionId)}/package`),
  reviewerCandidates: (spaceId: string) => request<ReviewerCandidates>('GET', `/api/authoring/reviewer-candidates?spaceId=${enc(spaceId)}`),
  submissions: () => request<SubmissionList>('GET', '/api/authoring/submissions'),
  submit: (body: SubmitInput) => request<Draft>('POST', '/api/authoring/submissions', body),
  reviewTrial: (body: { spaceId: string; versionId: string }) => request<TrialItem>('POST', '/api/authoring/review-trials', body),
  removeReviewTrial: (trialId: string) => request<void>('DELETE', `/api/authoring/review-trials/${enc(trialId)}`),
  /** "待我审核" (AC13): the spec 041 metadata rows of pending-review versions, filtered to the caller as reviewer. */
  pendingReviews: async (memberId: string): Promise<VersionMeta[]> => (await request<VersionMeta[]>('GET', '/api/admin/market/versions?state=pending-review')).filter((v) => v.reviewerId === memberId && !v.fallbackReview),
};

/** Draft and submission reason codes shown to the author (Chinese; unknown codes are shown as they are). */
export const DRAFT_CODES: Record<string, string> = {
  'pack-path-invalid': '路径无效或其中一段是链接',
  'pack-special-file': '目录中有符号链接、硬链接或特殊文件',
  'pack-forbidden-file': '目录中有凭据、数据、文档或压缩文件',
  'pack-files-unsupported': 'package.json 的 files 字段含通配符',
  'pack-too-large': '插件超过大小或文件数上限',
  'pack-dependency-unavailable': '依赖不在内部包源中',
  'pack-peer-unsatisfied': '对等依赖未满足',
  'pack-manifest-invalid': 'package.json 无效',
  'pack-interrupted': '打包被中断，请重新试用',
  'pack-timeout': '打包超时',
  'pack-failed': '打包失败（打包服务暂不可用或插件目录无法读取），请稍后重试',
  'pack-dir-missing': '草稿目录不存在（可能在实例重建时被移走）',
  'pack-instance-unavailable': '创作实例没有在运行（可能在重新部署后重建），请在创作会话中继续对话或新开创作会话后再试',
  'pack-untraceable': '依赖无法追溯到内部包源',
  'sensitive-root': '插件中发现疑似敏感信息',
  'icon-sensitive': '图标的文字或属性值像手机号、身份证号等标识',
  'readme-sensitive': 'README 中有像手机号、身份证号等标识的内容',
  'skill-text-sensitive': 'skill 名称或描述中有像标识的内容',
  'intake-report-invalid': '入库检查报告未通过复核',
  'sensitive-registered-format': '发现登记格式的标识',
  'sensitive-dependency-unverifiable': '依赖中的敏感信息命中无法核实',
  'draft-install-script': '插件或依赖含安装脚本（创作实例不执行构建）',
  'draft-name-collision': '包名与已有组合包或已安装插件冲突',
  'draft-name-reserved': '包名与平台插件或基础组合包相同',
  'submission-quota': '未决的提交过多，请等待审核后再提交',
  'entry-owned-by-other': '同名条目属于其他成员',
  'version-exists': '该版本已提交过',
  'text-sensitive': '条目文本含敏感信息',
  // Spec 050: a draft (or a dependency) carries a package of the kernel's own scope, or its rows load one.
  'kernel-package-row': '插件行加载了不允许的包（内核包，或不属于本插件的包）',
};
export const codeText = (c: string) => DRAFT_CODES[c] ?? c;
