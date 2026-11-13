// Registers Fastify routes from an OpenAPI document (ADR-0015): the document is the single source of truth
// for paths, request validation and response serialisation. Missing or extra handlers fail at startup.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { OpenApiDoc, OpenApiOperation } from '@guling/contracts/openapi';

export type Handler = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const;

/** Inlines local `#/components/...` references (our schemas are not recursive). */
export function deref(doc: OpenApiDoc, node: unknown, depth = 0): unknown {
  if (depth > 32) throw new Error('schema too deep (recursive $ref?)');
  if (Array.isArray(node)) return node.map((n) => deref(doc, n, depth + 1));
  if (node === null || typeof node !== 'object') return node;
  const obj = node as Record<string, unknown>;
  if (typeof obj.$ref === 'string') {
    const path = obj.$ref.replace(/^#\//, '').split('/');
    let target: unknown = doc;
    for (const key of path) target = (target as Record<string, unknown>)[key];
    if (target === undefined) throw new Error(`unresolved $ref ${obj.$ref}`);
    return deref(doc, target, depth + 1);
  }
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, deref(doc, v, depth + 1)]));
}

export interface OperationInfo {
  method: string;
  path: string;
  operation: OpenApiOperation;
  requiresAuth: boolean;
}

export function operations(doc: OpenApiDoc): OperationInfo[] {
  const globalSecurity = (doc as unknown as { security?: unknown[] }).security ?? [];
  const out: OperationInfo[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const method of METHODS) {
      const operation = item[method];
      if (operation === undefined) continue;
      const security = operation.security ?? globalSecurity;
      out.push({ method, path, operation, requiresAuth: security.length > 0 });
    }
  }
  return out;
}

function routeSchema(doc: OpenApiDoc, op: OpenApiOperation): Record<string, unknown> {
  const schema: Record<string, unknown> = {};
  const body = op.requestBody?.content['application/json']?.schema;
  if (body !== undefined) schema.body = deref(doc, body);
  const params = (op.parameters ?? []).map((p) => deref(doc, p) as { name: string; in: string; required?: boolean; schema: unknown });
  const pathParams = params.filter((p) => p.in === 'path');
  if (pathParams.length > 0) {
    schema.params = { type: 'object', required: pathParams.map((p) => p.name), properties: Object.fromEntries(pathParams.map((p) => [p.name, p.schema])) };
  }
  const queryParams = params.filter((p) => p.in === 'query');
  if (queryParams.length > 0) {
    schema.querystring = {
      type: 'object',
      required: queryParams.filter((p) => p.required === true).map((p) => p.name),
      properties: Object.fromEntries(queryParams.map((p) => [p.name, p.schema])),
    };
  }
  const response: Record<string, unknown> = {};
  for (const [status, res] of Object.entries(op.responses)) {
    const content = (deref(doc, res) as { content?: Record<string, { schema: unknown }> }).content;
    const json = content?.['application/json']?.schema;
    if (json !== undefined) response[status] = json;
  }
  if (Object.keys(response).length > 0) schema.response = response;
  return schema;
}

export function registerOpenApi(
  app: FastifyInstance,
  doc: OpenApiDoc,
  handlers: Record<string, Handler>,
  authenticate: (request: FastifyRequest) => Promise<void>,
): void {
  const ops = operations(doc);
  const documented = new Set(ops.map((o) => o.operation.operationId));
  const missing = [...documented].filter((id) => handlers[id] === undefined);
  const extra = Object.keys(handlers).filter((id) => !documented.has(id));
  if (missing.length > 0 || extra.length > 0) throw new Error(`OpenAPI/handler mismatch: missing=${missing.join(',')} extra=${extra.join(',')}`);
  for (const op of ops) {
    const handler = handlers[op.operation.operationId]!;
    app.route({
      method: op.method.toUpperCase() as 'GET',
      url: op.path.replace(/\{([^}]+)\}/g, ':$1'),
      schema: routeSchema(doc, op.operation),
      ...(op.requiresAuth ? { preHandler: async (request: FastifyRequest) => authenticate(request) } : {}),
      handler,
    });
  }
}
