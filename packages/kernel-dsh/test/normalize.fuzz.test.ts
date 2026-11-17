// Spec 039 AC3: the event normalizer of every dialect is total over arbitrary `session/update` notifications (a
// sandboxed kernel's output is untrusted): it never throws, returns well-formed events only, and keeps the kernel
// session envelope out of the event bodies. Deterministic: a fixed-seed PRNG, no new dependency.
import { describe, expect, it } from 'vitest';
import { DIALECTS } from '../src/index.ts';

/** mulberry32: small, deterministic, good enough for input generation. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS = ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'usage_update', 'plan', 'available_commands_update', '__proto__', 'constructor', '', 'x'.repeat(300)];

function value(r: () => number, depth = 0): unknown {
  const k = Math.floor(r() * (depth > 3 ? 6 : 9));
  switch (k) {
    case 0: return null;
    case 1: return r() < 0.5;
    case 2: return Math.floor(r() * 1e9) * (r() < 0.5 ? -1 : 1);
    case 3: return Number.NaN;
    case 4: return ['SYN-MRN-00000001', '13800138000', '', 'x'.repeat(Math.floor(r() * 5000)), '\u0000\u202e', '{"type":"text"}'][Math.floor(r() * 6)];
    case 5: return undefined;
    case 6: return Array.from({ length: Math.floor(r() * 4) }, () => value(r, depth + 1));
    default: {
      const o: Record<string, unknown> = {};
      // defineProperty: `__proto__` becomes an own key, exactly as JSON.parse of a kernel message makes it.
      for (const key of ['type', 'text', 'content', 'status', 'title', 'rawInput', 'toolCallId', 'used', 'size', '__proto__'].filter(() => r() < 0.5)) Object.defineProperty(o, key, { value: value(r, depth + 1), enumerable: true, writable: true, configurable: true });
      return o;
    }
  }
}

describe('NFR-SEC-008 事件归一化器模糊测试', () => {
  for (const dialect of DIALECTS) {
    it(`${dialect.id}: 任意 session/update 不抛错，只产出格式正确的事件`, () => {
      const r = prng(0x039);
      for (let i = 0; i < 5000; i++) {
        const raw = value(r);
        // What the driver receives is always JSON-parsed (NaN → null, undefined dropped).
        const parsed = JSON.parse(JSON.stringify(raw === null || typeof raw !== 'object' || Array.isArray(raw) ? {} : raw) ?? '{}') as Record<string, unknown>;
        const update = { ...parsed, sessionUpdate: KINDS[Math.floor(r() * KINDS.length)] } as Record<string, unknown>;
        const sessionId = `kernel-session-${i}`;
        let events: ReturnType<typeof dialect.normalizeEvent> = [];
        expect(() => (events = dialect.normalizeEvent({ sessionId, update } as never))).not.toThrow();
        expect(Array.isArray(events)).toBe(true);
        for (const e of events) {
          expect(typeof e.type).toBe('string');
          expect(e.sessionId).toBe(sessionId);
          // JSON-serialisable (the event log stores it) and the envelope's session id never enters the body.
          const { sessionId: _s, ...body } = e as Record<string, unknown>;
          expect(() => JSON.stringify(body)).not.toThrow();
          expect(JSON.stringify(body)).not.toContain(sessionId);
        }
      }
    });
  }
});
