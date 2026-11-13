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
  content?: string | null | { type: string; text?: string }[];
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

const DIRECTIVE_RE = /\[\[(call|say):([^\s\]]+)(?:\s+([\s\S]*?))?\]\]/g;

export function parseDirectives(text: string): Directive[] {
  return [...text.matchAll(DIRECTIVE_RE)].map((m) => ({ type: m[1] as 'call' | 'say', name: m[2]!, args: (m[3] ?? '').trim() }));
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
  if (say !== undefined && callsDone === 0) return { kind: 'text', text: say.name + (say.args ? ` ${say.args}` : '') };

  const toolResults = turn.filter((m) => m.role === 'tool').map((m) => textOf(m.content));
  if (toolResults.length > 0) return { kind: 'text', text: `完成：${toolResults.join(' | ')}` };
  const prompt = userTexts.find((t) => !t.trimStart().startsWith('<system-reminder>')) ?? userTexts[0]!;
  return { kind: 'text', text: `收到：${prompt.slice(0, 200)}` };
}
