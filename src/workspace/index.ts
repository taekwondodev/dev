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
  makeWorkspaceHost,
  sameConversation,
  type WorkspaceHost,
  type WorkspaceHostOptions,
} from './host.ts'
export { PublicationDestinations, publicationDestinationsLayer } from './tool.ts'
export {
  makeUnboundHost,
  NON_GIT_SESSION_GUIDANCE,
  type UnboundHost,
  type UnboundHostOptions,
} from './unbound-host.ts'
