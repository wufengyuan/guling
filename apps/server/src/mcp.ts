// Server-hosted `guling` tool service until the tool bus exists (spec 004, docs/04-api/mcp/guling-tools.md).
// MCP stays in the transport layer: core only sees a verified CredentialContext.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { DomainError, type CredentialContext } from '@guling/core';
import { CREDENTIAL_HEADER, type ServerDeps } from './context.ts';
const INSTANCE_ID = /^[a-z0-9][a-z0-9-]{2,62}$/;
const BODY_LIMIT = 64 * 1024;

const toolError = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });

function buildServer(deps: ServerDeps, verified: CredentialContext | undefined, log: FastifyRequest['log']): McpServer {
  const server = new McpServer({ name: 'guling', version: '0.2.0' });
  server.registerTool(
    'ask_user',
    {
      description: '向会话本人提问。立即返回待办编号，不等待回答；用户的回答稍后作为新消息发给你。',
      inputSchema: { question: z.string().min(1).max(2000), options: z.array(z.string().min(1).max(100)).max(8).optional() },
    },
    async ({ question, options }) => {
      if (verified === undefined) return toolError('身份校验失败');
      try {
        const a = await deps.approvals.ask(verified, { question, ...(options ? { options } : {}) });
        const number = a.id.replace(/-/g, '').slice(0, 8);
        return { content: [{ type: 'text' as const, text: `问题已发送给用户（待办 ${number}）。回答会作为新消息发给你；在此之前不要假设答案，可以先结束本轮。` }] };
      } catch (error) {
        if (error instanceof DomainError && error.status !== 503) {
          if (error.status !== 400 && error.status !== 429) log.warn({ event: 'hitl.refused', code: error.code }, 'ask_user refused');
          return toolError(error.status === 400 ? '参数不正确' : error.status === 429 ? error.message : '身份校验失败');
        }
        log.error({ event: 'hitl.failed', err: { type: (error as Error).name, code: (error as { code?: unknown }).code } }, 'ask_user failed');
        return toolError('服务暂不可用');
      }
    },
  );
  return server;
}

/** POST /mcp/i/:instanceId — stateless Streamable HTTP; the instance comes from the mount URL the server wrote. */
export function registerMcp(app: FastifyInstance, deps: ServerDeps): void {
  app.post('/mcp/i/:instanceId', { bodyLimit: BODY_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
    const { instanceId } = req.params as { instanceId: string };
    if (!INSTANCE_ID.test(instanceId)) return reply.status(404).send({ code: 'not-found', message: '对象不存在' });
    // One message per request: JSON-RPC batches would let one request fan out into many tool calls.
    if (Array.isArray(req.body)) return reply.status(400).send({ code: 'invalid', message: '不支持批量请求' });
    const raw = req.headers[CREDENTIAL_HEADER];
    const check = await deps.credentials.verify(Array.isArray(raw) ? raw[0] : raw, instanceId);
    if (!check.ok) {
      // Never the credential itself. A mismatched instance usually means a credential used from elsewhere (R11).
      req.log[check.reason === 'instance-mismatch' ? 'error' : 'warn']({ event: 'credential.rejected', reason: check.reason, instanceId, ...(check.reason === 'instance-mismatch' ? { level: 'alert' } : {}) }, 'credential rejected');
    }
    // Unverified callers still get a protocol answer (tool errors), but never reach the approval service.
    const verified = check.ok ? check.context : undefined;
    reply.hijack();
    const server = buildServer(deps, verified, req.log);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch {
      if (!reply.raw.headersSent) reply.raw.writeHead(500).end();
    }
  });
  for (const method of ['GET', 'DELETE'] as const) {
    app.route({ method, url: '/mcp/i/:instanceId', handler: async (_req, reply) => reply.status(405).header('allow', 'POST').send({ code: 'invalid', message: '方法不允许' }) });
  }
}
