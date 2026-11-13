// Loads an OpenAPI document as data (the single source of truth for routes and schemas, ADR-0015).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

export interface OpenApiDoc {
  paths: Record<string, Record<string, OpenApiOperation>>;
  components: { schemas: Record<string, unknown>; parameters?: Record<string, unknown>; responses?: Record<string, unknown> };
}

export interface OpenApiOperation {
  operationId: string;
  security?: unknown[];
  parameters?: unknown[];
  requestBody?: { content: Record<string, { schema: unknown }> };
  responses: Record<string, unknown>;
}

export function loadOpenApi(name: string): OpenApiDoc {
  const file = resolve(import.meta.dirname, '../../../docs/04-api/openapi', `${name}.yaml`);
  return parse(readFileSync(file, 'utf8')) as OpenApiDoc;
}
