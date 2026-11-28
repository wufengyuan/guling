// The authoring guide's tool example and rules against the REAL `defineTool` of the DSH version under test (resolved from
// the DSH bin, as KERNEL_CHECK_BIN selects): the example compiles; the JSON Schema forms the guide forbids fail with the
// same diagnostic DSH shows as the plugin's startup failure (`fiberPhase: failed`, 2026-11-28 BMI export). Synthetic only.
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { DshAdapter, dialectFor } from '../src/index.ts';
import { AUTHORING_TOOL_EXAMPLE } from '../src/dialects/authoring-guide-v0_2_2.ts';
import { localDshBin, productionVersion } from '../src/testing.ts';

const VERSION = process.env.KERNEL_CHECK_VERSION ?? productionVersion();
const BIN = process.env.KERNEL_CHECK_BIN ?? localDshBin();
const dialect = dialectFor(VERSION)!;
type DefineTool = (options: Record<string, unknown>) => { name: string; parameters: unknown; output: { schema: unknown } };
let defineTool: DefineTool;

beforeAll(async () => {
  const fromDsh = createRequire(realpathSync(BIN));
  defineTool = ((await import(pathToFileURL(fromDsh.resolve('@deepseek-ai/dsh-tools')).href)) as { defineTool: DefineTool }).defineTool;
});

const tool = (parameters: unknown, schema: unknown) => () =>
  defineTool({ name: 't', description: 'd', parameters, output: { schema, render: () => [] }, execute: async () => ({}) });

describe.skipIf(!dialect.capabilities.authoringComposition)(`创作指引与 DSH ${VERSION} 的值 schema DSL 一致`, () => {
  it('REQ-PLG-005 指引的示例在真实 defineTool 下编译通过', () => {
    expect(new DshAdapter({ version: VERSION, binPath: BIN }).authoringInstructions).toContain(AUTHORING_TOOL_EXAMPLE);
    const registered: { name: string; parameters: unknown }[] = [];
    // Evaluates the guide's own constant example (never external input).
    new Function('ctx', 'defineTool', AUTHORING_TOOL_EXAMPLE)({ tools: { register: (t: { name: string; parameters: unknown }) => registered.push(t) } }, defineTool);
    expect(registered.map((t) => t.name)).toEqual(['unit_convert']);
    expect(registered[0]!.parameters).toMatchObject({ type: 'object', required: ['value', 'unit'] });
  });

  it('REQ-PLG-005 指引禁止的 JSON Schema 写法被 DSH 拒绝（与插件加载失败的 diagnostic 相同）', () => {
    const props = { bmi: { type: 'number' } };
    expect(tool({}, { type: 'object', additionalProperties: false, properties: props, required: ['bmi'] })).toThrow('schema.required is not supported by the value schema DSL');
    expect(tool({}, { type: 'object', properties: props })).toThrow('schema.additionalProperties must be explicitly true or false');
    expect(tool({ n: { type: 'number', minimum: 0 } }, { type: 'string' })).toThrow('parameters.n.minimum is not supported by the value schema DSL');
    expect(tool({ n: { type: 'number', required: false } }, { type: 'string' })).toThrow('parameters.n.required must be true when present');
    expect(tool({ n: { type: 'number', required: true } }, { type: 'object', additionalProperties: false, properties: { bmi: { type: 'number', required: true } } })).not.toThrow();
  });
});
