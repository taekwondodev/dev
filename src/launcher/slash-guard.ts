import type {
  ExtensionContext,
  ExtensionFactory,
  ExtensionUIContext,
} from '@earendil-works/pi-coding-agent'
import type { TerminalModule } from '../core/terminal-module.ts'
import type { SlashGuardNotice } from '../ui/index.ts'

export const SLASH_GUARD_EXTENSION = 'dev:slash-guard'
export const SLASH_GUARD_WIDGET = 'dev/slash-guard'

export const BUILTIN_SLASH_COMMAND_ARGS: ReadonlyMap<string, boolean> = new Map<string, boolean>([
  ['settings', false],
  ['model', true],
  ['tree', false],
  ['thinking', true],
  ['scoped-models', false],
  ['export', true],
  ['import', true],
  ['share', false],
  ['bug', true],
  ['copy', false],
  ['name', true],
  ['session', false],
  ['changelog', false],
  ['hotkeys', false],
  ['fork', false],
  ['clone', false],
  ['trust', false],
  ['login', true],
  ['logout', false],
  ['new', false],
  ['compact', true],
  ['resume', false],
  ['reload', false],
  ['quit', false],
])

export interface ParsedSlashCommand {
  readonly command: string
  readonly hasArgs: boolean
}

export interface SlashGuardExtensionOptions {
  readonly terminalModule: () => TerminalModule | undefined
  readonly createWidget: (
    tuiModule: TerminalModule,
    notice: SlashGuardNotice
  ) => Exclude<Parameters<ExtensionUIContext['setWidget']>[1], undefined | string[]>
}

const SLASH_COMMAND_PATTERN = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/

const isWhitespaceCode = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12

export const parseSlashCommand = (text: string): ParsedSlashCommand | undefined => {
  const trimmed = text.trim()
  if (trimmed.length < 2 || trimmed.charCodeAt(0) !== 47) return undefined
  const second = trimmed.charCodeAt(1)
  if (second === 47 || second === 42 || isWhitespaceCode(second)) return undefined
  const match = SLASH_COMMAND_PATTERN.exec(trimmed)
  if (match === null) return undefined
  const command = match[1]
  if (command === undefined || command.length === 0) return undefined
  const args = match[2]
  return { command, hasArgs: args !== undefined && args.trim().length > 0 }
}

const maxSuggestionDistance = (length: number): number => {
  if (length <= 3) return 1
  if (length <= 6) return 2
  return 3
}

const boundedDamerauLevenshtein = (
  source: string,
  target: string,
  limit: number,
  prevPrev: Int32Array,
  prev: Int32Array,
  curr: Int32Array
): number => {
  const aLen = source.length
  const bLen = target.length
  if (Math.abs(aLen - bLen) > limit) return limit + 1
  if (aLen === 0) return bLen <= limit ? bLen : limit + 1
  if (bLen === 0) return aLen <= limit ? aLen : limit + 1

  for (let j = 0; j <= bLen; j += 1) {
    prevPrev[j] = 0
    prev[j] = j
  }

  for (let i = 1; i <= aLen; i += 1) {
    curr[0] = i
    let rowMin = i
    const aChar = source.charCodeAt(i - 1)
    for (let j = 1; j <= bLen; j += 1) {
      const bChar = target.charCodeAt(j - 1)
      const cost = aChar === bChar ? 0 : 1
      let best = (prev[j] ?? limit + 1) + 1
      const insert = (curr[j - 1] ?? limit + 1) + 1
      if (insert < best) best = insert
      const substitute = (prev[j - 1] ?? limit + 1) + cost
      if (substitute < best) best = substitute
      if (
        i > 1 &&
        j > 1 &&
        aChar === target.charCodeAt(j - 2) &&
        source.charCodeAt(i - 2) === bChar
      ) {
        const transpose = (prevPrev[j - 2] ?? limit + 1) + 1
        if (transpose < best) best = transpose
      }
      curr[j] = best
      if (best < rowMin) rowMin = best
    }
    if (rowMin > limit) return limit + 1
    for (let j = 0; j <= bLen; j += 1) {
      prevPrev[j] = prev[j] ?? limit + 1
      prev[j] = curr[j] ?? limit + 1
    }
  }
  return prev[bLen] ?? limit + 1
}

const SKILL_PREFIX = 'skill:'

export const suggestSlashCommand = (
  command: string,
  candidates: Iterable<string>
): string | undefined => {
  const normalized = command.toLowerCase()
  const hasColon = normalized.includes(':')
  const limit = maxSuggestionDistance(normalized.length)
  let bestCandidate: string | undefined
  let bestDistance = limit + 1
  let bestPenalty = 1
  let bestLengthDiff = Number.MAX_SAFE_INTEGER
  let capacity = 32
  let prevPrev = new Int32Array(capacity)
  let prev = new Int32Array(capacity)
  let curr = new Int32Array(capacity)

  const ensureScratch = (needed: number): void => {
    if (needed <= capacity) return
    while (capacity < needed) capacity *= 2
    prevPrev = new Int32Array(capacity)
    prev = new Int32Array(capacity)
    curr = new Int32Array(capacity)
  }

  for (const candidate of candidates) {
    if (candidate.length === 0 || candidate === command) continue
    const candidateNormalized = candidate.toLowerCase()
    const currentLimit = bestDistance <= limit ? bestDistance : limit
    const compareTarget =
      !hasColon && candidateNormalized.startsWith(SKILL_PREFIX)
        ? candidateNormalized.slice(SKILL_PREFIX.length)
        : candidateNormalized
    const penalty = compareTarget === candidateNormalized ? 0 : 1
    if (compareTarget.length === 0) continue
    ensureScratch(compareTarget.length + 1)
    const distance = boundedDamerauLevenshtein(
      normalized,
      compareTarget,
      currentLimit,
      prevPrev,
      prev,
      curr
    )
    if (distance > currentLimit) continue
    const lengthDiff = Math.abs(compareTarget.length - normalized.length)
    if (
      distance < bestDistance ||
      (distance === bestDistance && penalty < bestPenalty) ||
      (distance === bestDistance && penalty === bestPenalty && lengthDiff < bestLengthDiff) ||
      (distance === bestDistance &&
        penalty === bestPenalty &&
        lengthDiff === bestLengthDiff &&
        bestCandidate !== undefined &&
        candidate < bestCandidate)
    ) {
      bestCandidate = candidate
      bestDistance = distance
      bestPenalty = penalty
      bestLengthDiff = lengthDiff
    }
  }
  return bestCandidate
}

