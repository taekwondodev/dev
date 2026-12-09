export const READ_URL_TOOL = 'read_url'
export const CODEMODE_TOOL = 'codemode'
export const WORK_TOOL = 'work'
export const WORKSPACE_TOOL = 'workspace'
export const WEB_EXTENSION = 'dev:web'
export const CODEMODE_EXTENSION = 'dev:codemode'
export const WORK_EXTENSION = 'dev:work'
export const WORKSPACE_HOST_EXTENSION = 'dev:workspace-host'
export const BACKGROUND_COMPACTION_EXTENSION = 'dev:background-compaction'
export const ORB_EXTENSION = 'dev:orb'
export const ORB_READ_TOOLS: ReadonlySet<string> = new Set(['read', 'grep', 'find', 'ls'])
export const ORB_WRITE_TOOLS: ReadonlySet<string> = new Set(['bash', 'write', 'edit'])

export interface ToolOrigin {
  readonly name: string
  readonly sourceInfo: { readonly path: string; readonly source: string }
}

const inlineFrom = (extension: string, tool: ToolOrigin | undefined, name: string): boolean =>
  tool !== undefined &&
  tool.name === name &&
  tool.sourceInfo.source === 'inline' &&
  tool.sourceInfo.path === `<inline:${extension}>`

export const isIntegratedReader = (tool: ToolOrigin | undefined): boolean =>
  inlineFrom(WEB_EXTENSION, tool, READ_URL_TOOL)

export const isIntegratedCodemode = (tool: ToolOrigin | undefined): boolean =>
  inlineFrom(CODEMODE_EXTENSION, tool, CODEMODE_TOOL)

export const isIntegratedWork = (tool: ToolOrigin | undefined): boolean =>
  inlineFrom(WORK_EXTENSION, tool, WORK_TOOL)

export const isIntegratedWorkspace = (tool: ToolOrigin | undefined): boolean =>
  inlineFrom(WORKSPACE_HOST_EXTENSION, tool, WORKSPACE_TOOL)

export const orbToolAccess = (tool: ToolOrigin | undefined): 'read' | 'write' | undefined => {
  if (tool === undefined || !inlineFrom(ORB_EXTENSION, tool, tool.name)) return undefined
  if (ORB_READ_TOOLS.has(tool.name)) return 'read'
  if (ORB_WRITE_TOOLS.has(tool.name)) return 'write'
  return undefined
}
