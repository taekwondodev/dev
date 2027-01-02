export { WORKSPACE_HOST_EXTENSION } from '../core/integrated-tools.ts'
export type {
  SweepReceipt,
  WorkspaceError,
  WorkspaceId,
  WorkspaceLifecycle,
  WorkspaceReleaseResult,
} from './domain.ts'
export {
  keptConversationGuidance,
  makeUnboundHost,
  makeWorkspaceHost,
  NON_GIT_SESSION_GUIDANCE,
  sameConversation,
  type UnboundHost,
  type UnboundHostOptions,
  type WorkspaceHost,
  type WorkspaceHostOptions,
} from './host.ts'
export {
  classifyTecaFailure,
  makeTecaBashOperations,
  prepareTecaExec,
  tecaFailureHint,
  type TecaSandboxHint,
  type TecaSandboxHintKind,
} from './teca-shell.ts'
