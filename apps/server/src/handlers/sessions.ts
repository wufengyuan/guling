import type { FastifyReply, FastifyRequest } from 'fastify';
import type { InstructionScope, Purpose, SessionRecord, StoredEvent } from '@guling/core';
import { DomainError } from '@guling/core';
import { SESSION_COOKIE, requireCtx, type ServerDeps } from '../context.ts';
import type { Handler } from '../openapi-routes.ts';

/** Never exposes instance ids, kernel session ids or credentials (spec 003 AC4). */
export const sessionDto = (s: SessionRecord) => ({
  id: s.id,
  spaceId: s.spaceId,
  purpose: s.purpose,
  preset: s.preset,
  status: s.status,
  title: s.title,
  createdAt: s.createdAt.toISOString(),
  expiresAt: s.expiresAt.toISOString(),
  // Spec 017 AC15: the break-glass banner and the "used break-glass" mark.
  breakGlass: s.breakGlass ? { id: s.breakGlass.id, sessionId: s.id, expiresAt: s.breakGlass.expiresAt.toISOString() } : null,
  breakGlassUsed: s.breakGlassUsed === true,
  // Spec 036 AC11: joined at read; a deleted draft shows as such. The row stores no title.
  presetTitle: s.presetKind === 'draft' ? (s.presetTitle ?? '已删除的草稿') : (s.presetTitle ?? null),
  presetRevision: s.presetRevision ?? null,
  trial: s.presetKind === 'draft' || (s.pluginDrafts ?? null) !== null,
  // Spec 043 AC1: authoring sessions are labelled "创作（仅你可见）" by the workbench.
  kind: s.kind ?? 'standard',
  // Spec 054: the model the session uses (the composer shows it); null for sessions from before.
  model: s.model ?? null,
  // Spec 038 AC6: the bound plugin drafts (snapshot); absent for other sessions.
  ...((s.pluginDrafts ?? null) !== null ? { pluginDrafts: s.pluginDrafts!.map((b) => ({ pluginId: b.pluginId, name: b.name, bundleHash: b.bundleHash })) } : {}),
});

type P = { sessionId: string; scope: InstructionScope; scopeId: string; instanceId: string; spaceId: string };
const HEARTBEAT_MS = 15_000;
const TERMINAL = new Set(['session.closed', 'session.interrupted']);

