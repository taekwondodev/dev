import { basename, dirname, join, resolve, sep } from 'node:path'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type * as PiSettings from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js'
import type * as PiTheme from '../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js'
import type * as PiTui from '../../node_modules/@earendil-works/pi-tui/dist/index.js'
import { ago, displayPath, dropControls, printable, withoutControls } from '../core/display-text.ts'
import { errorText } from '../core/error-text.ts'
import { native } from '../core/native.ts'
import { importPiModule } from '../core/pi-runtime.ts'
import { globalPiAgentDir, inspectGitDirectory } from './preferences.ts'
import { gitdirPointer } from '../core/git-env.ts'
import { defaultAuthorityRoot } from '../workspace/authority-root.ts'
import { isWithin } from '../workspace/paths.ts'

export class RepositoryPickerError extends Schema.TaggedError<
  RepositoryPickerError,
  { readonly brand: unique symbol }
>()('RepositoryPickerError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Repository {
  readonly name: string
  readonly path: string
  readonly branch: string | undefined
  readonly lastUsed: number | undefined
}

const SessionHeader = Schema.fromJsonString(
  Schema.Struct({ type: Schema.Literal('session'), cwd: Schema.String })
)
const HEADER_INITIAL_BYTES = 4 * 1024
const HEADER_BYTES = 64 * 1024
const UTF8_DECODER = new TextDecoder()
const SESSION_READS = 16
const VISIBLE = 8
const CHROME_ROWS = 6
const DRAIN_MS = 1000
const BRANCH_REF = 'ref: refs/heads/'
const NAVIGATION = [
  'tui.select.up',
  'tui.select.down',
  'tui.select.pageUp',
  'tui.select.pageDown',
  'tui.select.confirm',
  'tui.select.cancel',
] as const
const ICON = { folder: '\u{f07b}', branch: '\u{f418}' }
const NOT_A_REPOSITORY = ' is not a Git repository.'
const PAUSED_WORK = ' holds paused work.'
const NO_BRANCH = 'no branch'
const NON_GIT_CHOICE = 'non-git'
const INITIALIZE = 'initialize'
const REPO_CHOICE_PREFIX = 'repo:'

const sessionUse = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem
  const { line, modified } = yield* Effect.scoped(
    fs.open(path).pipe(
      Effect.flatMap(file =>
        Effect.all(
          {
            line: file.readAlloc(HEADER_INITIAL_BYTES).pipe(
              Effect.flatMap(first => {
                if (Option.isNone(first)) return Effect.succeed('')
                const chunk = first.value
                const newline = chunk.indexOf(10)
                if (newline !== -1 || chunk.byteLength < HEADER_INITIAL_BYTES)
                  return Effect.succeed(
                    UTF8_DECODER.decode(newline === -1 ? chunk : chunk.subarray(0, newline))
                  )
                return file.readAlloc(HEADER_BYTES - HEADER_INITIAL_BYTES).pipe(
                  Effect.map(rest => {
                    if (Option.isNone(rest)) return UTF8_DECODER.decode(chunk)
                    const combined = new Uint8Array(chunk.byteLength + rest.value.byteLength)
                    combined.set(chunk, 0)
                    combined.set(rest.value, chunk.byteLength)
                    const nl = combined.indexOf(10)
                    return UTF8_DECODER.decode(nl === -1 ? combined : combined.subarray(0, nl))
                  })
                )
              })
            ),
            modified: Effect.map(file.stat, info => info.mtime),
          },
          { concurrency: 'unbounded' }
        )
      )
    )
  )
  const header = yield* Schema.decodeEffect(SessionHeader)(line)
  return Option.map(modified, at => ({ cwd: header.cwd, at: at.getTime() }))
})

const decodeSessionHeaderSync = Schema.decodeUnknownOption(SessionHeader)

