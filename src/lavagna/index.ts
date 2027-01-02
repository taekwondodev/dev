import type { RunLavagnaOptions } from './session.ts'
import type { LavagnaRequest, LavagnaResult } from './types.ts'

export { LAVAGNA_EXTENSION, LAVAGNA_TOOL } from '../core/integrated-tools.ts'
export {
  createLavagnaExtension,
  LAVAGNA_TOOL_DESCRIPTION,
  lavagnaOutputSchema,
  lavagnaParameters,
  type LavagnaExtensionHandle,
  type LavagnaExtensionOptions,
  type LavagnaToolInput,
} from './extension.ts'
export type { LavagnaPaneHandle, LavagnaPaneOptions } from './rex-pane.ts'
export type { LavagnaServerHandle, LavagnaServerOptions } from './server.ts'
export type { RunLavagnaOptions } from './session.ts'
export type {
  ACItem,
  BenchCase,
  BenchComment,
  BenchMetric,
  BenchRun,
  BenchView,
  DiffComment,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffView,
  DocChoice,
  DocChoiceOption,
  DocComment,
  DocView,
  Finding,
  FindingDecision,
  FrameBundle,
  LavagnaBundle,
  LavagnaMode,
  LavagnaPayload,
  LavagnaRequest,
  LavagnaResult,
  Risk,
  TOCEntry,
  VisualAsset,
  VisualItem,
  VisualPin,
} from './types.ts'

export const runLavagnaSession = async (
  request: LavagnaRequest,
  options?: RunLavagnaOptions
): Promise<LavagnaResult> => (await import('./session.ts')).runLavagnaSession(request, options)
