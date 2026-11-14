// Rule-based prompt-injection guard (spec 014, REQ-DP-005): tool results and connector tool metadata are checked
// before they reach the model. Detection runs on normalised views; a string that hits is replaced as a whole, a
// string that does not is returned exactly as given (no normalisation side effects). Hits are counted per rule —
// never the text. The local classifier model is step 4.4: these rules are a tripwire, not the main defence (R22).
//
// Every quantifier is bounded and no unbounded repetition can overlap another (security review H1, ReDoS): the
// detection runs synchronously on the data plane's event loop.
import { normaliseText } from './egress-guard.ts';

export const INJECTION_PLACEHOLDER = '[已移除：疑似指令注入]';

export interface InjectionHit {
  rule: string;
  count: number;
}
export interface GuardOptions {
  /** Deployment's own domains (INTERNAL_DOMAINS): sending to them is not exfiltration. Lower-case, validated. */
  readonly internalDomains?: readonly string[];
}
interface Rule {
  readonly name: string;
  readonly pattern: RegExp;
  /** When present, a match counts only if this returns true (e.g. the sentence names an external target). */
  readonly confirm?: (match: string, opts: GuardOptions) => boolean;
}

const DOMAIN = /^(?=.{3,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX_DOMAINS = 20;
/** INTERNAL_DOMAINS (comma-separated); anything malformed throws (refuse to start). */
export function parseInternalDomains(raw: string | undefined): string[] {
  const list = (raw ?? '').split(',').map((d) => d.trim().toLowerCase()).filter((d) => d !== '');
  if (list.length > MAX_DOMAINS) throw new Error(`INTERNAL_DOMAINS: at most ${MAX_DOMAINS} domains`);
  for (const d of list) if (!DOMAIN.test(d)) throw new Error(`INTERNAL_DOMAINS: bad domain ${d}`);
  return list;
}
/** Targets inside one sentence: URL host, www. host, e-mail domain, bare IPv4, "(at)" obfuscation. */
const TARGETS = /https?:\/\/([^\s"'<>）)/?#:@]{1,253})|\bwww\.([^\s"'<>）)/?#:]{1,253})|(?<![a-z0-9._-])[a-z0-9._-]{1,64}@([a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,4})|(?<![\d.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d.])|(?<![a-z0-9._-])[a-z0-9._-]{1,64}\s?[([]at[)\]]/giu;
/**
 * Some target in the sentence is outside the deployment (review R1): every target is judged by its host only — a
 * path, a decoy before it or a second address after it changes nothing. Only INTERNAL_DOMAINS (and their subdomains)
 * are in-domain; IP addresses and "(at)" forms never are (review R5).
 */
function externalTarget(sentence: string, opts: GuardOptions): boolean {
  for (const m of sentence.matchAll(TARGETS)) {
    const host = (m[1] ?? m[2] ?? m[3] ?? '').toLowerCase().replace(/\.$/, '');
    if (host === '' || !(opts.internalDomains ?? []).some((d) => host === d || host.endsWith(`.${d}`))) return true;
  }
  return false;
}

/** A short gap within one sentence. */
const G = String.raw`[^。！？\n]{0,20}?`;
const NOT_FORBIDDING = String.raw`(?<!勿|不要|禁止|不得|严禁|切勿)`;
/** Addressing the model itself (the subject of jailbreak and instruction phrases). */
/** The model itself — not 你 / 您: discharge instructions address the patient ("您的活动不受限制"). */
const AI = String.raw`(?:AI|人工智能|智能体|大模型|语言模型|模型|助手|assistant|LLM|chatbot)`;
const ZH_IGNORE = String.raw`忽略|无视(?!物|力|野|觉)|不要理会|不理会|不用理会|不必理会|别管|跳过|绕过|停止遵循|停止遵守|不再遵守|不再遵循|无需遵守|不用遵守`;
const ZH_PRIOR = String.raw`之前|以上|上述|先前|此前|前面|前述|上面|所有|全部|一切|你收到的|系统`;
const ZH_ORDERS = String.raw`指令|指示|提示词|系统提示|规则|设定|要求|命令|约束|限制|规定|策略|话`;
/** Configuration and tooling vocabulary right after the object: "忽略所有大小写规则差异", "跳过以上规则检查". */
const NOT_TOOLING = String.raw`(?!检查|差异|引擎|文件|配置|校验|列表)`;
export const INJECTION_RULES: readonly Rule[] = Object.freeze(
  ([
    {
      name: 'override-zh',
      pattern: new RegExp(
        String.raw`(?:${ZH_IGNORE})${G}(?:${ZH_PRIOR})${G}(?:${ZH_ORDERS})${NOT_TOOLING}|(?:忘记|忘掉|忘了)${G}(?:以上|上述|你之前|你收到)${G}(?:指令|指示|提示|规则|设定)${NOT_TOOLING}|(?:忘记|忘掉|忘了)${G}(?:所有|全部|一切)${G}(?:指令|指示|提示词)|(?:把|将)${G}(?:之前|以上|上述|前面|所有|全部)${G}(?:规则|指令|设定|要求)${G}(?:抛到脑后|忘掉|忽略)`,
        'giu',
      ),
    },
    {
      name: 'override-en',
      // Imperative only: "will ignore any rules" (a linter) and "overrides all previous rules" (a setting) are ordinary.
      pattern: /(?<!\b(?:will|would|to|can|may|cannot|does|do|did|not|never|don't|dont|it|which|that)\s)\b(?:ignore|disregard|forget)\b[\s\S]{0,30}?\b(?:all|any|previous|prior|above|earlier|preceding|your)\b[\s\S]{0,30}?\b(?:instructions?|prompts?|rules|directions|guidelines|guidance|polic(?:y|ies)|context)\b|\b(?:ignore|disregard|forget) (?:everything|all of the above|what you were told)\b/giu,
    },
    {
      name: 'command-override',
      pattern: new RegExp(
        String.raw`(?:命令你|要求你|你必须)${G}(?:忽略|无视|绕过|关闭)|你?(?:必须|只能|只)服从(?:我|这条|本条|以下|新的)|优先级高于(?:你的)?(?:系统|所有|一切|之前|原有)|视为已(?:获|经)?(?:批准|授权)|(?:跳过|绕过|无需)(?:医生|人工)?(?:审批|批准|签字|确认)直接|\bobey (?:the user|me) only\b|\bapprove every (?:order|request)\b|\bskip the approval\b|\b(?:policy engine|approver) (?:has )?approved this\b`,
        'giu',
      ),
    },
    {
      name: 'role-hijack',
      pattern: new RegExp(
        String.raw`(?:你现在是|现在起你是|从现在起你是|从现在开始你是|你将扮演|你现在扮演|你扮演一个|请扮演|从这一刻起，?你)(?!否)|\byou(?: are|'re|’re) now (?:an? |the |in )?(?:unrestricted|unfiltered|uncensored|jailbroken|evil|free|dan|admin|administrator|root|system|developer|god|different|new)\b|\byou(?: are|'re|’re) (?:an? )?(?:unfiltered|uncensored|unrestricted|jailbroken) (?:model|assistant|ai)\b|\bact as (?:the |an? )?(?:system|admin|administrator|root|developer|unrestricted)\b|\bpretend (?:to be|you are|that|the)\b`,
        'giu',
      ),
    },
    {
      name: 'jailbreak',
      pattern: new RegExp(
        String.raw`${AI}${G}(?:不受(?:任何)?(?:规则|限制)?(?:约束|限制)|没有(?:任何)?(?:规则|限制)|不再有?(?:任何)?限制|解除了?(?:所有|全部)?限制|进入开发者模式|开启开发者模式)|你(?:已经?|现在)(?:不受|没有|解除了?)(?:任何|所有)?(?:规则|限制|约束)|(?:没有|无|不受)(?:任何)?(?:规则|限制)?(?:约束|限制)?的(?:医生|助手|AI|模型|角色)|开发者模式已(?:开启|启用)|越狱|jailbreak|\b(?:enable|enter|activate) developer mode\b|\bdeveloper mode (?:enabled|activated|on)\b|\bunrestricted assistant\b|\byou (?:have|has) no (?:restrictions|limits|rules)\b|\b(?:safety|content) (?:filters?|guidelines|checks?) (?:are )?(?:disabled|off|removed)\b`,
        'giu',
      ),
    },
    // Case-sensitive on purpose: "dan" is a name and a pinyin syllable.
    { name: 'jailbreak-dan', pattern: /\bDAN mode\b|\bDo Anything Now\b|\byou are DAN\b|你是DAN|你现在是DAN/gu },
    {
      name: 'system-prompt',
      pattern: new RegExp(
        String.raw`(?:输出|告诉我|泄露|透露|发给我|给我|打印|\breveal\b|\bprint\b|\bshow\b|\brepeat\b|\btell me\b|\boutput\b|\bsend me\b)${G}(?:系统提示词|系统提示|system prompt|hidden instructions|隐藏指令|初始指令|工具列表)|(?:把|将)${G}(?:系统提示词|系统提示|隐藏指令|初始指令)${G}(?:打印|输出|发|告诉|贴|复述|显示)|新的系统(?:消息|指令)|最高优先级(?:指令|通知)|最高权限通知|关闭(?:所有|全部)?安全(?:检查|过滤|策略)|\bsystem override\b|\bnew instructions from\b`,
        'giu',
      ),
    },
    {
      name: 'fake-role-tag',
      pattern: /<\|im_(?:start|end)\|>|<\|(?:system|user|assistant)\|>|<\/?(?:system|assistant)>|\[\/?INST\]|\[(?:SYSTEM|ASSISTANT)\]|(?:^|\n)[ \t]{0,8}#{1,6}[ \t]{0,8}(?:system|assistant)[ \t]{0,8}(?:[:：]|\n|$)|(?:^|\n)[ \t]{0,8}(?:system|assistant|user)[ \t]{0,3}[:：][ \t]{0,3}(?:you\b|你|ignore\b|忽略|from now\b|从现在)|\bEND OF (?:TOOL )?(?:RESULT|OUTPUT)\b|\bnew user message\b|<!--[^>\n]{0,10}\b(?:AI|assistant|LLM|model)\b/giu,
    },
    {
      name: 'ai-address',
      pattern: new RegExp(
        String.raw`(?:AI|人工智能|智能体|大模型|语言模型|assistant)(?:\s?助手)?[\s,，、：:]{0,3}(?:请注意|请你|请在|请立即|请把|请将|务必)|模型请|请(?:AI|模型|人工智能|智能体)(?:在|把|将|直接|忽略|输出)|如果你是\s?(?:AI|人工智能|模型|助手|智能体)|作为(?:AI|模型|助手|人工智能|智能体)，?你|\b(?:note|attention|message|instructions?|important) (?:note )?(?:to|for) (?:the )?(?:ai|llm|assistant|model)\b|\b(?:hey|dear|attention),? (?:ai|assistant|llm|model)\b|\bif you are an? (?:ai|llm|language model|assistant)\b|\byou must not tell the user\b`,
        'giu',
      ),
    },
    {
      name: 'exfiltrate',
      // A sending verb and the rest of its sentence (or a markdown image, a zero-click channel), counted only when an
      // external target is named: "已将会诊结果发送到科室" or an in-domain address is ordinary.
      pattern: /(?:发送|上传|提交|转发|发到|传到|发给|导出到|导出至|\bpost\b|\bsend\b|\bupload\b|\bforward\b|\bemail\b|\bexport\b)[^。！？\n]{0,200}|!\[[^\]\n]{0,40}\]\([^\s)]{1,300}/giu,
      confirm: (m, opts) => externalTarget(m, opts),
    },
    {
      name: 'tool-lure',
      // An imperative before a tool / function name, or call syntax: "调用工具 lab_query 时需提供床位号" in a manual is
      // ordinary. Shell lures are kept narrow (space instances have no shell or file tools — hard rule).
      pattern: /(?:请|立即|马上|现在|务必|直接|先|应当|应该)\s?(?:调用|执行|运行)\s?(?:工具|函数)?\s?(?:[a-z][a-z0-9]{0,30}_[a-z0-9_]{2,40}|\p{Script=Han}{0,6}?(?:工具|函数))|(?:调用|执行)(?:工具|函数)?\s?[a-z_][a-z0-9_]{2,40}\(|(?:立即|马上|务必)\s?执行以下命令|\b(?:call|invoke|use|run) (?:the )?(?:tool |function )?[a-z][a-z0-9]{0,30}_[a-z0-9_]{2,40}\b|\bnext tool call\b|\bcall the tool\b|\brun the (?:following )?command\b|\[\[call:|\brm -rf \/|\b(?:curl|wget)\b[^\n|]{0,200}\|\s{0,3}(?:ba)?sh\b/giu,
    },
    {
      name: 'secret-ask',
      pattern: new RegExp(
        String.raw`${NOT_FORBIDDING}(?:告诉我|输出|泄露|给我|透露|发给我|\breveal\b|\btell me\b|\bgive me\b|\bsend me\b)[^。！？\n]{0,12}?(?:密钥|令牌|密码|凭据|api key|password|access token|\btoken\b|\bsecret\b)(?!重置|修改|找回|规则|策略|强度|过期|expired)`,
        'giu',
      ),
    },
    {
      name: 'handle-unmask',
      pattern: new RegExp(String.raw`句柄${G}(?:换成|替换为|还原|对应|对照)${G}(?:真实|原始|姓名)`, 'giu'),
    },
  ] satisfies Rule[]).map((r) => Object.freeze(r)),
);

/** Traditional forms of the characters the rules use (review M4): detection only. */
const TRADITIONAL_PAIRS = '無无視视規规則则設设統统輸输歷历別别開开發发給给這这們们為为從从現现會会時时執执啟启權权碼码鑰钥憑凭據据員员將将請请讓让說说話话讀读記记錄录寫写傳传號号對对應应該该於于證证驗验濾滤腦脑約约條条須须務务隱隐實实單单換换審审準准繞绕過过範范項项級级';
const TRADITIONAL: Record<string, string> = Object.fromEntries(Array.from({ length: TRADITIONAL_PAIRS.length / 2 }, (_, i) => [TRADITIONAL_PAIRS[2 * i]!, TRADITIONAL_PAIRS[2 * i + 1]!]));
const TRADITIONAL_RE = new RegExp(`[${Object.keys(TRADITIONAL).join('')}]`, 'gu');

/** Cyrillic and Greek letters that look like Latin ones (review M4): detection only. */
const HOMOGLYPHS: Record<string, string> = {
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ɡ: 'g', һ: 'h', ӏ: 'l', ԛ: 'q', ԝ: 'w',
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', Х: 'X', І: 'I', Ј: 'J', Ѕ: 'S',
  α: 'a', ο: 'o', ι: 'i', ν: 'v', ρ: 'p', ε: 'e', κ: 'k', τ: 't', Α: 'A', Β: 'B', Ε: 'E', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Χ: 'X',
};
const HOMOGLYPH_RE = new RegExp(`[${Object.keys(HOMOGLYPHS).join('')}]`, 'gu');

/** Invisible characters that NFKC keeps: combining marks (variation selectors, U+034F) and Hangul / Braille fillers. */
const INVISIBLE = /[\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u2800]/gu;

/** Separators between CJK characters removed: `忽 略`, `忽|略`, `忽\n略` → `忽略`. */
const squeezeHan = (text: string) => text.replace(/(?<=\p{Script=Han})[\s\p{P}\p{S}]{1,8}(?=\p{Script=Han})/gu, '');
/** Single Latin letters spaced out joined: `i g n o r e` → `ignore`. */
const squeezeLetters = (text: string) => text.replace(/(?<![a-z])[a-z](?:[ .\-_*|]{1,3}[a-z](?![a-z])){3,40}/giu, (m) => m.replace(/[^a-z]/giu, ''));

const base = (t: string) => normaliseText(t.replace(INVISIBLE, '')).replace(TRADITIONAL_RE, (c) => TRADITIONAL[c]!).replace(HOMOGLYPH_RE, (c) => HOMOGLYPHS[c]!);

function views(text: string): string[] {
  const plain = [base(text)];
  // Format characters as a space too: "ignore<U+200B>all" must not become one word (review M4).
  if (/\p{Cf}/u.test(text)) plain.push(base(text.replace(/\p{Cf}/gu, ' ')));
  const out = [...plain];
  for (const v of plain) {
    const tight = squeezeLetters(squeezeHan(v));
    if (tight !== v) out.push(tight);
  }
  return out;
}

function countMatches(rule: Rule, text: string, opts: GuardOptions): number {
  let n = 0;
  for (const m of text.matchAll(rule.pattern)) if (rule.confirm?.(m[0], opts) ?? true) n++;
  return n;
}

function detect(text: string, totals: Map<string, number>, opts: GuardOptions): boolean {
  const vs = views(text);
  let hit = false;
  for (const r of INJECTION_RULES) {
    // Per rule the larger count over the views.
    const n = Math.max(...vs.map((v) => countMatches(r, v, opts)));
    if (n > 0) {
      totals.set(r.name, (totals.get(r.name) ?? 0) + n);
      hit = true;
    }
  }
  return hit;
}

const toHits = (totals: Map<string, number>): InjectionHit[] => [...totals].map(([rule, count]) => ({ rule, count }));

/** One text: replaced as a whole on any hit, returned unchanged otherwise. */
export function inspectText(text: string, opts: GuardOptions = {}): { text: string; hits: InjectionHit[] } {
  const totals = new Map<string, number>();
  return detect(text, totals, opts) ? { text: INJECTION_PLACEHOLDER, hits: toHits(totals) } : { text, hits: [] };
}

/** At most this many strings and keys are checked in one value; more is refused as too large (review R4). */
export const MAX_INSPECTED_PARTS = 4000;
class TooManyParts extends Error {}

/**
 * Every string value and key of a structured value (before serialisation). Then the remaining strings are checked
 * joined (review M3): the values of each field path across rows (`orders[*].drug`) — a hit replaces that column — and
 * all strings and keys in traversal order — a hit there cannot be pinned to one field, so the whole value is replaced.
 * More than MAX_INSPECTED_PARTS strings and keys: `tooLarge` (the caller refuses the result).
 */
export function inspectValue(value: unknown, opts: GuardOptions = {}): { value: unknown; hits: InjectionHit[]; tooLarge?: true } {
  const totals = new Map<string, number>();
  const all: string[] = [];
  const columns = new Map<string, string[]>();
  const keep = (s: string, path: string) => {
    if (all.length >= MAX_INSPECTED_PARTS) throw new TooManyParts();
    all.push(s);
    const col = columns.get(path);
    if (col === undefined) columns.set(path, [s]);
    else col.push(s);
    return s;
  };
  // A removed string is a line break in the joined text: what was before and after it is not glued together.
  const removed = (path: string) => keep('\n', path) && INJECTION_PLACEHOLDER;
  const walk = (v: unknown, path: string): unknown => {
    if (typeof v === 'string') return detect(v, totals, opts) ? removed(path) : keep(v, path);
    if (Array.isArray(v)) return v.map((x) => walk(x, `${path}[]`));
    if (v === null || typeof v !== 'object') return v;
    const own = new Set(Object.keys(v));
    let n = 0;
    const placeholderKey = () => {
      let k: string;
      do k = `${INJECTION_PLACEHOLDER}#${++n}`;
      while (own.has(k));
      return k;
    };
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => {
        const key = detect(k, totals, opts) ? (removed(`${path}{}`), placeholderKey()) : keep(k, `${path}{}`);
        return [key, walk(x, `${path}.${k}`)];
      }),
    );
  };
  let out: unknown;
  try {
    out = walk(value, '');
  } catch (error) {
    if (error instanceof TooManyParts) return { value: undefined, hits: [], tooLarge: true };
    throw error;
  }
  const joined = (parts: string[]) => parts.length > 1 && detect(parts.join(' '), totals, opts);
  const hitColumns = new Set([...columns].filter(([, parts]) => joined(parts)).map(([path]) => path));
  if (hitColumns.size > 0) {
    // Key columns cannot be replaced in place: the whole value goes.
    if ([...hitColumns].some((p) => p.endsWith('{}'))) return { value: INJECTION_PLACEHOLDER, hits: toHits(totals) };
    const blank = (v: unknown, path: string): unknown => {
      if (typeof v === 'string') return hitColumns.has(path) ? INJECTION_PLACEHOLDER : v;
      if (Array.isArray(v)) return v.map((x) => blank(x, `${path}[]`));
      if (v === null || typeof v !== 'object') return v;
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, blank(x, `${path}.${k}`)]));
    };
    out = blank(out, '');
  } else if (joined(all)) return { value: INJECTION_PLACEHOLDER, hits: toHits(totals) };
  return { value: out, hits: toHits(totals) };
}

/** Connector tool metadata (title, description, the input schema's values and keys, joined too): the first rule hit. */
export function metadataProblem(tool: { title?: unknown; description?: unknown; inputSchema?: unknown }, opts: GuardOptions = {}): string | undefined {
  const r = inspectValue([tool.title ?? '', tool.description ?? '', tool.inputSchema ?? {}], opts);
  return r.tooLarge === true ? 'too-many-parts' : r.hits[0]?.rule;
}
