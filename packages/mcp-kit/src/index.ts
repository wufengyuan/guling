export { CONNECTOR_NAME, IDENTIFYING_PARAM_WORDS, TOOL_NAME, createConnector, definitionProblems, normaliseParamName, undeclaredIdentifyingParams, type CallerContext, type ConnectorDefinition, type ConnectorTool, type RunningConnector } from './connector.ts';
// The plugin entry's two names (spec 038 §2); operator-deployed connectors keep importing them from here.
export { ToolFailure, defineConnector, type DefinedConnector, type ToolCallContext, type ToolDefinition } from './plugin.ts';
