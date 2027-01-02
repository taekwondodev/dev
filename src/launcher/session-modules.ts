export {
  BACKGROUND_COMPACTION_EXTENSION,
  createBackgroundCompaction,
  fenceRuntimeDisposal,
} from '../compaction/index.ts'
export { CODEMODE_EXTENSION, MCP_EXTENSION } from '../core/integrated-tools.ts'
export { makeLeadProgramStatus } from '../core/program-status.ts'
export { makeTerminalModuleSource } from '../core/terminal-module.ts'
export {
  codemodeOutputLimitExtension,
  createCodemodeExtension,
  createCodemodeOutputLimitExtension,
  withEmptyOutputWarning,
} from './codemode-output-limit.ts'
export { makeSessionEnd } from './session-end.ts'
export {
  formatUpdateNoticeText,
  inspectUpdateCheck,
  refreshUpdateCheck,
  renderUpdateNoticeLines,
} from './update-check.ts'
export { createLavagnaExtension, LAVAGNA_EXTENSION } from '../lavagna/index.ts'
export { createWebExtension, WEB_EXTENSION } from '../web/index.ts'
export { createWorkExtension, WORK_EXTENSION } from '../work/index.ts'
export {
  classifyTecaFailure,
  keptConversationGuidance,
  makeUnboundHost,
  makeWorkspaceHost,
  NON_GIT_SESSION_GUIDANCE,
  sameConversation,
  WORKSPACE_HOST_EXTENSION,
} from '../workspace/index.ts'
