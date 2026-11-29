// Spec 056 P1: `kb_search`, the built-in tool through which an agent searches its own space's knowledge base. The tool bus
// decides the call (PEP: the session's purpose and instance caps give the allowed level) and then reads only the current
// versions of the space's active documents whose level is within that level; this module holds the port the data plane
// implements and the pure parts (levels, ranking, the cited result text). Synthetic data only.
import { sensitiveFindings } from '../workspace.ts';
import { likePattern, scoreChunk, searchTerms } from './chunking.ts';
import type { KbHitRecord, KbLevel } from './service.ts';

export const KB_SEARCH_TOOL = 'kb_search';
/** Hits returned to the agent (the console's trial shows more). */
export const KB_AGENT_TOP_HITS = 5;
/** Query length (characters). */
export const KB_QUERY_MAX = 200;
/** Candidates read before scoring. */
export const KB_AGENT_CANDIDATES = 200;
/** Characters of one passage handed to the agent (the tool result is bounded as a whole as well). */
export const KB_AGENT_EXCERPT = 280;

const ORDER: readonly KbLevel[] = ['L0', 'L1', 'L2'];

/**
 * Read port of the data plane (packages/db `PgKbAgentSearch`, column grants of migration 0065): chunks of the current
 * version of the space's active documents whose level is one of `levels` and whose text matches any `ILIKE` pattern.
 * Tenant and space always come from the caller's verified credential context, never from the model.
 */
export interface KbAgentSearchPort {
  candidates(tenantId: string, spaceId: string, patterns: readonly string[], levels: readonly KbLevel[], limit: number): Promise<KbHitRecord[]>;
}

/** Knowledge levels at or below `allowed` (a data level L0–L3; anything unknown yields none — fail closed). */
export function kbLevelsUpTo(allowed: string): KbLevel[] {
  const rank = ['L0', 'L1', 'L2', 'L3'].indexOf(allowed);
  return rank < 0 ? [] : ORDER.filter((_, i) => i <= rank);
}

/** The query's search terms, or undefined when the query is not acceptable (empty, too long, not a string). */
export function kbQueryTerms(query: unknown): { terms: string[]; patterns: string[] } | undefined {
  if (typeof query !== 'string' || query.trim() === '' || query.length > KB_QUERY_MAX) return undefined;
  const terms = searchTerms(query);
  return terms.length === 0 ? undefined : { terms, patterns: terms.map(likePattern) };
}

/**
 * Candidates within `levels` ranked by score (ties: title, then paragraph number); at most `top`. A passage (text, title
 * or heading) that matches the sensitive-identifier rules is dropped — intake refuses such text, this is the second line
 * for anything that reached the table another way or before a rule existed.
 */
export function rankKbHits(candidates: readonly KbHitRecord[], terms: readonly string[], levels: readonly KbLevel[], top = KB_AGENT_TOP_HITS): (KbHitRecord & { score: number })[] {
  return candidates
    .filter((c) => levels.includes(c.level))
    .filter((c) => sensitiveFindings(c.text).length === 0 && sensitiveFindings(c.title).length === 0 && (c.heading === null || sensitiveFindings(c.heading).length === 0))
    .map((c) => ({ ...c, score: scoreChunk(c.text, terms) }))
    .filter((c) => c.score > 0)
    .toSorted((a, b) => b.score - a.score || a.title.localeCompare(b.title, 'zh') || a.seq - b.seq)
    .slice(0, top);
}

/** "《标题》第 n 版 · 第 m 段 · 所在标题" — the provenance an answer cites. */
export const kbCitation = (h: Pick<KbHitRecord, 'title' | 'version' | 'seq' | 'heading'>): string =>
  `《${h.title}》第 ${h.version} 版 · 第 ${h.seq} 段${h.heading === null || h.heading === '' ? '' : ` · ${h.heading}`}`;

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The tool result text: numbered passages with their citation, then how to cite. */
export function kbResultText(hits: readonly (KbHitRecord & { score: number })[], maxLevel: KbLevel | undefined): string {
  if (hits.length === 0) return `本空间知识库（当前版本${maxLevel === undefined ? '' : `，级别不高于 ${maxLevel}`}）没有找到相关内容。`;
  const parts = hits.map((h, i) => {
    const text = oneLine(h.text);
    return `[${i + 1}] ${kbCitation(h)}\n${text.length > KB_AGENT_EXCERPT ? `${text.slice(0, KB_AGENT_EXCERPT - 1)}…` : text}`;
  });
  return `本空间知识库检索到 ${hits.length} 段（只含当前版本${maxLevel === undefined ? '' : `，级别不高于 ${maxLevel}`}）：\n\n${parts.join('\n\n')}\n\n引用时请注明出处编号与文档，例如"[1]${kbCitation(hits[0]!)}"。`;
}
