// HTTP supervisor backend (spec 022 design 2): OpenAI-compatible `POST /chat/completions` on the in-domain SUPERVISOR
// backend, temperature 0, JSON mode, through the pinned connection of backend-address.ts. Only the assistant text is
// returned; a non-2xx status, a cut-off answer (finish_reason length) or anything unreadable throws (review failed).
// Nothing of the request or the answer is logged.
import type { SupervisorBackend } from '@guling/core';
import { backendRequest, readBody, type Resolver } from './backend-address.ts';

export interface SupervisorClientOptions {
  url: string;
  model: string;
  allow: ReadonlySet<string>;
  resolve?: Resolver;
  ca?: string;
  apiKey?: string;
}

export function httpSupervisorBackend(o: SupervisorClientOptions): SupervisorBackend {
  return {
    async complete(req) {
      const res = await backendRequest(`${o.url.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(o.apiKey === undefined ? {} : { authorization: `Bearer ${o.apiKey}` }) },
        body: JSON.stringify({ model: o.model, temperature: 0, max_tokens: req.maxTokens, response_format: { type: 'json_object' }, stream: false, messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }] }),
        signal: req.signal,
        inDomain: { allow: o.allow, ...(o.resolve === undefined ? {} : { resolve: o.resolve }) },
        ...(o.ca === undefined ? {} : { ca: o.ca }),
      });
      const status = res.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        res.destroy();
        throw new Error('supervisor backend error');
      }
      const json = JSON.parse((await readBody(res, 256 * 1024)).toString('utf8')) as { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[] };
      const choice = json.choices?.[0];
      if (choice?.finish_reason === 'length') throw new Error('supervisor answer cut off');
      if (typeof choice?.message?.content !== 'string') throw new Error('supervisor answer missing');
      return choice.message.content;
    },
  };
}
