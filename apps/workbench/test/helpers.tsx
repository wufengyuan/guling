import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { vi } from 'vitest';

export interface Route {
  status?: number;
  body?: unknown;
}
export type Routes = Record<string, Route | ((body: unknown) => Route)>;

/** Stubs fetch: keys are "METHOD /path" (query string included). Records calls. */
export function mockApi(routes: Routes) {
  const calls: { key: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const key = `${init.method ?? 'GET'} ${url}`;
      const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
      calls.push({ key, body });
      const route = routes[key];
      const r = typeof route === 'function' ? route(body) : (route ?? { status: 404, body: { code: 'not-found', message: `未模拟：${key}` } });
      return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}

export class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static last: FakeEventSource | undefined;
  readyState = 1;
  listeners = new Map<string, (e: Event) => void>();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
  }
  addEventListener(type: string, fn: (e: Event) => void) {
    this.listeners.set(type, fn);
  }
  close() {
    this.readyState = 2;
  }
  emit(type: string, id: number, data: Record<string, unknown>) {
    this.listeners.get(type)?.({ lastEventId: String(id), data: JSON.stringify({ at: '2026-11-13T00:00:00Z', ...data }) } as unknown as Event);
  }
}

export function renderWith(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

export const SPACE = '33333333-3333-4333-8333-333333333333';
export const SPACE2 = '44444444-4444-4444-8444-444444444444';
export const me = {
  member: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', login: 'dr', displayName: '李医生', status: 'active', tenantRoles: [] },
  tenantId: '11111111-1111-4111-8111-111111111111',
  currentSpaceId: SPACE,
  spaces: [
    { id: SPACE, name: '心内科', roles: ['member'] },
    { id: SPACE2, name: '神经内科', roles: ['member'] },
  ],
};
export const session = (over: Record<string, unknown> = {}) => ({
  id: '55555555-5555-4555-8555-555555555555',
  spaceId: SPACE,
  purpose: 'clinical',
  preset: null,
  status: 'active',
  title: null,
  createdAt: '2026-11-13T00:00:00Z',
  expiresAt: '2026-11-20T00:00:00Z',
  ...over,
});
export const approval = (over: Record<string, unknown> = {}) => ({
  id: '66666666-6666-4666-8666-666666666666',
  sessionId: '55555555-5555-4555-8555-555555555555',
  spaceId: SPACE,
  kind: 'question',
  title: '科室',
  question: '请确认就诊科室',
  options: ['心内科', '神经内科'],
  sensitiveHint: false,
  status: 'pending',
  answer: null,
  createdAt: '2026-11-13T00:00:00Z',
  expiresAt: new Date(Date.now() + 25 * 60_000).toISOString(),
  decidedAt: null,
  ...over,
});