const scanSessionUsesNative = (
  sessionsPath: string
): readonly { readonly cwd: string; readonly at: number }[] | undefined => {
  const uid = process.geteuid?.()
  if (uid === undefined) return undefined
  let tuples: ReturnType<ReturnType<typeof native>['scanSessionDirectory']>
  try {
    tuples = native().scanSessionDirectory(sessionsPath, uid, 0)
  } catch (cause) {
    const message = errorText(cause)
    if (message.includes('No such file or directory') || message.includes('ENOENT')) return []
    return undefined
  }
  const uses: { readonly cwd: string; readonly at: number }[] = []
  for (const [, firstLine, , , mtimeNs] of tuples) {
    const header = decodeSessionHeaderSync(firstLine)
    if (Option.isNone(header)) continue
    try {
      uses.push({ cwd: header.value.cwd, at: Number(BigInt(mtimeNs) / 1_000_000n) })
    } catch {}
  }
  return uses
}

const sessionUses = Effect.fnUntraced(function* (sessionsPath: string) {
  const scanned = scanSessionUsesNative(sessionsPath)
  if (scanned !== undefined) return scanned
  const fs = yield* FileSystem.FileSystem
  const names = yield* fs.readDirectory(sessionsPath).pipe(Effect.orElseSucceed(() => []))
  const uses = yield* Effect.forEach(
    names.filter(name => name.endsWith('.jsonl')),
    name => sessionUse(join(sessionsPath, name)).pipe(Effect.orElseSucceed(() => Option.none())),
    { concurrency: SESSION_READS }
  )
  return uses.flatMap(use => Option.toArray(use))
})

const headFileOf = (
  fs: FileSystem.FileSystem,
  path: string,
  dotGit: string,
  dotGitType: FileSystem.File.Type
) => {
  if (dotGitType === 'Directory') return Effect.succeed(join(dotGit, 'HEAD'))
  return fs.readFileString(dotGit).pipe(
    Effect.map(content => {
      const pointer = gitdirPointer(content)?.trim()
      return pointer === undefined ? join(dotGit, 'HEAD') : join(resolve(path, pointer), 'HEAD')
    }),
    Effect.orElseSucceed(() => join(dotGit, 'HEAD'))
  )
}

const branchOf = (
  fs: FileSystem.FileSystem,
  path: string,
  dotGit: string,
  dotGitType: FileSystem.File.Type
) =>
  headFileOf(fs, path, dotGit, dotGitType).pipe(
    Effect.flatMap(headFile => fs.readFileString(headFile)),
    Effect.map(head => {
      const ref = head.trim()
      if (!ref.startsWith(BRANCH_REF)) return 'detached'
      const branch = ref.slice(BRANCH_REF.length)
      return printable(branch) ? branch : undefined
    }),
    Effect.orElseSucceed(() => undefined)
  )

const repositoryAt = Effect.fnUntraced(function* (directory: string, name: string) {
  const fs = yield* FileSystem.FileSystem
  const path = join(directory, name)
  if (name.startsWith('.') || !printable(name)) return Option.none()
  const info = yield* fs.stat(path).pipe(Effect.option)
  if (Option.isNone(info) || info.value.type !== 'Directory') return Option.none()
  const dotGit = join(path, '.git')
  const dotGitInfo = yield* fs.stat(dotGit).pipe(Effect.option)
  if (Option.isNone(dotGitInfo)) return Option.none()
  return Option.some({
    name,
    path,
    branch: yield* branchOf(fs, path, dotGit, dotGitInfo.value.type),
  })
})

const attachSessionUses = (
  found: readonly Option.Option<{
    readonly name: string
    readonly path: string
    readonly branch: string | undefined
  }>[],
  uses: readonly { readonly cwd: string; readonly at: number }[]
): readonly Repository[] =>
  found
    .flatMap(repository => Option.toArray(repository))
    .map(repository => {
      const times = uses
        .filter(use => use.cwd === repository.path || use.cwd.startsWith(repository.path + sep))
        .map(use => use.at)
      return {
        name: repository.name,
        path: repository.path,
        branch: repository.branch,
        lastUsed: times.length === 0 ? undefined : Math.max(...times),
      }
    })
    .toSorted((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || a.name.localeCompare(b.name))

const scanDirectRepositories = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const names = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))
  return yield* Effect.forEach(names, name => repositoryAt(directory, name), {
    concurrency: 'unbounded',
  })
})

