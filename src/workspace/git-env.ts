import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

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

export const PATH_GIT = 'git'

export interface GitLauncher {
  readonly git: string
  readonly finder: string
}

export const XCRUN_LAUNCHER: GitLauncher = { git: '/usr/bin/git', finder: '/usr/bin/xcrun' }

let identityGit = PATH_GIT
let identityPath: string | undefined
let identityDeveloperDir: string | undefined
let defaultResolutionStarted = false
let defaultResolutionPath: string | undefined
let defaultResolutionDeveloperDir: string | undefined

export const resetIdentityGit = (): void => {
  identityGit = PATH_GIT
  identityPath = undefined
  identityDeveloperDir = undefined
}

const isExecutableRegularFile = (candidate: string): boolean => {
  try {
    accessSync(candidate, constants.X_OK)
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

export const selectedInEveryDirectory = (name: string): string | undefined => {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) return undefined
    const candidate = join(directory, name)
    if (isExecutableRegularFile(candidate)) return candidate
  }
  return undefined
}

const resolveDirectMacosGit = (developerDir: string | undefined): string | undefined => {
  if (process.platform !== 'darwin') return undefined
  if (developerDir !== undefined) {
    if (!isAbsolute(developerDir)) return undefined
    const candidate = join(developerDir, 'usr', 'bin', PATH_GIT)
    return candidate !== XCRUN_LAUNCHER.git && isExecutableRegularFile(candidate)
      ? candidate
      : undefined
  }
  const candidates: string[] = []
  try {
    const selected = realpathSync.native('/var/db/xcode_select_link')
    if (isAbsolute(selected)) candidates.push(join(selected, 'usr', 'bin', PATH_GIT))
  } catch {}
  candidates.push('/Library/Developer/CommandLineTools/usr/bin/git')
  for (const candidate of candidates) {
    if (candidate !== XCRUN_LAUNCHER.git && isExecutableRegularFile(candidate)) return candidate
  }
  return undefined
}

export const setResolvedIdentityGit = (
  executable: string,
  pathEnv: string | undefined,
  developerDir: string | undefined
): void => {
  identityGit = executable
  identityPath = pathEnv
  identityDeveloperDir = developerDir
}

export const resolveDirectIdentityGit = (): boolean => {
  const currentPath = process.env.PATH
  const currentDeveloperDir = process.env.DEVELOPER_DIR
  if (
    defaultResolutionStarted &&
    defaultResolutionPath === currentPath &&
    defaultResolutionDeveloperDir === currentDeveloperDir
  )
    return (
      identityGit !== PATH_GIT &&
      identityPath === currentPath &&
      identityDeveloperDir === currentDeveloperDir
    )
  defaultResolutionStarted = true
  defaultResolutionPath = currentPath
  defaultResolutionDeveloperDir = currentDeveloperDir
  if (selectedInEveryDirectory(PATH_GIT) !== XCRUN_LAUNCHER.git) return false
  const direct = resolveDirectMacosGit(currentDeveloperDir)
  if (direct === undefined) return false
  setResolvedIdentityGit(direct, currentPath, currentDeveloperDir)
  return true
}

export const gitExecutable = (): string => {
  const currentPath = process.env.PATH
  const currentDeveloperDir = process.env.DEVELOPER_DIR
  if (
    identityGit !== PATH_GIT &&
    currentPath === identityPath &&
    currentDeveloperDir === identityDeveloperDir
  ) {
    if (existsSync(identityGit)) return identityGit
    resetIdentityGit()
  }
  if (
    (!defaultResolutionStarted ||
      defaultResolutionPath !== currentPath ||
      defaultResolutionDeveloperDir !== currentDeveloperDir) &&
    resolveDirectIdentityGit()
  )
    return identityGit
  return PATH_GIT
}
