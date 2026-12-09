export { layer as nodeChildProcessSpawnerLayer } from '@effect/platform-node/NodeChildProcessSpawner'
export {
  BACKGROUND_COMPACTION_EXTENSION,
  createBackgroundCompaction,
  fenceRuntimeDisposal,
} from '../compaction/index.ts'
export { CODEMODE_EXTENSION } from '../core/integrated-tools.ts'
export { loadCodemodeOutputLimit, showingOutputLimit } from './codemode-output-limit.ts'
export { createWebExtension, WEB_EXTENSION } from '../web/index.ts'
export { createWorkExtension, WORK_EXTENSION } from '../work/index.ts'
export {
  keptConversationGuidance,
  makeWorkspaceHost,
  PublicationDestinations,
  sameConversation,
  WORKSPACE_HOST_EXTENSION,
} from '../workspace/index.ts'
