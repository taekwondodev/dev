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
  '--task',
  '--profile',
  '--save-profile',
  '--resume',
  '--continue',
  '--data-home',
  '--diagnostics',
  '--probe-runtime',
  '--orb',
  '--help',
  'workspace',
  'browser',
  'orb',
  'update',
] as const

export const helpText = (manifests: PersonalPaths, dispatch: PersonalPaths): string =>
  `dev — Local agent runtime for Pi\n\nUsage: dev [options]\n       dev [options] workspace [list | inspect <task-id> | check <task-id> | release <task-id> | release pre-existing]\n       dev [options] browser [status | revoke | enable]\n       dev [options] orb [setup | delete <orb-id>]\n       dev update [--remote NAME] [--branch NAME]\n\nOptions:\n  --cwd PATH                    launch from PATH\n  --task [TASK-ID]             open a new conversation in paused work of this repository:\n                               the listed choice, or the exact task. Files and task come back,\n                               the earlier conversation does not: see --continue and --resume\n  --profile NAME        temporary profile, one defined in the profile manifest\n  --save-profile NAME   explicitly save a repository/directory preference\n  --resume PATH                resume a Pi JSONL session\n  --continue                    resume the newest session for this launch directory\n  --data-home PATH             dedicated dev data home\n  --diagnostics                resolve dependencies and print composition\n  --probe-runtime              exercise SDK startup without opening the TUI\n  --orb                        run this session's tools on a fresh orbit orb (configure it with dev orb setup)\n  --help                       show this help\n\nWorkspace commands:\n  workspace [list]             list checkouts for the Git repository at --cwd\n  workspace inspect <task-id>  inspect all exact-task records across repositories\n  workspace check <task-id>    read-only role, destination branch and cleanup verdict of every checkout of the task\n  workspace release <task-id>  confirm interactively, then clear every checkout of the task\n  workspace release pre-existing\n                               confirm interactively, then clear uses of ended sessions in checkouts at --cwd that no task keeps\n                               and forget those whose directory no longer exists\n\nBrowser commands:\n  browser [status]             show the authenticated Chrome profile copy used by read_url\n  browser revoke               disable authenticated rendering and delete dev's profile copy\n  browser enable               allow authenticated rendering again\n\nOrb commands:\n  orb setup                    ask for the OpenStack credentials and orb settings, verify them with Keystone and save them in the data home\n  orb delete <orb-id>          delete an orb, wait for orbit to report DELETED and remove its record\n\nUpdate command:\n  update                       fast-forward dev from its remote branch and run pi update --all\n\nProfiles:\n  manifest                     ${manifests.personal}\n  default manifest             ${manifests.fallback}, used while the manifest is absent\n  shape                        {"default":"base","profiles":{"base":{"soul":"base/SOUL.md","skills":["base/skills"]}}}\n\nModels for delegated agents:\n  settings                     ${dispatch.personal}\n  default settings             ${dispatch.fallback}, used while the settings file is absent\n  shape                        {"rules":{"skill":{"harness":"pi","model":"provider/model-id","effort":"high"}},"default":{"harness":"pi"}}\n\nQuitting dev cleans up the repository: finished checkouts are released automatically, the receipt is printed, and remaining tasks are offered for release, together or one at a time, except those still used by a live session.\n`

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
  if (argv[0] === 'update') {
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
  runtime ??= (await import('./runtime.ts')) as { readonly main: () => void }
  runtime.main()
}
