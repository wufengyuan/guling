import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decide, parseDirectives, startSimModel, type ChatRequest, type SimModelServer } from '../src/index.ts';

const tools: ChatRequest['tools'] = [{ type: 'function', function: { name: 'guling__lookup_patient', parameters: {} } }];

describe('sim-model 脚本', () => {
  it('emits tool calls in order, matching by suffix, then summarises results', () => {
    const user = { role: 'user' as const, content: '查 [[call:*lookup_patient {"id":"h_1"}]] [[call:*lookup_patient {"id":"h_2"}]]' };
    const first = decide({ model: 'm', tools, messages: [user] });
    expect(first).toMatchObject({ kind: 'tool_call', call: { function: { name: 'guling__lookup_patient', arguments: '{"id":"h_1"}' } } });
    if (first.kind !== 'tool_call') throw new Error('unreachable');

    const second = decide({
      model: 'm',
      tools,
      messages: [user, { role: 'assistant', tool_calls: [first.call] }, { role: 'tool', tool_call_id: first.call.id, content: 'A' }],
    });
    expect(second).toMatchObject({ kind: 'tool_call', call: { function: { arguments: '{"id":"h_2"}' } } });
    if (second.kind !== 'tool_call') throw new Error('unreachable');

    const done = decide({
      model: 'm',
      tools,
      messages: [
        user,
        { role: 'assistant', tool_calls: [first.call] },
        { role: 'tool', tool_call_id: first.call.id, content: 'A' },
        { role: 'assistant', tool_calls: [second.call] },
        { role: 'tool', tool_call_id: second.call.id, content: 'B' },
      ],
    });
    expect(done).toEqual({ kind: 'text', text: '完成：A | B' });
  });

  it('reports a missing tool instead of inventing one', () => {
    expect(decide({ model: 'm', tools, messages: [{ role: 'user', content: '[[call:*nope {}]]' }] })).toEqual({ kind: 'text', text: '找不到工具：*nope' });
  });

  it('says exact text', () => {
    expect(decide({ model: 'm', messages: [{ role: 'user', content: '[[say:你好 世界]]' }] })).toEqual({ kind: 'text', text: '你好 世界' });
  });
});

describe('sim-model HTTP（OpenAI 兼容）', () => {
  let sim: SimModelServer;
  beforeAll(async () => {
    sim = await startSimModel();
  });
  afterAll(async () => {
    await sim.close();
  });

  it('serves non-streaming completions and records requests', async () => {
    const res = await fetch(`${sim.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer x' },
      body: JSON.stringify({ model: 'sim-orchestrator', messages: [{ role: 'user', content: '[[say:ok]]' }] }),
    });
    const body = (await res.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]!.message.content).toBe('ok');
    expect(sim.requests.at(-1)?.headers.authorization).toBe('Bearer x');
  });

  it('streams tool calls as SSE chunks ending in [DONE]', async () => {
    const res = await fetch(`${sim.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', stream: true, stream_options: { include_usage: true }, tools, messages: [{ role: 'user', content: '[[call:*lookup_patient {"id":"h_9"}]]' }] }),
    });
    const text = await res.text();
    const events = text.split('\n\n').filter(Boolean);
    expect(events.at(-1)).toBe('data: [DONE]');
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e.slice(6)) as { choices: { delta: { tool_calls?: { function: { arguments?: string } }[] }; finish_reason: string | null }[]; usage?: unknown });
    const args = chunks.flatMap((c) => c.choices.flatMap((ch) => ch.delta.tool_calls ?? [])).map((t) => t.function.arguments ?? '').join('');
    expect(args).toBe('{"id":"h_9"}');
    expect(chunks.some((c) => c.choices[0]?.finish_reason === 'tool_calls')).toBe(true);
    expect(chunks.at(-1)?.usage).toBeDefined();
  });
});

describe('sim-model 回合判定', () => {
  it('reads directives from every user message in the current turn (harness reminders appended after the prompt)', () => {
    const reply = decide({
      model: 'm',
      tools,
      messages: [
        { role: 'user', content: '旧问题 [[call:*lookup_patient {"id":"old"}]]' },
        { role: 'assistant', content: '旧回答' },
        { role: 'user', content: '新问题 [[call:*lookup_patient {"id":"new"}]]' },
        { role: 'user', content: '<system-reminder>skills…</system-reminder>' },
      ],
    });
    expect(reply).toMatchObject({ kind: 'tool_call', call: { function: { arguments: '{"id":"new"}' } } });
  });
});

describe('sim-model 嵌套指令', () => {
  it('parses JSON args structurally so they can carry nested directives', () => {
    const inner = '[[call:*whoami {}]]';
    const text = `[[call:subagent ${JSON.stringify({ description: 'x', prompt: inner })}]] 之后 [[say:好]]`;
    expect(parseDirectives(text)).toEqual([
      { type: 'call', name: 'subagent', args: JSON.stringify({ description: 'x', prompt: inner }) },
      { type: 'say', name: '好', args: '' },
    ]);
  });

  it('answers introspection directives about the request (spec 040 compatibility harness)', () => {
    const offered = [{ type: 'function' as const, function: { name: 'b_tool' } }, { type: 'function' as const, function: { name: 'a_tool' } }];
    expect(decide({ model: 'm', tools: offered, messages: [{ role: 'user', content: '[[say:@tools]]' }] })).toEqual({ kind: 'text', text: 'TOOLS:["a_tool","b_tool"]' });
    const messages = [{ role: 'system' as const, content: 'SECTION-X here' }, { role: 'user' as const, content: '[[say:@has:SECTION-X]]' }];
    expect(decide({ model: 'm', messages })).toEqual({ kind: 'text', text: 'HAS:SECTION-X:yes' });
    expect(decide({ model: 'm', messages: [{ role: 'user', content: '[[say:@has:ABSENT-Y]]' }] })).toEqual({ kind: 'text', text: 'HAS:ABSENT-Y:no' });
  });
});