export function sessionHandlers(deps: ServerDeps, heartbeatMs = HEARTBEAT_MS): Record<string, Handler> {
  const svc = deps.sessions;
  const stillAllowed = async (req: FastifyRequest, sessionId: string): Promise<boolean> => {
    const web = await deps.webSessions.authenticate(req.cookies[SESSION_COOKIE], { touch: false });
    if (web === undefined) return false;
    return svc.canStillRead(await deps.tenancy.principal(web.tenantId, web.memberId), sessionId);
  };
  return {
    // Spec 042 AC12: the instance class and domain-only flag of each session (from the live instance).
    listSessions: async (req) => (await svc.list(requireCtx(req).principal)).map((s) => ({ ...sessionDto(s), ...svc.instanceView(s) })),
    async createSession(req: FastifyRequest, reply: FastifyReply) {
      const body = req.body as { spaceId: string; purpose: Purpose; preset?: string; presetDraftId?: string; pluginDraftIds?: string[] };
      const s = await svc.create(requireCtx(req).principal, body);
      return reply.status(201).send({ ...sessionDto(s), ...svc.instanceView(s) });
    },
    getSession: async (req) => {
      const s = await svc.get(requireCtx(req).principal, (req.params as P).sessionId);
      return { ...sessionDto(s), ...svc.instanceView(s) };
    },
    // Spec 040 AC12: skills of the caller's own personal-instance session (others: 404).
    listSessionSkills: async (req) => svc.skills(requireCtx(req).principal, (req.params as P).sessionId, { cacheMs: deps.runtime.personal?.skillCacheMs ?? 30_000 }),
    // Spec 042 AC10: SKILL.md of a plugin or workspace skill (never a personal one).
    async getSessionSkillContent(req: FastifyRequest, reply: FastifyReply) {
      const q = req.query as { source: 'plugin' | 'workspace' | 'personal'; name: string; plugin?: string };
      const r = await svc.skillContent(requireCtx(req).principal, (req.params as P).sessionId, q, deps.runtime.personal?.skillContentMaxBytes === undefined ? {} : { maxBytes: deps.runtime.personal.skillContentMaxBytes });
      return reply.header('cache-control', 'no-store').send(r);
    },
    async closeSession(req: FastifyRequest, reply: FastifyReply) {
      await svc.close(requireCtx(req).principal, (req.params as P).sessionId);
      return reply.status(204).send();
    },
    async sendMessage(req: FastifyRequest, reply: FastifyReply) {
      const body = req.body as { text: string; images?: { mimeType: string; data: string }[] };
      const result = await svc.prompt(requireCtx(req).principal, (req.params as P).sessionId, body.text, body.images ?? []);
      return reply.status(202).send(result);
    },
    // Spec 052: one message image of a session the caller may read; never cached, never sniffed, never active content.
    async getSessionImage(req: FastifyRequest, reply: FastifyReply) {
      const { sessionId, imageId } = req.params as P & { imageId: string };
      const img = await svc.image(requireCtx(req).principal, sessionId, imageId);
      return reply
        .header('content-type', img.mimeType)
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'")
        .header('content-disposition', 'inline')
        // Security review L3: never embeddable from another site.
        .header('cross-origin-resource-policy', 'same-origin')
        .send(img.bytes);
    },
    async cancelSession(req: FastifyRequest, reply: FastifyReply) {
      await svc.cancel(requireCtx(req).principal, (req.params as P).sessionId);
      return reply.status(204).send();
    },

    /** SSE: subscribe first, then backfill, de-duplicating by sequence number (spec 003 AC7). */
    async streamSessionEvents(req: FastifyRequest, reply: FastifyReply) {
      const { principal } = requireCtx(req);
      const session = await svc.get(principal, (req.params as P).sessionId);
      const header = req.headers['last-event-id'];
      const raw = Array.isArray(header) ? header[0] : header;
      // Validate before hijacking: afterwards errors can no longer become a proper 400.
      if (raw !== undefined && !/^\d{1,15}$/.test(raw.trim())) throw new DomainError('invalid', 'Last-Event-ID 必须是非负整数');
      let last = raw !== undefined ? Number(raw.trim()) : ((req.query as { after?: number }).after ?? 0);
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      const pending: StoredEvent[] = [];
      let backfilled = false;
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        clearInterval(heartbeat);
        unsubscribe();
        res.end();
      };
      const send = (e: StoredEvent) => {
        if (ended || e.seq <= last) return;
        last = e.seq;
        res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify({ ...e.payload, at: e.at })}\n\n`);
        if (TERMINAL.has(e.type)) end();
      };
      const unsubscribe = svc.events.subscribe(session.id, (e) => (backfilled ? send(e) : pending.push(e)));
      // Every heartbeat re-checks the web session and space access: logout, member disable or leaving the
      // space ends an open stream within one interval (fail closed).
      const heartbeat = setInterval(() => {
        void stillAllowed(req, session.id).then((ok) => {
          if (ended) return;
          if (ok) res.write(': ping\n\n');
          else end();
        }, end);
      }, heartbeatMs);
      req.raw.on('close', end);
      try {
        for (;;) {
          const page = await svc.events.after(principal.tenantId, session.id, last, 500);
          for (const e of page) send(e);
          if (page.length < 500) break;
        }
      } finally {
        backfilled = true;
        for (const e of pending.splice(0).toSorted((a, b) => a.seq - b.seq)) send(e);
      }
    },

    getInstructions: async (req) => {
      const { scope, scopeId } = req.params as P;
      return { content: await deps.instructions.get(requireCtx(req).principal, scope, scopeId) };
    },
    async putInstructions(req: FastifyRequest, reply: FastifyReply) {
      const { scope, scopeId } = req.params as P;
      await deps.instructions.put(requireCtx(req).principal, scope, scopeId, (req.body as { content: string }).content);
      return reply.status(204).send();
    },
  };
}