const allCandidates = function* (registered: Iterable<string>): Generator<string> {
  yield* BUILTIN_SLASH_COMMAND_ARGS.keys()
  yield* registered
}

const evaluateParsedSlashCommand = (
  parsed: ParsedSlashCommand,
  getRegisteredCommands: () => readonly string[]
): SlashGuardNotice | undefined => {
  const takesArgs = BUILTIN_SLASH_COMMAND_ARGS.get(parsed.command)
  if (takesArgs !== undefined) {
    return !takesArgs && parsed.hasArgs
      ? { kind: 'takes-no-args', command: parsed.command }
      : undefined
  }
  const registered = getRegisteredCommands()
  if (registered.includes(parsed.command)) return undefined
  const suggestion = suggestSlashCommand(parsed.command, allCandidates(registered))
  return suggestion === undefined
    ? { kind: 'unknown', command: parsed.command }
    : { kind: 'unknown', command: parsed.command, suggestion }
}

export const evaluateSlashCommand = (
  text: string,
  registeredCommands: readonly string[]
): SlashGuardNotice | undefined => {
  const parsed = parseSlashCommand(text)
  if (parsed === undefined) return undefined
  return evaluateParsedSlashCommand(parsed, () => registeredCommands)
}

const ESCAPE_CSI_U = '\u001b[27u'
const CTRL_C_CSI_U = '\u001b[99;5u'
const ENTER_CSI_U = '\u001b[13u'

export const isSlashGuardDismissKey = (data: string, terminalModule?: TerminalModule): boolean => {
  if (terminalModule !== undefined) {
    return (
      terminalModule.matchesKey(data, terminalModule.Key.escape) ||
      terminalModule.matchesKey(data, terminalModule.Key.ctrl('c')) ||
      terminalModule.matchesKey(data, terminalModule.Key.enter) ||
      terminalModule.matchesKey(data, terminalModule.Key.alt('enter'))
    )
  }
  return (
    data === '\u001b' ||
    data === ESCAPE_CSI_U ||
    data === '\x03' ||
    data === CTRL_C_CSI_U ||
    data === '\r' ||
    data === ENTER_CSI_U
  )
}

const plainNoticeText = (notice: SlashGuardNotice): string => {
  if (notice.kind === 'takes-no-args') {
    return `!  /${notice.command} takes no arguments`
  }
  if (notice.suggestion === undefined) {
    return `!  unknown command /${notice.command}`
  }
  return `!  unknown command /${notice.command} · did you mean /${notice.suggestion}?`
}

export const createSlashGuardExtension =
  (options: SlashGuardExtensionOptions): ExtensionFactory =>
  pi => {
    let activeUi: ExtensionUIContext | undefined
    let unsubscribeInput: (() => void) | undefined
    let visible = false

    const clearWidget = (): void => {
      unsubscribeInput?.()
      unsubscribeInput = undefined
      if (visible && activeUi !== undefined) {
        activeUi.setWidget(SLASH_GUARD_WIDGET, undefined)
      }
      visible = false
      activeUi = undefined
    }

    const showWidget = (ctx: ExtensionContext, notice: SlashGuardNotice): void => {
      const tuiModule = options.terminalModule()
      if (activeUi !== undefined && activeUi !== ctx.ui) clearWidget()
      activeUi = ctx.ui
      visible = true
      if (tuiModule === undefined) {
        ctx.ui.setWidget(SLASH_GUARD_WIDGET, [plainNoticeText(notice)], {
          placement: 'aboveEditor',
        })
      } else {
        ctx.ui.setWidget(SLASH_GUARD_WIDGET, options.createWidget(tuiModule, notice), {
          placement: 'aboveEditor',
        })
      }
      if (unsubscribeInput === undefined) {
        unsubscribeInput = ctx.ui.onTerminalInput(data => {
          if (isSlashGuardDismissKey(data, options.terminalModule())) clearWidget()
          return undefined
        })
      }
    }

    pi.on('session_start', () => {
      clearWidget()
    })

    pi.on('session_shutdown', () => {
      clearWidget()
    })

    pi.on('input', (event, ctx) => {
      if (event.source !== 'interactive' || !ctx.hasUI) return undefined
      const parsed = parseSlashCommand(event.text)
      if (parsed === undefined) {
        if (visible) clearWidget()
        return undefined
      }
      let commandsCache: readonly string[] | undefined
      const notice = evaluateParsedSlashCommand(parsed, () => {
        if (commandsCache === undefined) {
          const commands = pi.getCommands()
          if (commands.some(command => command.name === parsed.command)) {
            commandsCache = [parsed.command]
          } else {
            commandsCache = commands.map(command => command.name)
          }
        }
        return commandsCache
      })
      if (notice === undefined) {
        if (visible) clearWidget()
        return undefined
      }
      showWidget(ctx, notice)
      ctx.ui.setEditorText(event.text)
      return { action: 'handled' }
    })
  }
