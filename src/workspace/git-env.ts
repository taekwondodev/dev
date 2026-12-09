const GIT_DISCOVERY_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
] as const

const GITDIR_POINTER = /^gitdir: ([^\r\n]+)(?:\r?\n)?$/

export const gitDiscoveryOverridden = (env: NodeJS.ProcessEnv = process.env): boolean =>
  GIT_DISCOVERY_ENV_VARS.some(name => env[name] !== undefined)

export const gitdirPointer = (content: string): string | undefined =>
  GITDIR_POINTER.exec(content)?.[1]

const GIT_ISOLATION_ARGUMENTS = [
  '--no-pager',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'submodule.recurse=false',
  '-c',
  'advice.graftFileDeprecated=false',
] as const

export const gitArguments = (args: readonly string[]): string[] => [
  ...GIT_ISOLATION_ARGUMENTS,
  ...args,
]

export const gitEnvironment = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_GRAFT_FILE: '/dev/null',
})

export const GIT_TIMEOUT_MS = 30_000