export const findRepositories = Effect.fnUntraced(function* (
  directory: string,
  sessionsPath: string
): Effect.fn.Return<readonly Repository[], never, FileSystem.FileSystem> {
  const [found, uses] = yield* Effect.all(
    [scanDirectRepositories(directory), sessionUses(sessionsPath)],
    { concurrency: 2 }
  )
  return attachSessionUses(found, uses)
})

const recentRepositoryRoot = (canonicalCwd: string, worktreesDir: string): string | undefined => {
  const inspected = inspectGitDirectory(canonicalCwd)
  if (inspected?.kind !== 'repo') return undefined
  if (!isWithin(worktreesDir, inspected.root)) return inspected.root
  if (basename(inspected.commonDir) !== '.git') return undefined
  const mainRepo = dirname(inspected.commonDir)
  if (isWithin(worktreesDir, mainRepo)) return undefined
  return mainRepo
}

export const findRecentRepositories = Effect.fnUntraced(function* (
  directory: string,
  sessionsPath: string,
  authorityRoot: string = defaultAuthorityRoot()
): Effect.fn.Return<readonly Repository[], never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const [foundDirect, uses, canonicalAuthority] = yield* Effect.all(
    [
      scanDirectRepositories(directory),
      sessionUses(sessionsPath),
      fs.realPath(authorityRoot).pipe(Effect.orElseSucceed(() => resolve(authorityRoot))),
    ],
    { concurrency: 'unbounded' }
  )
  const direct = attachSessionUses(foundDirect, uses)
  const worktreesDir = join(canonicalAuthority, 'worktrees')
  const lastUsedByRoot = new Map<string, number>()
  const uniqueCwds = new Map<string, number>()
  for (const use of uses) {
    const existing = uniqueCwds.get(use.cwd)
    if (existing === undefined || use.at > existing) uniqueCwds.set(use.cwd, use.at)
  }
  const resolvedUses = yield* Effect.forEach(
    [...uniqueCwds.entries()],
    ([cwd, at]) =>
      fs.realPath(cwd).pipe(
        Effect.map(canonical => ({ canonical, at })),
        Effect.option
      ),
    { concurrency: SESSION_READS }
  )
  for (const entry of resolvedUses) {
    if (Option.isNone(entry)) continue
    const repoRoot = recentRepositoryRoot(entry.value.canonical, worktreesDir)
    if (repoRoot === undefined) continue
    const existing = lastUsedByRoot.get(repoRoot)
    if (existing === undefined || entry.value.at > existing)
      lastUsedByRoot.set(repoRoot, entry.value.at)
  }

  const byPath = new Map<string, Repository>()
  for (const repository of direct) {
    const canonical = yield* fs
      .realPath(repository.path)
      .pipe(Effect.orElseSucceed(() => repository.path))
    const sessionTime = lastUsedByRoot.get(canonical)
    const lastUsed =
      sessionTime === undefined
        ? repository.lastUsed
        : Math.max(repository.lastUsed ?? 0, sessionTime)
    byPath.set(canonical, { ...repository, path: canonical, lastUsed })
  }

  const missingRoots = [...lastUsedByRoot.entries()].filter(([repoRoot]) => !byPath.has(repoRoot))
  const discovered = yield* Effect.forEach(
    missingRoots,
    ([repoRoot, lastUsed]) =>
      Effect.gen(function* () {
        const name = basename(repoRoot)
        if (name.length === 0 || name.startsWith('.') || !printable(name)) return Option.none()
        const info = yield* fs.stat(repoRoot).pipe(Effect.option)
        if (Option.isNone(info) || info.value.type !== 'Directory') return Option.none()
        const dotGit = join(repoRoot, '.git')
        const dotGitInfo = yield* fs.stat(dotGit).pipe(Effect.option)
        if (Option.isNone(dotGitInfo)) return Option.none()
        return Option.some<Repository>({
          name,
          path: repoRoot,
          branch: yield* branchOf(fs, repoRoot, dotGit, dotGitInfo.value.type),
          lastUsed,
        })
      }),
    { concurrency: SESSION_READS }
  )
  for (const repository of discovered) {
    if (Option.isSome(repository)) byPath.set(repository.value.path, repository.value)
  }

  return [...byPath.values()].toSorted(
    (a, b) =>
      (b.lastUsed ?? 0) - (a.lastUsed ?? 0) ||
      a.name.localeCompare(b.name) ||
      a.path.localeCompare(b.path)
  )
})

