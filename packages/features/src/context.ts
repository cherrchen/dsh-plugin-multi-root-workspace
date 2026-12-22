/**
 * S6-5B Agent Context: topology snapshot, additional-root instructions, Skills
 * and LSP workspace routing. Universal feature layer: no Node builtins, no
 * external packages, no cached authorization. Every operation consumes the
 * injected execution gate and revalidates the live scope before delivery.
 */

export {
  CONTEXT_PLUGIN_SOURCE,
  DEFAULT_INSTRUCTION_FILE_CANDIDATES,
  DEFAULT_INSTRUCTION_MAX_BYTES,
  DEFAULT_INSTRUCTION_SOURCE_BYTES,
  DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES,
  DEFAULT_TOPOLOGY_CONTEXT_NAME,
  ESCALATION_OVERRIDE_NOTE,
  LSP_ROUTE_ERROR_CODES,
  REGISTRY_UNAVAILABLE_NOTE,
  SKILLS_ERROR_CODES,
  SKILLS_PROVIDER,
  createInstructionMessage,
  internalSkillId,
  parseSkillInvocation,
  skillInvocationName,
  touchedPathOfToolCall,
} from './internal/context-shared.ts'

export type {
  ContextDirEntry,
  ContextFsPort,
  ContextInstructionKind,
  ContextInstructionMessage,
  ContextLogEvent,
  ContextLogger,
  ContextPathKind,
  ContextPathStat,
  CreateInstructionMessageInput,
  InstructionCandidate,
  ParsedSkillInvocation,
} from './internal/context-shared.ts'

export {
  buildTopologyContribution,
  renderTopologyContext,
  topologyContainsPath,
} from './internal/context-topology.ts'

export type {
  TopologyContextContribution,
  TopologyContextInput,
  TopologyRootAccess,
  TopologyRootSummary,
  TopologySnapshot,
} from './internal/context-topology.ts'

export {
  OPS_ACTIVITY_INCOMPLETE_CODE,
  createContextFeature,
} from './internal/context-instructions.ts'

export type {
  ContextFeature,
  ContextFeatureOptions,
  ContextSessionSelector,
  ContextToolCallInput,
  ContextToolEvent,
  ContextToolResultInput,
  DeliveredInstruction,
  InstructionDelivery,
  InstructionOutcome,
  InstructionRevocation,
  InstructionWithdrawal,
  KnownRootProvenance,
  OpsActivityItem,
  OpsActivityOutcome,
  OpsActivityWarning,
  PrepareStepInput,
  PreparedStep,
  ReviewInstruction,
  ReviewInstructionSnapshot,
  ReviewSnapshotInput,
  ToolEventOutcome,
} from './internal/context-instructions.ts'

export { createSkillsFeature } from './internal/context-skills.ts'

export type {
  SkillCatalogEntry,
  SkillCatalogInput,
  SkillDiagnostic,
  SkillInvocation,
  SkillInvocationInput,
  SkillsCatalog,
  SkillsFeature,
  SkillsFeatureOptions,
  SkillsSelector,
} from './internal/context-skills.ts'

export { createLspRouter } from './internal/context-lsp.ts'

export type {
  LspBinding,
  LspCanonicalizePath,
  LspQueryOutcome,
  LspQueryPort,
  LspRouteInput,
  LspRouteRequest,
  LspRoutedRequest,
  LspRouter,
  LspRouterOptions,
  LspWorkspaceRoute,
} from './internal/context-lsp.ts'
