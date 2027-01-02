export const READ_TOOL = 'read'
export const READ_URL_TOOL = 'read_url'
export const CODEMODE_TOOL = 'codemode'
export const WORK_TOOL = 'work'
export const WORKSPACE_TOOL = 'workspace'
export const LAVAGNA_TOOL = 'lavagna'
export const READ_EXTENSION = 'dev:read'
export const WEB_EXTENSION = 'dev:web'
export const CODEMODE_EXTENSION = 'dev:codemode'
export const MCP_EXTENSION = 'dev:mcp'
export const WORK_EXTENSION = 'dev:work'
export const WORKSPACE_HOST_EXTENSION = 'dev:workspace-host'
export const LAVAGNA_EXTENSION = 'dev:lavagna'
export const BACKGROUND_COMPACTION_EXTENSION = 'dev:background-compaction'

export interface ToolOrigin {
  readonly name: string
  readonly sourceInfo: { readonly path: string; readonly source: string }
}

const inlineFrom = (extension: string, tool: ToolOrigin | undefined, name: string): boolean =>
  tool !== undefined &&
  tool.name === name &&
  tool.sourceInfo.source === 'inline' &&
  tool.sourceInfo.path === `<inline:${extension}>`

export const isIntegratedRead = (tool: ToolOrigin | undefined): boolean =>
  inlineFrom(READ_EXTENSION, tool, READ_TOOL)

export const isIntegratedReader = (tool: ToolOrigin | undefined): boolean =>
  inlineFrom(WEB_EXTENSION, tool, READ_URL_TOOL)

export const isIntegratedCodemode = (tool: ToolOrigin | undefined): boolean =>
  inlineFrom(CODEMODE_EXTENSION, tool, CODEMODE_TOOL)

export const isIntegratedMcp = (tool: ToolOrigin | undefined): boolean =>
  tool !== undefined &&
  tool.sourceInfo.source === 'inline' &&
  tool.sourceInfo.path === `<inline:${MCP_EXTENSION}>`

export const isIntegratedWork = (tool: ToolOrigin | undefined): boolean =>
  inlineFrom(WORK_EXTENSION, tool, WORK_TOOL)

export const isIntegratedWorkspace = (tool: ToolOrigin | undefined): boolean =>
  inlineFrom(WORKSPACE_HOST_EXTENSION, tool, WORKSPACE_TOOL)

export const isIntegratedLavagna = (tool: ToolOrigin | undefined): boolean =>
  inlineFrom(LAVAGNA_EXTENSION, tool, LAVAGNA_TOOL)
