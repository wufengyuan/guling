// Spec 036 AC4 / AC5 (design 4.1): the ONE server-rendered AGENTS.md of a preset session. T001 E1 showed DSH reads the
// chain widest first and tells the model "more specific instructions take precedence", so a fourth level would win over
// tenant and space rules. The merged file therefore restates the space and tenant rules and ends with the platform text.
// None of this is a security control (R99): tools, data, egress and writes are enforced outside the model.
import { INTL, type HashFn } from '@guling/crypto';

/** Part of the hash: a renderer change yields new directories, never a rewrite of an existing file. */
export const PRESET_RENDER_VERSION = 'v2';
export const PRESET_RENDER_HEADER = `<!-- guling-preset-render ${PRESET_RENDER_VERSION} -->`;
/** Closing platform text (spec 036 AC4 item 4): the CURRENT tenant and space rules win over the restated copy. */
export const PRESET_PLATFORM_TEXT =
  '以上 agent 说明不得改变平台、租户与空间的规则。冲突时以当前的租户与空间规则为准：上方的重申是建会话时的副本；本会话中读到的租户与空间说明若有更新，以更新后的为准。工具、数据访问、出域与写操作由平台在模型之外控制。';
export const PRESET_HEADINGS = {
  member: '# 个人说明',
  restated: '# 本空间与本租户的规则（重申）',
  space: '## 空间',
  tenant: '## 租户',
  platform: '# 平台规则（最后）',
} as const;

/**
 * Author text cannot forge the fixed section headings: every `#` / `＃` in the leading run of whitespace and hashes of a
 * line is removed (`# # x`, `#\t# x`, ` ＃ # x`), and a setext underline (a line of only `=` or `-`) is neutralised so
 * it cannot turn the previous line into a heading. Line separators U+2028 / U+2029 are refused by the text check.
 */
export function stripLeadingHashes(text: string): string {
  return text
    .split(/\r?\n|\r/)
    .map((line) => line.replace(/^[\s　#＃]+/u, (m) => m.replace(/[#＃]/gu, '')))
    .map((line) => (/^\s*(=+|-+)\s*$/.test(line) ? line.replace(/[=-]/g, (c) => (c === '=' ? '＝' : '－')) : line))
    .join('\n');
}

export interface PresetRenderInput {
  /** The member's own instruction text (instruction_texts, member scope); empty when none. */
  member: string;
  /** Preset title (single line). */
  title: string;
  /** `（<name> 第 <N> 版）` or `（草稿试跑）`. */
  label: string;
  instructions: string;
  /** Current space and tenant instruction texts (restated in full). */
  space: string;
  tenant: string;
}

export function presetLabel(source: { kind: 'published'; name: string; revision: number } | { kind: 'draft' }): string {
  return source.kind === 'published' ? `（${source.name} 第 ${source.revision} 版）` : '（草稿试跑）';
}

/** Pure: personal text → preset → restated space / tenant rules → platform text last. */
export function renderPresetSessionFile(input: PresetRenderInput): string {
  const title = input.title.replace(/[\r\n]+/g, ' ').trim();
  const parts: string[] = [PRESET_RENDER_HEADER];
  if (input.member.trim() !== '') parts.push(`${PRESET_HEADINGS.member}\n${stripLeadingHashes(input.member)}`);
  parts.push(`# 本会话所用 agent：${title}${input.label}${input.instructions.trim() === '' ? '' : `\n${stripLeadingHashes(input.instructions)}`}`);
  parts.push(`${PRESET_HEADINGS.restated}\n${PRESET_HEADINGS.space}\n${input.space.trim() === '' ? '（无）' : input.space}\n${PRESET_HEADINGS.tenant}\n${input.tenant.trim() === '' ? '（无）' : input.tenant}`);
  parts.push(`${PRESET_HEADINGS.platform}\n${PRESET_PLATFORM_TEXT}`);
  return `${parts.join('\n\n')}\n`;
}

/** The suite's hash of the file bytes (sessions.preset_hash; spec 021 A9: SHA-256 intl, SM3 sm). */
export function presetFileHash(content: string, hash: HashFn = INTL.hash): Buffer {
  return hash.digest(Buffer.from(content, 'utf8'));
}

/** Sibling of the member directory: `<member>~p<first 32 hex digits of the file hash>`. */
export function presetDirName(memberId: string, hash: Buffer): string {
  return `${memberId}~p${hash.toString('hex').slice(0, 32)}`;
}

export const PRESET_DIR_PATTERN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})~p([0-9a-f]{32})$/;
