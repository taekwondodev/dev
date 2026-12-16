import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type * as PiTheme from '../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js'
import type * as PiTui from '../../node_modules/@earendil-works/pi-tui/dist/index.js'
import { ago, displayPath, dropControls, printable, withoutControls } from '../core/display-text.ts'
import { errorText } from '../core/error-text.ts'
import { native } from '../core/native.ts'
import { importPiModule } from '../core/pi-runtime.ts'
import { globalPiAgentDir, inspectGitDirectory, type GitInspection } from './preferences.ts'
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

const parseSessionHeaderCwd = (line: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(line)
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'type' in parsed &&
      parsed.type === 'session' &&
      'cwd' in parsed &&
      typeof parsed.cwd === 'string'
    )
      return parsed.cwd
  } catch {}
  return undefined
}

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
  const cwd = parseSessionHeaderCwd(line)
  if (cwd === undefined) return Option.none()
  return Option.map(modified, at => ({ cwd, at: at.getTime() }))
})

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
    const cwd = parseSessionHeaderCwd(firstLine)
    if (cwd === undefined) continue
    try {
      uses.push({ cwd, at: Number(BigInt(mtimeNs) / 1_000_000n) })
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

const readBranchSync = (
  path: string,
  dotGit: string,
  dotGitIsDirectory: boolean
): string | undefined => {
  let headFile: string
  if (dotGitIsDirectory) {
    headFile = join(dotGit, 'HEAD')
  } else {
    try {
      const pointer = gitdirPointer(readFileSync(dotGit, 'utf8'))?.trim()
      headFile = pointer === undefined ? join(dotGit, 'HEAD') : join(resolve(path, pointer), 'HEAD')
    } catch {
      headFile = join(dotGit, 'HEAD')
    }
  }
  let head: string
  try {
    head = readFileSync(headFile, 'utf8')
  } catch {
    return undefined
  }
  const ref = head.trim()
  if (!ref.startsWith(BRANCH_REF)) return 'detached'
  const branch = ref.slice(BRANCH_REF.length)
  return printable(branch) ? branch : undefined
}

interface ScannedDirectRepository {
  readonly name: string
  readonly path: string
  readonly branch: string | undefined
}

const scanDirectRepositoriesSync = (directory: string): readonly ScannedDirectRepository[] => {
  try {
    const entries = readdirSync(directory, { withFileTypes: true })
    const found: ScannedDirectRepository[] = []
    for (const entry of entries) {
      if (entry.isFile()) continue
      const { name } = entry
      if (name.startsWith('.') || !printable(name)) continue
      const path = join(directory, name)
      const dotGit = join(path, '.git')
      let dotGitInfo: ReturnType<typeof statSync>
      try {
        dotGitInfo = statSync(dotGit)
      } catch {
        continue
      }
      found.push({
        name,
        path,
        branch: readBranchSync(path, dotGit, dotGitInfo.isDirectory()),
      })
    }
    return found
  } catch {
    return []
  }
}

const attachSessionUses = (
  found: readonly ScannedDirectRepository[],
  uses: readonly { readonly cwd: string; readonly at: number }[]
): readonly Repository[] =>
  found
    .map(repository => {
      const prefix = repository.path + sep
      let lastUsed: number | undefined
      for (const use of uses) {
        if (
          (use.cwd === repository.path || use.cwd.startsWith(prefix)) &&
          (lastUsed === undefined || use.at > lastUsed)
        )
          lastUsed = use.at
      }
      return {
        name: repository.name,
        path: repository.path,
        branch: repository.branch,
        lastUsed,
      }
    })
    .toSorted((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || a.name.localeCompare(b.name))

export const findRepositories = Effect.fnUntraced(function* (
  directory: string,
  sessionsPath: string
): Effect.fn.Return<readonly Repository[], never, FileSystem.FileSystem> {
  const [found, uses] = yield* Effect.all(
    [Effect.sync(() => scanDirectRepositoriesSync(directory)), sessionUses(sessionsPath)],
    { concurrency: 2 }
  )
  return attachSessionUses(found, uses)
})

const recentRepositoryRoot = (
  canonicalCwd: string,
  worktreesDir: string,
  cache: Map<string, GitInspection | undefined>
): { readonly root: string; readonly dotGitIsDirectory: boolean } | undefined => {
  const inspected = inspectGitDirectory(canonicalCwd, { canonical: true, cache })
  if (inspected?.kind !== 'repo') return undefined
  if (!isWithin(worktreesDir, inspected.root))
    return {
      root: inspected.root,
      dotGitIsDirectory: inspected.commonDir === join(inspected.root, '.git'),
    }
  if (basename(inspected.commonDir) !== '.git') return undefined
  const mainRepo = dirname(inspected.commonDir)
  if (isWithin(worktreesDir, mainRepo)) return undefined
  return { root: mainRepo, dotGitIsDirectory: true }
}

const realpathOrFallback = (path: string, fallback: string): string => {
  try {
    return realpathSync.native(path)
  } catch {
    return fallback
  }
}

const resolveRecentRootsSync = (
  uses: readonly { readonly cwd: string; readonly at: number }[],
  worktreesDir: string
): Map<string, { at: number; dotGitIsDirectory: boolean }> => {
  const uniqueCwds = new Map<string, number>()
  for (const use of uses) {
    const existing = uniqueCwds.get(use.cwd)
    if (existing === undefined || use.at > existing) uniqueCwds.set(use.cwd, use.at)
  }
  const gitCache = new Map<string, GitInspection | undefined>()
  const lastUsedByRoot = new Map<string, { at: number; dotGitIsDirectory: boolean }>()
  for (const [cwd, at] of uniqueCwds) {
    let canonical: string
    try {
      canonical = realpathSync.native(cwd)
    } catch {
      continue
    }
    const resolved = recentRepositoryRoot(canonical, worktreesDir, gitCache)
    if (resolved === undefined) continue
    const existing = lastUsedByRoot.get(resolved.root)
    if (existing === undefined) {
      lastUsedByRoot.set(resolved.root, { at, dotGitIsDirectory: resolved.dotGitIsDirectory })
    } else if (at > existing.at) {
      existing.at = at
    }
  }
  return lastUsedByRoot
}

export const findRecentRepositories = Effect.fnUntraced(function* (
  directory: string,
  sessionsPath: string,
  authorityRoot: string = defaultAuthorityRoot()
): Effect.fn.Return<readonly Repository[], never, FileSystem.FileSystem> {
  const [foundDirect, uses] = yield* Effect.all(
    [Effect.sync(() => scanDirectRepositoriesSync(directory)), sessionUses(sessionsPath)],
    { concurrency: 2 }
  )
  const direct = attachSessionUses(foundDirect, uses)
  const canonicalAuthority = realpathOrFallback(authorityRoot, resolve(authorityRoot))
  const worktreesDir = join(canonicalAuthority, 'worktrees')
  const lastUsedByRoot = resolveRecentRootsSync(uses, worktreesDir)

  const byPath = new Map<string, Repository>()
  for (const repository of direct) {
    const canonical = realpathOrFallback(repository.path, repository.path)
    const sessionInfo = lastUsedByRoot.get(canonical)
    const lastUsed =
      sessionInfo === undefined
        ? repository.lastUsed
        : Math.max(repository.lastUsed ?? 0, sessionInfo.at)
    byPath.set(canonical, { ...repository, path: canonical, lastUsed })
  }

  for (const [repoRoot, info] of lastUsedByRoot) {
    if (byPath.has(repoRoot)) continue
    const name = basename(repoRoot)
    if (name.length === 0 || name.startsWith('.') || !printable(name)) continue
    byPath.set(repoRoot, {
      name,
      path: repoRoot,
      branch: readBranchSync(repoRoot, join(repoRoot, '.git'), info.dotGitIsDirectory),
      lastUsed: info.at,
    })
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

export interface PickerModules {
  readonly tui: typeof PiTui
  readonly theme: typeof PiTheme
}

const loadModules = (packageRoot: string): Effect.Effect<PickerModules, RepositoryPickerError> =>
  Effect.tryPromise({
    try: async (): Promise<PickerModules> => {
      const [tui, theme] = await Promise.all([
        importPiModule<typeof PiTui>(join(packageRoot, '../pi-tui/dist/index.js')),
        importPiModule<typeof PiTheme>(join(packageRoot, 'dist/modes/interactive/theme/theme.js')),
      ])
      return { tui, theme }
    },
    catch: cause =>
      new RepositoryPickerError({
        message: `Cannot load Pi's terminal interface: ${errorText(cause)}`,
        cause,
      }),
  })

export const readGlobalTheme = (agentDir: string = globalPiAgentDir()): string | undefined => {
  try {
    const raw = readFileSync(join(agentDir, 'settings.json'), 'utf8')
    const content = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
    const parsed: unknown = JSON.parse(content)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const theme = 'theme' in parsed ? parsed.theme : undefined
    return typeof theme === 'string' && !theme.includes('/') ? theme : undefined
  } catch {
    return undefined
  }
}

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

export const preparePicker = Effect.fnUntraced(function* (
  packageRoot: string
): Effect.fn.Return<PickerModules, RepositoryPickerError> {
  const modules = yield* loadModules(packageRoot)
  modules.theme.initTheme(readGlobalTheme())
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
  readonly prepared?: PickerModules
}

export const chooseOutsideGit = Effect.fnUntraced(function* (
  packageRoot: string,
  directory: string,
  options: OutsideGitPickerOptions
): Effect.fn.Return<OutsideGitChoice, RepositoryPickerError> {
  const modules = options.prepared ?? (yield* preparePicker(packageRoot))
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
    const filterTexts: string[] = []
    const repoItems: PiTui.SelectItem[] = options.repositories.map((repository, index) => {
      const formattedPath = options.showPaths ? displayPath(repository.path) : undefined
      const showLocation = formattedPath !== undefined && dirname(repository.path) !== directory
      filterTexts.push(
        formattedPath === undefined ? repository.name : `${repository.name} ${formattedPath}`
      )
      return {
        value: `${REPO_CHOICE_PREFIX}${index}`,
        label: repository.name,
        description: [
          repository.branch === undefined
            ? undefined
            : theme.fg('success', `${theme.bold(ICON.branch)} ${repository.branch}`),
          repository.lastUsed === undefined ? undefined : muted(ago(now, repository.lastUsed)),
          showLocation ? muted(formattedPath) : undefined,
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
          return filterTexts[Number(item.value.slice(REPO_CHOICE_PREFIX.length))] ?? item.label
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
  const modules = yield* preparePicker(packageRoot)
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
