export { CREDENTIAL_HEADER, credentialLabel, markedText, markedValues, startToolServer, type ContractToolServer, type ToolCallRecord } from './tool-server.ts';
export { FAKE_NATIVE_WRITE, FakeKernelAdapter, fakeBaseRows, instructionChain, type FakeKernelOptions } from './fake-kernel.ts';
export { newCredential, runContractSuite, type ContractFactory, type ContractRig } from './suite.ts';
/**
 * The personal tool bus's transport turn gate as the contract tests apply it (spec 039 design 8): outside a turn only
 * these methods pass. apps/data-plane/test asserts it equals the data plane's list (kernel review 5).
 */
export const TURN_GATE_OUTSIDE_METHODS: readonly string[] = ['initialize', 'notifications/initialized', 'tools/list', 'ping'];
