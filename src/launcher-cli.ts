import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ensureDistBundle } from './dist-bundle.ts'
import { INSTALLATION_ROOT } from './installation-root.ts'

export interface PersonalPaths {
  readonly personal: string
  readonly fallback: string
}

const installationRoot = INSTALLATION_ROOT

const PROFILE_GUIDE = join(installationRoot, 'docs', 'launcher-profiles.md')
const DISPATCH_GUIDE = join(installationRoot, 'config', 'README.md')

export const helpText = (manifests: PersonalPaths, dispatch: PersonalPaths): string =>
  `dev — Pi development environment\n\nUsage: dev [options]\n       dev [options] workspace [list | inspect <task-id> | check <task-id> | release <task-id> | release pre-existing]\n       dev [options] browser [status | revoke | enable]\n       dev [options] orb [setup | delete <orb-id>]\n\nOptions:\n  --cwd PATH                    launch from PATH\n  --task [TASK-ID]             open a new conversation in paused work of this repository:\n                               the listed choice, or the exact task. Files and task come back,\n                               the earlier conversation does not: see --continue and --resume\n  --profile NAME        temporary profile, one defined in the profile manifest\n  --save-profile NAME   explicitly save a repository/directory preference\n  --resume PATH                resume a Pi JSONL session\n  --continue                    resume the newest session for this launch directory\n  --data-home PATH             dedicated dev data home\n  --diagnostics                resolve dependencies and print composition\n  --probe-runtime              exercise SDK startup without opening the TUI\n  --orb                        run this session's tools on a fresh orbit orb (configure it with dev orb setup)\n  --help                       show this help\n\nWorkspace commands:\n  workspace [list]             list checkouts for the Git repository at --cwd\n  workspace inspect <task-id>  inspect all exact-task records across repositories\n  workspace check <task-id>    read-only role, destination branch and cleanup verdict of every checkout of the task\n  workspace release <task-id>  confirm interactively, then clear every checkout of the task\n  workspace release pre-existing\n                               confirm interactively, then clear uses of ended sessions in checkouts at --cwd that no task keeps\n                               and forget those whose directory no longer exists\n\nBrowser commands:\n  browser [status]             show the authenticated Chrome profile copy used by read_url\n  browser revoke               disable authenticated rendering and delete dev's profile copy\n  browser enable               allow authenticated rendering again\n\nOrb commands:\n  orb setup                    ask for the OpenStack credentials and orb settings, verify them with Keystone and save them in the data home\n  orb delete <orb-id>          delete an orb, wait for orbit to report DELETED and remove its record\n\nProfiles:\n  manifest                     ${manifests.personal}\n  default manifest             ${manifests.fallback}, used while the manifest is absent\n  format                       ${PROFILE_GUIDE}\n\nModels for delegated agents:\n  settings                     ${dispatch.personal}\n  default settings             ${dispatch.fallback}, used while the settings file is absent\n  format                       ${DISPATCH_GUIDE}\n\nQuitting dev cleans up the repository: finished checkouts are released automatically, the receipt is printed, and remaining tasks are offered for release, together or one at a time, except those still used by a live session.\n`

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

export const runCli = async (argv: readonly string[]): Promise<void> => {
  if (argv.length === 1 && argv[0] === '--help') {
    const { manifests, dispatch } = defaultPersonalPaths()
    process.stdout.write(helpText(manifests, dispatch))
    return
  }
  let runtimeUrl = './launcher-runtime.ts'
  if (process.env.DEV_NO_DIST !== '1') {
    try {
      runtimeUrl = pathToFileURL(await ensureDistBundle(installationRoot)).href
    } catch {
      runtimeUrl = './launcher-runtime.ts'
    }
  }
  const { main } = (await import(runtimeUrl)) as { readonly main: () => void }
  main()
}
