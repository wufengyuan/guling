export { DomainError, type DomainErrorCode } from './errors.ts';
export { systemClock, type Clock } from './clock.ts';
export { ACTIONS, PRIVILEGED_SPACE_ROLES, SPACE_ADMIN_ROLES, TENANT_ROLES, authorize, can, holdsPresetAuthor, holdsTenantAdminRole, isPrivileged, type Action, type Principal, type Resource, type SpaceGrantRef, type TenantRole } from './authz.ts';
export { LOCK_MINUTES, LocalIdentityProvider, MAX_FAILED_LOGINS, RateLimiter, type AuthResult, type IdentityProvider, type LoginRecord, type LoginStore } from './identity.ts';
export { SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, WebSessionService, type WebSession, type WebSessionRecord, type WebSessionStore } from './web-sessions.ts';
export { CREDENTIAL_PATTERN, CredentialService, type CredentialCheck, type CredentialContext, type CredentialStore } from './credentials.ts';
export { TenancyService, type TenantKeyCreator, type GrantSupersession, type Member, type Space, type SpaceAccess, type SpaceMember, type Status, type Tenant, type TenancyRepo } from './tenancy.ts';
export { OrganizationService, ORG_UNIT_KINDS, SPACE_KINDS, ORG_MAX_DEPTH, TEAM_SPACES_PER_MEMBER, orgUnitProblem, orgParentProblem, placementProblem, kindChangeAllowed, teamConfigProblems, spaceKindOf, type OrgUnit, type OrgUnitInput, type OrgUnitKind, type SpaceKind, type SpacePlacement, type OrganizationRepo, type OrgMemberLike, type OrgSpaceLike } from './organization.ts';
export { InstructionService, PRESET_BUDGET_MARGIN_BYTES, ROOT_MARKER, SENSITIVE_PATTERNS, WorkspaceService, sensitiveFindings, type InstructionScope, type InstructionStore, type PresetLayer, type WorkspaceFs } from './workspace.ts';
export {
  RuntimePool,
  executorPoolKey,
  executorUnavailable,
  personalCapacity,
  personalLimit,
  personalUnavailable,
  type PersonalAcquire,
  hostClassOf,
  instanceIdOf,
  routeKeyOf,
  type HostClass,
  type InstancePool,
  type InstanceFailureListener,
  type InstanceRecord,
  type InstanceStatus,
  type InstanceStore,
  type KernelBinding,
  type KernelRegistry,
  type PoolOptions,
  type RuntimeLauncher,
} from './runtime-pool.ts';
export * from './personal-instances.ts';
export { parseVerdict, type SupervisorClient, type Verdict } from './supervisor.ts';
export { AUDIT_NAME_MAC_DOMAIN, boundedPayload, EventLog, SessionService, type EventStore, type Purpose, type SessionBreakGlass, type SessionConfig, type SessionRecord, type SessionStatus, type SessionStore, type SessionSweepSource, type StoredEvent } from './sessions.ts';
export { IMAGE_TYPES, MAX_IMAGE_BYTES, MAX_MESSAGE_IMAGES, checkImages, imageRef, sniffImageType, type CheckedImage, type ImageInput, type ImageRef, type SessionImageStore } from './session-images.ts';
export {
  APPROVAL_STATUSES,
  ApprovalService,
  DEFAULT_APPROVAL_TIMEOUTS,
  MAX_PENDING_PER_SESSION,
  sensitiveHintOf,
  type ApprovalConfig,
  type ApprovalKind,
  type ApprovalRecord,
  type ApprovalStatus,
  type ApprovalStore,
  type ApprovalSweepSource,
  type NewApproval,
} from './approvals.ts';
export {
  ALG_SWITCHED,
  GENESIS_HASH,
  INTL_AUDIT_ALGS,
  auditAlgStep,
  auditHash,
  auditOrAlert,
  auditPayload,
  canonicalJson,
  directTransactor,
  verifyAuditChain,
  type AuditEvent,
  type AuditRow,
  type AuditSink,
  type AlgReason,
  type ChainCheck,
  type Transactor,
} from './audit.ts';
export * from './audit/categories.ts';
export {
  BREAK_GLASS_MAX_MINUTES,
  ConsoleService,
  DEFAULT_SPACE_CONFIG,
  breakGlassCapOf,
  type AuditorDirectory,
  spaceConfigOf,
  localToolsOf,
  memberInstallsOf,
  PLATFORM_FORBIDDEN_TOOLS,
  forbiddenTool,
  keyRefPrefix,
  possiblyEgress,
  type AuditEntryDto,
  type AuditFilter,
  type AuditQueryStore,
  type ModelCatalogStore,
  type ModelEntry,
  type ModelEntryView,
  modelEntryView,
  type SpaceConfig,
  type SpaceConfigStore,
  type SpaceConfigVersion,
  type ConsoleExecutorHooks,
  type ExecutorStatusView,
} from './console.ts';
export { ACCESS_POLICY, POLICY_PURPOSES, checkPolicy, createRevealRule, isChecked, ruleReveal, type AccessPolicy, type PurposeRule } from './access-policy.ts';
export { DATA_LEVELS, DECISION_KINDS, HANDLE_LEVEL, REASON, IDENTIFYING_PARAM_WORDS, createPdp, identifyingArgsOf, normaliseParamName, redact, undeclaredIdentifyingParamNames, rulePdp, toolMetaProblem, type DataLevel, type Decision, type DecisionKind, type Pdp, type PolicyInput, type Scope, type PluginToolRef, type ToolDescriptor, type ToolKind } from './tool-policy.ts';
export * from './statistical.ts';
export * from './statistical-budget.ts';
export { DELEGATE_EXECUTOR, EXECUTOR_TEXT, executorRefusalText, type ExecutorContext, type ExecutorGateway, type ExecutorLedgerStore, EGRESS_FLAG_STALE_TEXT, GatewayRefusal, OUTSIDE_TURN_TEXT, SUMMARY_SESSION_TEXT, ToolBusService, ToolCallRefusal, type PluginToolSource, createRuleInputGuard, createSupervisedInputGuard, passThroughGuard, ruleInputGuard, type ApprovalGateway, type BreakGlassLookup, type ConnectorClaims, type ConnectorInvoker, type ConnectorResult, type DecisionEvents, type InputGuard, type PepDecisionPayload, type StatisticalObservation, type ToolCallResult, type ToolCatalog, type ToolContext, type ToolContextSource, type ToolWriteRecord, type ToolWriteStatus, type ToolWriteStore, type ToolWriteSweepSource, type WriteExecutor, type WriteOutcome } from './tool-bus.ts';
export { HIDE_AFTER_SECONDS, handleListDigest, MAX_APPROVAL_HANDLES, MAX_SESSION_HANDLES, RevealError, RevealService, revealAllowed, type HumanTurnSource, type PendingWrite, type PendingWriteSource, type RevealContext, type RevealContextSource, type RevealDataToolSource, type RevealErrorCode, type RevealItem, type RevealReason, type RevealResult, type RevealToolLookup } from './handle-reveal.ts';
export { REVEAL_LIMITS, RevealLimiter, type RevealAnomaly, type RevealBudgetName, type RevealBudgetStore } from './handle-reveal-limits.ts';
export { HANDLE_IN_TEXT, HandleService, MAX_ORIGINAL_BYTES, handlesIn, type Disclosure, type DisclosureRow, type DisclosureWrite, type HandleCollector, type HandleRow, type HandleStore } from './entity-handles.ts';
export { combinePlan, compileFormats, containsL3Marker, idCardCheckDigit, L3_CLOSE, L3_OPEN, identifierFormatsDigest, normaliseText, planScan, scanRequest, scanRequestCached, scanText, type EgressHit, type IdentifierFormat, type RuleResultCache, type ScanNode, type ScanPlan, type TextHits } from './egress-guard.ts';
export { UNIT_OVERLAP, UNIT_WINDOW, UnitCollector, parseNestedJson, rawJsonView, reviewUnits, windows, type ReviewUnit } from './review-units.ts';
export { CACHE_GLOBAL, CACHE_PER_SCOPE, CACHE_TTL_MS, ScopedCache, scopeKey } from './review-cache.ts';
export { AliasCheckFailed, AliasStreamRestorer, EgressAliases, MAX_REQUEST_HANDLES, recheckView, restoreAliasText, restoreAliases, type AliasRewrite } from './egress-alias.ts';
export { BACKEND_NAME, MAX_BACKENDS, parseDefaultLocal, parseDomainOnlyEgressOverride, parseEgressImages, parseModelBackends, parseSupervisorConfig, serverModelBackends, type BackendAuth, type BackendEnv, type BackendKind, type ModelBackend, type ModelBackends, type SupervisorConfig } from './model-backends.ts';
export { classifyModelDomain, routeInDomain, type BackendDomains, type CatalogDomainRow, type ModelDomain } from './model-domain.ts';
export { DEFAULT_MODEL_MAX_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS, MIN_OUTPUT_TOKENS, UNKNOWN_MODEL_MAX_OUTPUT_TOKENS, clampOutputTokens, defaultMaxOutputTokens, effectiveMaxOutputTokens, outputTokensOk } from './model-output-limits.ts';
export { AgentSettingsService, DEFAULT_PRESET, builtinDisabledRows, type AgentModeView, type AgentSettingsDeps, type AgentSettingsRecord, type AgentSettingsStore, type AgentSettingsView, type BuiltinLockReason, type BuiltinRowState, type BuiltinRowView } from './agent-settings.ts';
export { DEFAULT_BASE_URL, MAX_MEMBER_PROVIDERS, MAX_PROVIDER_MODELS, MEMBER_PROVIDER_ID, MEMBER_PROVIDER_PREFIX, ModelProviderService, PROVIDER_BACKEND_PREFIX, PROVIDER_ID, PROVIDER_KINDS, apiKeyOk, isMemberBackend, isMemberKeyRef, isProviderBackend, memberBackend, memberKeyName, memberKeyRef, memberModelName, memberProviderIdOf, platformModelName, platformProviderLabel, providerBackend, providerKeyRef, providerModelName, providerUrlProblem, type MemberProviderRecord, type MemberProviderStore, type ModelProviderDeps, type ModelProviderStore, type ProviderProbeResult, type ProviderKeyStore, type ProviderKind, type ProviderProbe, type ProviderRecord, type ProviderStatusRecord, type ProvidersView, type ProviderView } from './model-providers.ts';
export { canaryText, scriptedPresetReply, scriptedSupervisorReply, type CanaryHmac } from './review-canaries.ts';
export { replaceUnits, reviewToolMetadata, supervisedInspect, type GuardResult, type ReviewContext, type ReviewPort } from './review-guard.ts';
export { BATCH_MAX_CHARS, BATCH_MAX_UNITS, CALIBRATION_SAMPLES, QUEUE_GLOBAL_LIMIT, ReviewFailed, SUPERVISOR_PROMPT_VERSION, SUPERVISOR_SYSTEM_PROMPT, Supervisor, batchesOf, parseReviewOutput, type ReviewFailure, type SupervisorBackend, type SupervisorOptions, type UnitVerdict } from './review-supervisor.ts';
export { DEFAULT_MODEL, GatewayError, profileReplyCap, MAIN_THREAD_SCAN_CHARS, ModelGatewayService, ModelKeySource, mediaParts, withoutImages, type EgressDecision, type MediaParts, type EgressTiming, type ReviewCounts, type GatewayAuth, type InstanceFacts, type ModelKeyReader, type ModelInstanceAuth, type ModelRoute, type ModelRouteSource, type ResolvedRoute, type TenantProvider, type UsageOutcome, type UsageRow, type UsageSink } from './model-gateway.ts';
export { GATEWAY_TURN_MESSAGES, TURN_FAILED, identifierRefusalMessage, turnFailureMessage } from './turn-failure.ts';
export { INJECTION_PLACEHOLDER, INJECTION_RULES, MAX_INSPECTED_PARTS, inspectText, inspectValue, metadataProblem, parseInternalDomains, type GuardOptions, type InjectionHit } from './injection-guard.ts';
export { AuthService, loginEvent, loginFailedEvent, type AuthServiceDeps, type LoginFailureReason, type LoginMethod, type LoginOutcome, type TenantDirectory } from './auth-service.ts';
export {
  OIDC_STATE_TTL_SECONDS,
  OidcFailure,
  OidcLoginService,
  callbackPath,
  foldAscii,
  normalizeLoginClaim,
  openState,
  sealState,
  subjectHmac,
  type OidcClient,
  type OidcFailureReason,
  type OidcIdentity,
  type OidcKeys,
  type OidcLoginDeps,
  type OidcProvider,
  type SsoMemberRecord,
  type SsoMemberStore,
} from './oidc-login.ts';
export {
  GRANT_MAX_MINUTES,
  GRANT_REQUEST_DAILY_LIMIT,
  GRANT_MIN_MINUTES,
  MAX_GRANT_ROLES,
  SPACE_GRANT_STATUSES,
  SpaceGrantService,
  checkFreeText,
  grantableRolesOf,
  type GrantSweepSource,
  type SpaceGrantEndReason,
  type SpaceGrantRecord,
  type SpaceGrantStatus,
  type SpaceGrantStore,
  type SpaceGrantView,
} from './space-grants.ts';
export {
  BREAK_GLASS_DAILY_LIMIT,
  BreakGlassService,
  type BreakGlassEndReason,
  type BreakGlassListFilter,
  type BreakGlassRecord,
  type BreakGlassReport,
  type BreakGlassReportRow,
  type BreakGlassStore,
  type BreakGlassSweepSource,
  type ReviewOutcome,
  type ReviewStatus,
} from './break-glass.ts';
export { InProcessTodoHub, MAX_TODO_STREAMS_PER_MEMBER, TodoNotifier, type TodoKind, type TodoRecipients, type TodoSignals } from './todo-signals.ts';
export {
  BREAK_REASONS,
  CHECKPOINT_KIND,
  CHECKPOINT_VERSION_SM,
  EMPTY_EVENTS_ROOT,
  EMPTY_EVENTS_ROOT_SM3,
  checkpointHashAlg,
  coverageProblem,
  type CoverageReason,
  LOOKBACK_MS,
  MAX_ANOMALIES,
  MAX_CHECKPOINT_BODY,
  breaksAfter,
  byteOrder,
  checkpointBody,
  checkpointHash,
  dateToMicros,
  eventsRoot,
  firstGap,
  historyAfter,
  leafHash,
  microsLess,
  nextUtcMidnight,
  parseCheckpointBody,
  segmentHash,
  segmentOf,
  sessionEventHash,
  sessionSegmentProblem,
  reconcileDeks,
  compareKeys,
  isDekBreak,
  DEK_BREAK_REASONS,
  SESSEV_V2,
  type ChainBreak,
  type DekBreak,
  type DekBreakReason,
  type DekKeyRecord,
  type DekLedgerRow,
  type DekAuditEvent,
  type DekReconciliation,
  type ResolvedBreak,
  type AckKind,
  type AckRef,
  type BreakReason,
  type CheckpointBody,
  type CheckpointBreak,
  type CheckpointHistory,
  type Segment,
  type SessionAnomaly,
  type SessionEventRow,
} from './archive/checkpoint.ts';
export { ARCHIVE_ROOT, LEAVES_PER_RECORD, PART_LIMIT, archivedLeaves, auditRecord, checkpointRecord, leavesRecord, objectKey, parseObjectKey, partHeader, publicKeyObjectKey, tenantPrefix, type ArchiveLeaf } from './archive/format.ts';
export type {
  ArchiveStore,
  ArchiveTenants,
  AuditRangeReader,
  CheckpointKeysPort,
  CheckpointSignerPort,
  CheckpointStore,
  DekLedger,
  NewCheckpoint,
  ObjectHead,
  ObjectVersion,
  ProbeResult,
  PurgeOutcome,
  Receipt,
  RetentionStore,
  SessionEventSource,
  StoredAck,
  StoredCheckpoint,
  StoredLeaf,
  TenantLock,
} from './archive/ports.ts';
export { ArchiveService, DAY_MS, checkpointProblems, type ArchiveConfig, type ArchiveLog, type RoundResult, type TenantRound } from './archive/service.ts';
export { CASE_REF, ForensicService, MAX_PACKAGE_PLAINTEXT, type ForensicExportRequest, type ForensicPackage, type ForensicReader, type ForensicSnapshot } from './archive/forensic.ts';
export { ArchiveConsoleService, type ArchiveStatusStore, type AuditVerificationResult, type RetentionView, type VerifyMode, type VerifyReason } from './archive/console.ts';
export { AUDIT_CHECKPOINT_KEY, MODEL_TOKEN_KEY, handlesKeyName, tenantKeyName, type DbPassword, type DbRole, type SecretMount, type SecretSource, type SecretsFatalReason, type SecretsHealth, type TransitKeys, type TransitSignature, type TransitSigner } from './secrets.ts';
export * from './envelope/index.ts';
export * from './presets/index.ts';
export * from './plugins/rules.ts';
export * from './plugins/types.ts';
export * from './plugins/runner-pool.ts';
export * from './plugins/service.ts';
export { HostInstructionFs, PERSONAL_WORKSPACE_ROOT } from './host-instruction-fs.ts';
export * from './dsh-plugins/classify.ts';
export * from './dsh-plugins/archive.ts';
export * from './dsh-plugins/effective-set.ts';
export * from './dsh-plugins/preparation.ts';
export * from './kernel-permissions.ts';
export * from './dsh-plugins/pipeline.ts';
export * from './dsh-plugins/registry-view.ts';
export * from './market/types.ts';
export * from './market/report-schema.ts';
export * from './market/intake-decision.ts';
export * from './market/sbom.ts';
export * from './market/conflicts.ts';
export * from './market/display.ts';
export * from './market/effective.ts';
export * from './market/ports.ts';
export * from './market/market-service.ts';
export * from './market/intake-worker.ts';
export * from './market/revocation.ts';
export * from './market/installs.ts';
export * from './market/installs-admin.ts';
export * from './workbench/tool-source.ts';
export * from './workbench/tenant-shell.ts';
// Spec 043: authoring (draft decision, workspace paths, service and ports).
export * from './authoring/paths.ts';
export * from './authoring/draft-decision.ts';
// Spec 043 (kernel review L7): archive building is not in the barrel — only tools/plugin-archive (and tests) import it
// through the `@guling/core/archive-build` subpath; host-side code never gets the packing / resolution functions.
export * from './authoring/authoring-service.ts';
export * from './authoring/plugin-fork.ts';
export * from './authoring/package-export.ts';
export * as dataPlugins from './data-plugins/index.ts';
export { processDataResult, parseLossless, credentialEchoes, mountIdOf, sandboxKeyOf, mountUrlOf, mountPathOf, dataMountsOf, dataDisabledRowsOf, parseDataDeclaration, decideDataIntake, dataIntakeProblems, judgeResolution, validHostname, deniedSet, pinsProblem, deploymentGate, sandboxPortOf, effectiveRoles, toolSignature, confirmationProblem, toolDescriptorOf, type DataDeclaration, type DataServerDecl, type DataToolDecl, type DataToolDescriptor, type DataToolRef, type CompositionArchive, type DataMount, type RawDataResult, type DataMountContext, type DataMountSource, type DataInvoker, type RateLimiter as DataRateLimiter, type DenialThrottle, type DataCallTarget, DataInvokerError, DataPluginService, DataRunnerError, type DataPluginRepository, type DataInstall, type DataRunnerControl } from './data-plugins/index.ts';
export { cryptoSuiteInfo, type CryptoInfoSource, type CryptoSuiteState } from './crypto-info.ts';
export { TEST_RECORDER_DIR, testRecorderFile } from './test-recorder.ts';
export { argsCarryLedgerValue, compactView, EXECUTOR_LIMITS, ExecutorLedger, markL3, neutraliseMarkers, neutraliseValue, newLedgerEpoch, type LedgerBatch, type LedgerEntry } from './executor-ledger.ts';
export { checkStructured, ExecutorSealService, parseNoDuplicates, REDACTED_TEXT, replaceLedgerValues, SEAL_REFUSAL_TEXT, SEAL_TEXT_MAX, type ExecutorSealContext, type ExecutorSealStore, type SealOutcome, type SealRefusal } from './executor-seal.ts';
export { EXECUTOR_DELIVERY, EXECUTOR_INSTRUCTIONS, EXECUTOR_RUN_LIMITS, executorInstructions, ExecutorService, MAX_DELEGATIONS_PER_HUMAN_TURN, type ExecutorDataPlane, type ExecutorEnd, type ExecutorEnvironment, type ExecutorParentPort, type ExecutorRecord, type ExecutorStatus, type ExecutorStore } from './executors.ts';
export { clientPathOf, PLUGIN_APP_BODY_MAX, PluginAppService, type PluginApp, type PluginAppCatalogItem, type PluginAppDeps, type PluginAppHttpRequest, type PluginAppHttpResponse, type PluginAppSession } from './plugin-apps.ts';
export { checkPluginConfig, pluginConfigsFor, validRecord, type PluginConfigArchive, type PluginConfigVerdict, type PluginSettingsRecord, type PluginSettingsStore } from './plugin-settings.ts';
// Spec 056 package A: the console's governance overview (access policy, plugin matrix, approvals, runtime).
export * from './console-governance.ts';
// Spec 056 package B: the knowledge base.
export * as knowledge from './knowledge/index.ts';
// Spec 056 package C: memory items (tenant / space / member) and their rendering into AGENTS.md.
export { MemoryService, checkMemoryContent, MAX_CANDIDATES_PER_SCOPE, type MemoryDeps, type MemoryRecord, type NewMemoryRecord, type MemoryStore, type MemoryItemView, type MemorySummaryView, type MemorySummaryCounts, type MemoryStatus, type MemorySource } from './memory/memory.ts';
export { MEMORY_HEADING, MAX_MEMORY_CHARS, MAX_CONFIRMED_PER_SCOPE, MAX_MEMORY_SECTION_BYTES, renderMemorySection, appendMemorySection, checkedMemorySection, memoryContentProblem, type MemoryReader, type MemoryScope } from './memory/render.ts';
// Spec 056 package D: evaluation sets, runs and feedback; the artifact center.
export * from './evaluation/index.ts';
export * from './artifacts/index.ts';
// Spec 057 P0-3: space activities and group chat (step 1).
export * from './activities/index.ts';
