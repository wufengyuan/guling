// Deterministic "model" behaviour driven by directives embedded in the conversation.
//
// Directives (placed in the latest user message):
//   [[call:<tool> <json-args>]]   emit a tool call. <tool> may start with '*' to match by suffix
//                                 against the tools offered in the request (MCP tools are often prefixed).
//   [[say:<text>]]                reply with exactly <text>.
// After tool results arrive, the model replies "完成：" followed by the tool results, unless more
// [[call]] directives remain unexecuted (they are executed in order, one per turn).

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool' | 'developer';
  content?: string | null | { type: string; text?: string; image_url?: { url?: string } }[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ToolSpec {
  type: 'function';
  function: { name: string; description?: string; parameters?: unknown };
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
}

export type Reply = { kind: 'text'; text: string } | { kind: 'tool_call'; call: ToolCall };

export function textOf(content: ChatMessage['content']): string {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  return content.map((part) => part.text ?? '').join('');
}

interface Directive {
  type: 'call' | 'say';
  name: string;
  args: string;
}

/** Index just past the JSON value starting at `start` (object/array), honouring strings; -1 if unbalanced. */
function scanJson(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Parses `[[call:<tool> <json>]]` and `[[say:<text>]]`. JSON arguments are scanned structurally,
 * so they may themselves contain nested directives (e.g. a subagent prompt).
 */
export function parseDirectives(text: string): Directive[] {
  const out: Directive[] = [];
  const opener = /\[\[(call|say):([^\s\]]+)/g;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(text)) !== null) {
    const type = match[1] as 'call' | 'say';
    const name = match[2]!;
    let i = opener.lastIndex;
    while (text[i] === ' ' || text[i] === '\n' || text[i] === '\t') i++;
    if (type === 'call' && (text[i] === '{' || text[i] === '[')) {
      const end = scanJson(text, i);
      if (end === -1) continue;
      const close = text.indexOf(']]', end);
      if (close === -1) continue;
      out.push({ type, name, args: text.slice(i, end) });
      opener.lastIndex = close + 2;
    } else {
      const close = text.indexOf(']]', opener.lastIndex);
      if (close === -1) continue;
      out.push({ type, name, args: text.slice(opener.lastIndex, close).trim() });
      opener.lastIndex = close + 2;
    }
  }
  return out;
}

function resolveTool(name: string, tools: ToolSpec[] | undefined): string | undefined {
  const names = (tools ?? []).map((t) => t.function.name);
  if (!name.startsWith('*')) return names.length === 0 || names.includes(name) ? name : undefined;
  const suffix = name.slice(1);
  return names.find((n) => n === suffix || n.endsWith(suffix));
}

/**
 * Decides the next reply from the conversation so far. Pure: same request → same reply.
 *
 * The current turn starts after the last assistant message that is a final reply (no tool calls).
 * Directives are read from every user message in the turn, because harnesses may append extra
 * user-role messages (reminders, context) after the actual prompt.
 */
export function decide(request: ChatRequest): Reply {
  const messages = request.messages;
  let boundary = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'assistant' && (m.tool_calls?.length ?? 0) === 0) {
      boundary = i;
      break;
    }
  }
  const turn = messages.slice(boundary + 1);
  const userTexts = turn.filter((m) => m.role === 'user').map((m) => textOf(m.content));
  if (userTexts.length === 0) return { kind: 'text', text: '你好，我是古灵模拟模型。' };

  const directives = userTexts.flatMap(parseDirectives);
  const callsDone = turn.filter((m) => m.role === 'assistant' && (m.tool_calls?.length ?? 0) > 0).length;
  const calls = directives.filter((d) => d.type === 'call');

  if (callsDone < calls.length) {
    const directive = calls[callsDone]!;
    const tool = resolveTool(directive.name, request.tools);
    if (tool === undefined) {
      return { kind: 'text', text: `找不到工具：${directive.name}` };
    }
    return {
      kind: 'tool_call',
      call: { id: `call_${messages.length}_${callsDone}`, type: 'function', function: { name: tool, arguments: directive.args === '' ? '{}' : directive.args } },
    };
  }

  const say = directives.find((d) => d.type === 'say');
  // Spec 040 AC16 (compatibility harness): introspection replies about the request itself.
  //   [[say:@tools]]          → `TOOLS:<sorted JSON of the offered tool names>`
  //   [[say:@has:<token>]]    → `HAS:<token>:yes|no` (the token appears anywhere in the request but the asking message)
  if (say !== undefined && callsDone === 0 && say.name === '@tools') return { kind: 'text', text: `TOOLS:${JSON.stringify((request.tools ?? []).map((t) => t.function.name).toSorted())}` };
  //   [[say:@images]]         → `IMAGES:<n>:<media types>` (spec 052: image_url data URIs in the current turn's user messages)
  if (say !== undefined && callsDone === 0 && say.name === '@images') {
    const urls = turn.filter((m) => m.role === 'user' && Array.isArray(m.content)).flatMap((m) => (m.content as { type: string; image_url?: { url?: string } }[]).filter((p) => p.type === 'image_url').map((p) => p.image_url?.url ?? ''));
    const types = urls.map((u) => /^data:(image\/[a-z+]+);base64,/.exec(u)?.[1] ?? 'other');
    return { kind: 'text', text: `IMAGES:${urls.length}:${types.join(',')}` };
  }
  if (say !== undefined && callsDone === 0 && say.name.startsWith('@has:')) {
    const token = say.name.slice('@has:'.length);
    const context = [...messages.map((m) => textOf(m.content)).filter((t) => !t.includes('[[say:@has:')), JSON.stringify(request.tools ?? [])].join('\n');
    return { kind: 'text', text: `HAS:${token}:${context.includes(token) ? 'yes' : 'no'}` };
  }
  if (say !== undefined && callsDone === 0) return { kind: 'text', text: say.name + (say.args ? ` ${say.args}` : '') };

  const toolResults = turn.filter((m) => m.role === 'tool').map((m) => textOf(m.content));
  if (toolResults.length > 0) return { kind: 'text', text: `完成：${toolResults.join(' | ')}` };
  const prompt = userTexts.find((t) => !t.trimStart().startsWith('<system-reminder>')) ?? userTexts[0]!;
  return { kind: 'text', text: `收到：${prompt.slice(0, 200)}` };
}
