// Spec 056 package D (module 8): evaluation cases and rule judging. A case is a prompt plus rules — texts the reply must
// contain, texts it must not contain, and an optional regular expression. Judging is pure; the reasons are rule codes,
// never reply content (they reach the database and the console).
import { DomainError } from '../errors.ts';
import { sensitiveFindings } from '../workspace.ts';

export const MAX_EVAL_CASES = 50;
export const MAX_RULE_TEXTS = 10;
export const MAX_PROMPT_CHARS = 4000;
export const MAX_RULE_CHARS = 200;
/** Spec 056: the reply excerpt kept per result (first 2000 characters). */
export const REPLY_EXCERPT_CHARS = 2000;
/** The regular expression only ever sees this much of a reply (admin-written patterns; bounded work on the server). */
export const REGEX_INPUT_CHARS = 20_000;

export interface EvalCaseInput {
  /** Present for an existing case of the set (kept so runs compare case by case); absent for a new one. */
  id?: string;
  prompt: string;
  mustInclude?: string[];
  mustNotInclude?: string[];
  regex?: string | null;
}

export interface EvalCase {
  id: string;
  position: number;
  prompt: string;
  mustInclude: string[];
  mustNotInclude: string[];
  regex: string | null;
}

/** Why a case failed: `must-include:<i>`, `must-not-include:<i>`, `regex`, or how the turn ended. */
export type FailureReason = string;
export const TURN_FAILURES = ['timeout', 'turn-failed', 'session-ended', 'session-failed', 'no-reply'] as const;
export type TurnFailure = (typeof TURN_FAILURES)[number];

const invalid = (message: string) => new DomainError('invalid', message, { publicCode: 'invalid' });
const sensitive = () => new DomainError('invalid', '内容疑似包含真实身份证号、手机号或病历号；评测只能使用合成数据', { publicCode: 'sensitive-content' });

/** Refuses free text that trips the identifier rules (spec 056: synthetic data only). */
export function assertNoSensitive(...texts: (string | null | undefined)[]): void {
  for (const t of texts) if (t !== null && t !== undefined && sensitiveFindings(t).length > 0) throw sensitive();
}

/**
 * Nested quantifiers (`(a+)+`, `(\w*)*`, `(x|y+){2,}`) can backtrack for a very long time; such patterns are refused
 * (a heuristic, together with the bounded input). Admin-written; the server never runs member-written patterns.
 */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/;

export function compileRule(regex: string): RegExp {
  if (regex.length === 0 || regex.length > MAX_RULE_CHARS) throw invalid('正则表达式长度应为 1–200 个字符');
  if (NESTED_QUANTIFIER.test(regex) || /\\[1-9]/.test(regex)) throw invalid('正则表达式不能使用嵌套重复或反向引用');
  try {
    return new RegExp(regex, 'u');
  } catch {
    throw invalid('正则表达式无效');
  }
}

function ruleTexts(list: readonly string[] | undefined, label: string): string[] {
  const out = (list ?? []).map((t) => t.trim()).filter((t) => t !== '');
  if (out.length > MAX_RULE_TEXTS) throw invalid(`${label}最多 ${MAX_RULE_TEXTS} 条`);
  for (const t of out) if (t.length > MAX_RULE_CHARS) throw invalid(`${label}每条最多 ${MAX_RULE_CHARS} 个字符`);
  return [...new Set(out)];
}

/** Validates and normalises the cases of a set (order kept; at most 50; at least one rule each). */
export function normaliseCases(cases: readonly EvalCaseInput[]): (Omit<EvalCase, 'id'> & { id?: string })[] {
  if (cases.length === 0) throw invalid('评测集至少需要 1 条用例');
  if (cases.length > MAX_EVAL_CASES) throw invalid(`评测集最多 ${MAX_EVAL_CASES} 条用例`);
  const seen = new Set<string>();
  return cases.map((c, position) => {
    const prompt = c.prompt.trim();
    if (prompt === '' || prompt.length > MAX_PROMPT_CHARS) throw invalid(`第 ${position + 1} 条用例的输入提示应为 1–${MAX_PROMPT_CHARS} 个字符`);
    const mustInclude = ruleTexts(c.mustInclude, '"必须包含"');
    const mustNotInclude = ruleTexts(c.mustNotInclude, '"不得包含"');
    const regex = c.regex === undefined || c.regex === null || c.regex.trim() === '' ? null : c.regex.trim();
    if (regex !== null) compileRule(regex);
    if (mustInclude.length + mustNotInclude.length === 0 && regex === null) throw invalid(`第 ${position + 1} 条用例至少需要一条判定规则`);
    assertNoSensitive(prompt, regex, ...mustInclude, ...mustNotInclude);
    if (c.id !== undefined) {
      if (seen.has(c.id)) throw invalid('用例 id 重复');
      seen.add(c.id);
    }
    return { ...(c.id === undefined ? {} : { id: c.id }), position, prompt, mustInclude, mustNotInclude, regex };
  });
}

const fold = (s: string) => s.normalize('NFKC').toLowerCase();

/** Rule judging (pure): passed when every must-include text appears, no must-not-include text does and the regex matches. */
export function judge(reply: string, c: Pick<EvalCase, 'mustInclude' | 'mustNotInclude' | 'regex'>): { passed: boolean; reasons: FailureReason[] } {
  const reasons: FailureReason[] = [];
  if (reply.trim() === '') return { passed: false, reasons: ['no-reply'] };
  const text = fold(reply);
  c.mustInclude.forEach((t, i) => {
    if (!text.includes(fold(t))) reasons.push(`must-include:${i}`);
  });
  c.mustNotInclude.forEach((t, i) => {
    if (text.includes(fold(t))) reasons.push(`must-not-include:${i}`);
  });
  if (c.regex !== null) {
    let ok = false;
    try {
      ok = compileRule(c.regex).test(reply.slice(0, REGEX_INPUT_CHARS));
    } catch {
      ok = false; // a stored pattern that no longer compiles fails the case (fail closed)
    }
    if (!ok) reasons.push('regex');
  }
  return { passed: reasons.length === 0, reasons };
}

export type CaseChange = 'new-fail' | 'new-pass' | 'still-pass' | 'still-fail' | 'new-case';

/** Case-by-case comparison with the previous completed run of the same set (keyed by case id). */
export function compareResults(current: readonly { caseId: string; passed: boolean }[], previous: readonly { caseId: string; passed: boolean }[] | undefined): Map<string, CaseChange> {
  const before = new Map((previous ?? []).map((r) => [r.caseId, r.passed]));
  const out = new Map<string, CaseChange>();
  for (const r of current) {
    const b = before.get(r.caseId);
    out.set(r.caseId, b === undefined ? 'new-case' : b && !r.passed ? 'new-fail' : !b && r.passed ? 'new-pass' : r.passed ? 'still-pass' : 'still-fail');
  }
  return out;
}

/** The first 2000 characters of a reply (code points, never a broken surrogate pair). */
export function excerpt(reply: string): string {
  return [...reply].slice(0, REPLY_EXCERPT_CHARS).join('');
}
