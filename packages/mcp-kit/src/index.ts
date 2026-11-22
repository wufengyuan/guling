export { CONNECTOR_NAME, IDENTIFYING_PARAM_WORDS, TOOL_NAME, createConnector, definitionProblems, normaliseParamName, undeclaredIdentifyingParams, withResultMeta, type CallerContext, type ResultWithMeta, type ConnectorDefinition, type ConnectorTool, type RunningConnector } from './connector.ts';
// The plugin entry's two names (spec 038 §2); operator-deployed connectors keep importing them from here.
export { ToolFailure, defineConnector, type DefinedConnector, type ToolCallContext, type ToolDefinition } from './plugin.ts';
// Spec 027: the aggregate declaration type for statistical connectors (connectors may not import core).
export type { AggregateDecl } from '@guling/core';