const tailToWidth = (text: string, budget: number, width: (text: string) => number): string => {
  if (width(text) <= budget) return text
  const kept: string[] = []
  let used = width('…')
  for (const character of [...text].toReversed()) {
    used += width(character)
    if (used > budget) break
    kept.unshift(character)
  }
  return `…${kept.join('')}`
}

interface PickerModules {
  readonly tui: typeof PiTui
  readonly theme: typeof PiTheme
  readonly settings: typeof PiSettings
}

const loadModules = (packageRoot: string): Effect.Effect<PickerModules, RepositoryPickerError> =>
  Effect.tryPromise({
    try: async (): Promise<PickerModules> => {
      const [tui, theme, settings] = await Promise.all([
        importPiModule<typeof PiTui>(join(packageRoot, '../pi-tui/dist/index.js')),
        importPiModule<typeof PiTheme>(join(packageRoot, 'dist/modes/interactive/theme/theme.js')),
        importPiModule<typeof PiSettings>(join(packageRoot, 'dist/core/settings-manager.js')),
      ])
      return { tui, theme, settings }
    },
    catch: cause =>
      new RepositoryPickerError({
        message: `Cannot load Pi's terminal interface: ${errorText(cause)}`,
        cause,
      }),
  })

interface Menu {
  readonly heading: string
  readonly items: readonly PiTui.SelectItem[]
  readonly filter?: {
    readonly text: (item: PiTui.SelectItem) => string
    readonly noMatch: string
  }
  readonly hints: readonly (readonly [key: string, action: string])[]
}

