import type { ChildProcess } from 'node:child_process'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { distEntryPath } from '../core/dist-bundle.ts'
import { INSTALLATION_ROOT } from '../core/installation-root.ts'

export interface PersonalPaths {
  readonly personal: string
  readonly fallback: string
}

const installationRoot = INSTALLATION_ROOT

export const LAUNCHER_CLI_ITEMS = [
  '--cwd',
  '--profile',
  '--save-profile',
  '--resume',
  '--continue',
  '--data-home',
  '--diagnostics',
  '--no-sandbox',
  '--help',
  'workspace',
  'update',
  'upgrade',
] as const

export const helpText = (manifests: PersonalPaths, dispatch: PersonalPaths): string =>
  `dev — Local agent runtime for Pi\n\nUsage: dev [options]\n       dev [options] workspace [list | release <task-id>]\n       dev update [--remote NAME] [--branch NAME]\n\nOptions:\n  --cwd PATH                    launch from PATH\n  --profile NAME        temporary profile, one defined in the profile manifest\n  --save-profile NAME   explicitly save a repository/directory preference\n  --resume PATH                resume a Pi JSONL session\n  --continue                    resume the newest session for this launch directory\n  --data-home PATH             dedicated dev data home\n  --diagnostics                resolve dependencies and print composition\n  --no-sandbox                 run shell commands directly on the host instead of teca\n  --help                       show this help\n\nWorkspace commands:\n  workspace [list]             list checkouts for the Git repository at --cwd\n  workspace release <task-id>  confirm interactively, then clear every checkout of the task\n\nUpdate command:\n  update (alias: upgrade)      fast-forward dev, sync vendor/pi, rebuild bundles, and update Pi packages\n\nProfiles:\n  manifest                     ${manifests.personal}\n  default manifest             ${manifests.fallback}, used while the manifest is absent\n  shape                        {"default":"base","profiles":{"base":{"soul":"base/SOUL.md","skills":["base/skills"]}}}\n\nModels for delegated agents:\n  settings                     ${dispatch.personal}\n  default settings             ${dispatch.fallback}, used while the settings file is absent\n  shape                        {"rules":{"skill":{"harness":"pi","model":"provider/model-id","effort":"high"}},"default":{"harness":"pi"}}\n\nQuitting dev cleans up the repository: finished checkouts are released automatically, the receipt is printed, and remaining tasks are offered for release, together or one at a time, except those still used by a live session.\n`

const defaultPersonalPaths = (): {
  readonly manifests: PersonalPaths
  readonly dispatch: PersonalPaths
} => {
  const profilesDir = resolve(process.env.DEV_PROFILES || join(installationRoot, 'profiles'))
  return {
    manifests: {
      personal: join(profilesDir, 'manifest.json'),
      fallback: join(installationRoot, 'config', 'default-profiles.json'),
    },
    dispatch: {
      personal: join(profilesDir, 'crew-dispatch.json'),
      fallback: join(installationRoot, 'config', 'default-crew-dispatch.json'),
    },
  }
}

const ignoreSigint = () => undefined

const runUpdate = async (args: readonly string[]): Promise<void> => {
  const { spawn } = await import('node:child_process')
  const { constants: osConstants } = await import('node:os')
  const maintain = join(installationRoot, 'scripts', 'maintain.ts')
  const exitCode = await new Promise<number>(resolveExit => {
    let finished = false
    let child: ChildProcess | undefined
    const forwardSigterm = () => {
      try {
        child?.kill('SIGTERM')
      } catch {}
    }
    const finish = (code: number) => {
      if (finished) return
      finished = true
      process.off('SIGINT', ignoreSigint)
      process.off('SIGTERM', forwardSigterm)
      resolveExit(code)
    }
    process.on('SIGINT', ignoreSigint)
    process.on('SIGTERM', forwardSigterm)
    try {
      child = spawn(process.execPath, [maintain, 'update', ...args], {
        cwd: installationRoot,
        stdio: 'inherit',
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`Cannot run dev update: ${message}\n`)
      finish(1)
      return
    }
    child.on('error', error => {
      process.stderr.write(`Cannot run dev update: ${error.message}\n`)
      finish(1)
    })
    child.on('exit', (code, signal) => {
      if (code === null) {
        const number = signal === null ? undefined : osConstants.signals[signal]
        finish(number === undefined ? 1 : 128 + number)
      } else {
        finish(code)
      }
    })
  })
  if (exitCode !== 0) process.exitCode = exitCode
}

export const runCli = async (argv: readonly string[]): Promise<void> => {
  if (argv.length === 1 && argv[0] === '--help') {
    const { manifests, dispatch } = defaultPersonalPaths()
    process.stdout.write(helpText(manifests, dispatch))
    return
  }
  if (argv[0] === 'update' || argv[0] === 'upgrade') {
    await runUpdate(argv.slice(1))
    return
  }
  let runtime: { readonly main: () => void } | undefined
  if (process.env.DEV_NO_DIST !== '1') {
    const bundledUrl = pathToFileURL(distEntryPath('launcher-runtime', installationRoot)).href
    try {
      runtime = (await import(bundledUrl)) as { readonly main: () => void }
    } catch (cause) {
      const code =
        typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
      const url =
        typeof cause === 'object' && cause !== null && 'url' in cause ? cause.url : undefined
      if (code !== 'ERR_MODULE_NOT_FOUND' || url !== bundledUrl) throw cause
    }
  }
  runtime ??= (await import(
    pathToFileURL(join(installationRoot, 'src', 'launcher', 'runtime.ts')).href
  )) as { readonly main: () => void }
  runtime.main()
}
