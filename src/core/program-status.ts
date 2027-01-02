import type * as PiTui from '@earendil-works/pi-tui'

type ProgramStatus = PiTui.ProgramStatus
type StatusTerminal = Pick<PiTui.Terminal, 'setProgramStatus'> &
  Partial<Pick<PiTui.Terminal, 'setTitle'>>

export type RestingState =
  | { readonly state: 'done' }
  | { readonly state: 'working' }
  | { readonly state: 'blocked'; readonly message: string }

export interface LeadProgramStatus {
  readonly attach: <T extends StatusTerminal>(terminal: T) => T
  readonly observe: (resting: () => RestingState) => void
  readonly observeActive: (active: () => RestingState | undefined) => void
  readonly changed: () => void
  readonly setTitleLabel: (label: string | undefined) => void
  readonly isBlocked: () => boolean
  readonly onBlockedChange: (listener: (blocked: boolean) => void) => () => void
}

const DONE: RestingState = { state: 'done' }
const NO_ACTIVE = (): RestingState | undefined => undefined
const DEFAULT_TITLE = 'dev'
const MAX_TITLE_LENGTH = 40
const CONTROL_CHARS = /\p{Cc}/gu

const sameRest = (left: RestingState, right: RestingState): boolean =>
  left.state === right.state &&
  (left.state !== 'blocked' || (right.state === 'blocked' && left.message === right.message))

const sanitizeTitleLabel = (raw: string): string => {
  const safe = raw.replace(CONTROL_CHARS, ' ').trim()
  const chosen = safe.length === 0 ? DEFAULT_TITLE : safe
  return chosen.length <= MAX_TITLE_LENGTH ? chosen : `${chosen.slice(0, MAX_TITLE_LENGTH - 3)}...`
}

const titleGlyph = (state: ProgramStatus['state'] | undefined): string => {
  if (state === 'working' || state === 'blocked') return '●'
  if (state === 'done') return '✓'
  return '○'
}

const effectiveStatus = (status: ProgramStatus, rest: RestingState): ProgramStatus => {
  if (rest.state === 'done') return status
  if (rest.state === 'working') return { ...status, state: 'working' }
  return { ...status, state: 'blocked', message: rest.message }
}

export const makeLeadProgramStatus = (): LeadProgramStatus => {
  let resting = (): RestingState => DONE
  let active: () => RestingState | undefined = NO_ACTIVE
  let report: ((status: ProgramStatus) => void) | undefined
  let writeTitle: ((title: string) => void) | undefined
  let requested: ProgramStatus | undefined
  let shown: RestingState = DONE
  let effectiveState: ProgramStatus['state'] | undefined
  let titleLabel: string | undefined
  let lastTitle: string | undefined
  let reconsidering = false
  const blockedListeners = new Set<(blocked: boolean) => void>()

  const emitTitle = (force = false): void => {
    if (titleLabel === undefined || writeTitle === undefined) return
    const next = `${titleGlyph(effectiveState)} | ${titleLabel}`
    if (!force && next === lastTitle) return
    lastTitle = next
    writeTitle(next)
  }

  const show = (status: ProgramStatus): void => {
    const resolved = effectiveStatus(status, shown)
    const wasBlocked = effectiveState === 'blocked'
    effectiveState = resolved.state
    const nowBlocked = effectiveState === 'blocked'
    report?.(resolved)
    emitTitle()
    if (wasBlocked !== nowBlocked && blockedListeners.size > 0) {
      for (const listener of blockedListeners) listener(nowBlocked)
    }
  }

  const overrideFor = (status: ProgramStatus): RestingState => {
    if (status.state === 'done') return resting()
    if (status.state === 'working') return active() ?? DONE
    return DONE
  }

  const reconsider = (): void => {
    reconsidering = false
    if (requested === undefined) return
    const next = overrideFor(requested)
    if (sameRest(next, shown)) return
    shown = next
    show(requested)
  }

  return {
    attach: terminal => {
      report = terminal.setProgramStatus.bind(terminal)
      const originalSetTitle = terminal.setTitle?.bind(terminal)
      writeTitle = originalSetTitle
      terminal.setProgramStatus = status => {
        requested = status
        shown = overrideFor(status)
        show(status)
      }
      if (originalSetTitle !== undefined) {
        terminal.setTitle = title => {
          if (titleLabel === undefined) {
            lastTitle = undefined
            originalSetTitle(title)
            return
          }
          emitTitle()
        }
        emitTitle(true)
      }
      return terminal
    },
    observe: next => {
      resting = next
    },
    observeActive: next => {
      active = next
    },
    changed: () => {
      if (reconsidering) return
      reconsidering = true
      setImmediate(reconsider)
    },
    setTitleLabel: label => {
      if (label === undefined) {
        titleLabel = undefined
        lastTitle = undefined
        return
      }
      titleLabel = sanitizeTitleLabel(label)
      emitTitle()
    },
    isBlocked: () => effectiveState === 'blocked',
    onBlockedChange: listener => {
      blockedListeners.add(listener)
      return () => {
        blockedListeners.delete(listener)
      }
    },
  }
}