const present = (
  { tui, theme: themes }: PickerModules,
  directory: string,
  menu: Menu
): Effect.Effect<string | undefined> =>
  Effect.callback<string | undefined>(resume => {
    const { theme } = themes
    const dim = (text: string) => theme.fg('dim', text)
    const muted = (text: string) => theme.fg('muted', text)
    const items = [...menu.items]
    const listTheme = { ...themes.getSelectListTheme(), description: (text: string) => text }
    const layout = {
      minPrimaryColumnWidth: 12,
      maxPrimaryColumnWidth: Math.max(...items.map(item => item.label.length)) + 3,
    }
    const header: PiTui.Component = {
      render: width => {
        const folder = `${ICON.folder} `
        const budget = width - tui.visibleWidth(folder) - tui.visibleWidth(menu.heading)
        const path = tailToWidth(displayPath(directory), budget, tui.visibleWidth)
        return [
          tui.truncateToWidth(
            `${theme.bold(theme.fg('syntaxType', `${folder}${path}`))}${muted(menu.heading)}`,
            width
          ),
        ]
      },
      invalidate: () => undefined,
    }
    const hints = new tui.TruncatedText(
      menu.hints.map(([key, action]) => dim(key) + muted(` ${action}`)).join('  '),
      0,
      0
    )
    const query = new tui.Input()
    const root = new tui.Container()
    const terminal = new tui.ProcessTerminal()
    const screen = new tui.TuiMainScreen(terminal)
    const visible = Math.max(1, Math.min(VISIBLE, terminal.rows - CHROME_ROWS))
    let settled = false
    let closed = false
    let list = new tui.SelectList(items, visible, listTheme, layout)
    const close = () => {
      if (closed) return
      closed = true
      const { hardwareCursorRow } = screen.captureRenderState()
      screen.stop({ preserveScreen: true })
      process.stdout.write(`${hardwareCursorRow > 0 ? `\x1b[${hardwareCursorRow}A` : ''}\r\x1b[J`)
    }
    const finish = (value: string | undefined) => {
      if (settled) return
      settled = true
      const handOver = () => {
        close()
        resume(Effect.succeed(value))
      }
      void terminal.drainInput(DRAIN_MS).then(handOver, handOver)
    }
    const rebuild = () => {
      const filter = query.getValue()
      const matches =
        menu.filter === undefined ? items : tui.fuzzyFilter(items, filter, menu.filter.text)
      list = new tui.SelectList(matches, visible, listTheme, layout)
      list.onSelect = item => finish(item.value)
      list.onCancel = () => finish(undefined)
      root.children = [
        header,
        new tui.Spacer(1),
        matches.length === 0
          ? new tui.TruncatedText(muted(`  ${menu.filter?.noMatch ?? ''}`), 0, 0)
          : list,
        ...(filter.length === 0
          ? []
          : [new tui.TruncatedText(`${dim('filter')} ${theme.fg('text', filter)}`, 0, 0)]),
        new tui.Spacer(1),
        hints,
      ]
    }
    const picker: PiTui.Component = {
      render: width => root.render(width),
      invalidate: () => root.invalidate(),
      handleInput: data => {
        const keys = tui.getKeybindings()
        if (NAVIGATION.some(action => keys.matches(data, action))) list.handleInput(data)
        else if (menu.filter !== undefined) {
          const before = query.getValue()
          query.handleInput(data)
          const typed = query.getValue()
          if (!printable(typed)) query.setValue(dropControls(typed))
          if (query.getValue() !== before) rebuild()
        }
        screen.requestRender()
      },
    }
    rebuild()
    screen.addChild(picker)
    screen.setFocus(picker)
    screen.start()
    return Effect.sync(() => {
      settled = true
      close()
    })
  })

const prepare = Effect.fnUntraced(function* (
  packageRoot: string,
  directory: string
): Effect.fn.Return<PickerModules, RepositoryPickerError> {
  const modules = yield* loadModules(packageRoot)
  const name = yield* Effect.try({
    try: () =>
      modules.settings.SettingsManager.create(directory, globalPiAgentDir(), {
        projectTrusted: false,
      }).getTheme(),
    catch: cause =>
      new RepositoryPickerError({
        message: `Cannot read the Pi theme setting: ${errorText(cause)}`,
        cause,
      }),
  })
  modules.theme.initTheme(name)
  return modules
})

export type OutsideGitChoice =
  | { readonly kind: 'repository'; readonly path: string }
  | { readonly kind: 'non-git' }
  | { readonly kind: 'initialize' }
  | { readonly kind: 'cancelled' }

export interface OutsideGitPickerOptions {
  readonly repositories: readonly Repository[]
  readonly allowNonGit: boolean
  readonly nonGitFirst: boolean
  readonly allowInitialize: boolean
  readonly showPaths: boolean
}

export const chooseOutsideGit = Effect.fnUntraced(function* (
  packageRoot: string,
  directory: string,
  options: OutsideGitPickerOptions
): Effect.fn.Return<OutsideGitChoice, RepositoryPickerError> {
  const modules = yield* prepare(packageRoot, directory)
  const { theme } = modules.theme
  const muted = (text: string) => theme.fg('muted', text)
  const now = yield* Clock.currentTimeMillis
  const nonGitItem: PiTui.SelectItem = {
    value: NON_GIT_CHOICE,
    label: 'Open here without Git',
    description: muted('no Git repository'),
  }
  const initItem: PiTui.SelectItem = {
    value: INITIALIZE,
    label: 'Initialize a repository here',
    description: muted('git init'),
  }
  let choice: string | undefined
  if (options.repositories.length > 0) {
    const repoItems: PiTui.SelectItem[] = options.repositories.map((repository, index) => {
      const showLocation = options.showPaths && dirname(repository.path) !== directory
      return {
        value: `${REPO_CHOICE_PREFIX}${index}`,
        label: repository.name,
        description: [
          repository.branch === undefined
            ? undefined
            : theme.fg('success', `${theme.bold(ICON.branch)} ${repository.branch}`),
          repository.lastUsed === undefined ? undefined : muted(ago(now, repository.lastUsed)),
          showLocation ? muted(displayPath(repository.path)) : undefined,
        ]
          .filter(part => part !== undefined)
          .join(theme.fg('dim', ' • ')),
      }
    })
    const items = options.nonGitFirst
      ? [...(options.allowNonGit ? [nonGitItem] : []), ...repoItems]
      : [...repoItems, ...(options.allowNonGit ? [nonGitItem] : [])]
    choice = yield* present(modules, directory, {
      heading: `${NOT_A_REPOSITORY} Open dev in:`,
      items,
      filter: {
        text: item => {
          if (!item.value.startsWith(REPO_CHOICE_PREFIX)) return `${item.label} no git`
          const repository =
            options.repositories[Number(item.value.slice(REPO_CHOICE_PREFIX.length))]
          if (repository === undefined) return item.label
          return options.showPaths
            ? `${repository.name} ${displayPath(repository.path)}`
            : repository.name
        },
        noMatch: 'No matching repositories',
      },
      hints: [
        ['↑↓', 'select'],
        ['type', 'filter'],
        ['enter', 'open'],
        ['esc', 'quit'],
      ],
    })
  } else {
    const items = [
      ...(options.allowNonGit ? [nonGitItem] : []),
      ...(options.allowInitialize ? [initItem] : []),
    ]
    choice = yield* present(modules, directory, {
      heading: NOT_A_REPOSITORY,
      items,
      hints:
        items.length > 1
          ? [
              ['↑↓', 'select'],
              ['enter', 'open'],
              ['esc', 'quit'],
            ]
          : [
              ['enter', options.allowNonGit ? 'open' : 'initialize'],
              ['esc', 'quit'],
            ],
    })
  }
  if (choice === undefined) return { kind: 'cancelled' }
  if (choice === NON_GIT_CHOICE) return { kind: 'non-git' }
  if (choice === INITIALIZE) return { kind: 'initialize' }
  const index = Number(choice.slice(REPO_CHOICE_PREFIX.length))
  const selected = options.repositories[index]
  return selected === undefined
    ? { kind: 'cancelled' }
    : { kind: 'repository', path: selected.path }
})

export interface ResumableRow {
  readonly head: string | undefined
  readonly subject: string | undefined
  readonly path: string
  readonly lastUsed: number | undefined
}

export const chooseWorkspace = Effect.fnUntraced(function* (
  packageRoot: string,
  directory: string,
  rows: readonly ResumableRow[]
): Effect.fn.Return<number | undefined, RepositoryPickerError> {
  const modules = yield* prepare(packageRoot, directory)
  const { theme } = modules.theme
  const muted = (text: string) => theme.fg('muted', text)
  const now = yield* Clock.currentTimeMillis
  const paths = rows.map(row => displayPath(row.path))
  const chosen = yield* present(modules, directory, {
    heading: `${PAUSED_WORK} Resume:`,
    items: rows.map((row, index) => ({
      value: String(index),
      label: row.head === undefined ? NO_BRANCH : withoutControls(row.head),
      description: [
        row.subject === undefined ? undefined : withoutControls(row.subject),
        row.lastUsed === undefined ? undefined : muted(ago(now, row.lastUsed)),
        theme.fg('success', `${theme.bold(ICON.folder)} ${paths[index] ?? ''}`),
      ]
        .filter(part => part !== undefined)
        .join(theme.fg('dim', ' • ')),
    })),
    filter: {
      text: item => {
        const index = Number(item.value)
        return [item.label, rows[index]?.subject, paths[index]]
          .filter(part => part !== undefined)
          .join(' ')
      },
      noMatch: 'No matching paused work',
    },
    hints: [
      ['↑↓', 'select'],
      ['type', 'filter'],
      ['enter', 'resume'],
      ['esc', 'quit'],
    ],
  })
  return chosen === undefined ? undefined : Number(chosen)
})
