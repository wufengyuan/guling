// Spec 056 package C (module 10): the "## 记忆" section of an AGENTS.md level. Confirmed memory items of a scope are
// appended after that scope's instruction text when a session's workspace is prepared. The section reaches model context
// that may leave the domain, so every item is L1 only: re-checked here at render time with the same identifier rules as
// the instruction texts (a rule tightened since the item was written refuses the session; nothing is dropped silently).
import { startsWithReservedMacDomain } from '../envelope/ports.ts';

export type MemoryScope = 'tenant' | 'space' | 'member';

/** Read port of the renderer: the confirmed items of one scope, in a stable order (confirmation time, then id). */
export interface MemoryReader {
  confirmedContents(tenantId: string, scope: MemoryScope, scopeId: string): Promise<string[]>;
}

export const MEMORY_HEADING = '## 记忆';
/** Characters per item (code points; the database checks the same limit). */
export const MAX_MEMORY_CHARS = 500;
/** Confirmed items per scope (create / confirm refuse beyond it). */
export const MAX_CONFIRMED_PER_SCOPE = 20;
/** Bytes of one rendered section (create / confirm refuse beyond it; at render time the session is refused). */
export const MAX_MEMORY_SECTION_BYTES = 8192;

// Control characters (newlines included: one item is one line) and invisible format characters (zero-width, bidi
// overrides) never belong in an item: they could hide text from the reviewer that the model still reads.
const FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}]/u;

/**
 * Why a stored or submitted item may not be rendered (Chinese, safe to show), or undefined when it may. Identifier
 * findings are returned separately so callers can name them.
 */
export function memoryContentProblem(content: string): string | undefined {
  const chars = [...content].length;
  if (content.trim() === '' || chars > MAX_MEMORY_CHARS) return `记忆内容须为 1–${MAX_MEMORY_CHARS} 字`;
  if (FORBIDDEN_CHARS.test(content)) return '记忆内容只能是一行文字，不能包含控制字符或不可见字符';
  if (startsWithReservedMacDomain(content)) return '记忆内容不能以保留的审计前缀开头';
  return undefined;
}

/** The section for a scope's confirmed items ('' when there are none). Throws nothing: callers check every item first. */
export function renderMemorySection(items: readonly string[]): string {
  if (items.length === 0) return '';
  return `${MEMORY_HEADING}\n\n${items.map((i) => `- ${i}`).join('\n')}\n`;
}

/** The instruction text with the memory section after it; the text is returned unchanged when there is no section. */
export function appendMemorySection(text: string, section: string): string {
  if (section === '') return text;
  return text.trim() === '' ? section : `${text.replace(/\s+$/, '')}\n\n${section}`;
}

/**
 * Checks one scope's confirmed items for rendering and returns the section. Refusals are `{ reason }` (the caller turns
 * them into its own error so the message names the scope); identifier findings (`detect`: workspace.ts
 * `sensitiveFindings`, passed in to keep this module free of a cycle) are listed.
 */
export function checkedMemorySection(items: readonly string[], detect: (text: string) => string[]): { section: string } | { reason: string; findings: string[] } {
  for (const item of items) {
    const problem = memoryContentProblem(item);
    if (problem !== undefined) return { reason: problem, findings: [] };
    const findings = detect(item);
    if (findings.length > 0) return { reason: 'sensitive', findings };
  }
  if (items.length > MAX_CONFIRMED_PER_SCOPE) return { reason: `已确认的记忆超过 ${MAX_CONFIRMED_PER_SCOPE} 条`, findings: [] };
  const section = renderMemorySection(items);
  if (Buffer.byteLength(section, 'utf8') > MAX_MEMORY_SECTION_BYTES) return { reason: '记忆总长超过上限', findings: [] };
  // Security review M1: the rules ignore separators inside digit runs, so digits split across two items join up in the
  // rendered section — the whole section is checked too.
  const joined = detect(section);
  if (joined.length > 0) return { reason: 'sensitive', findings: joined };
  return { section };
}
