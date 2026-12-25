import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { LeadProgramStatus } from '../core/program-status.ts'
import { oneLine, resolveProjectTitle } from './shared.ts'

const cleanSessionName = (value: unknown): string =>
  typeof value === 'string' ? oneLine(value).trim() : ''

export const createTerminalTitleExtension =
  (programStatus: LeadProgramStatus) =>
  (pi: ExtensionAPI): void => {
    const projectNameCache = new Map<string, string>()
    let active = false
    let projectName = 'dev'
    let sessionName = ''

    const lookupProject = (cwd: string): string => {
      const cached = projectNameCache.get(cwd)
      if (cached !== undefined) return cached
      const resolved = resolveProjectTitle(cwd)
      projectNameCache.set(cwd, resolved)
      return resolved
    }

    const syncLabel = (): void => {
      programStatus.setTitleLabel(sessionName || projectName)
    }

    pi.on('session_start', (_event, ctx) => {
      if (ctx.mode !== 'tui') return
      active = true
      sessionName = cleanSessionName(pi.getSessionName())
      projectName = lookupProject(ctx.cwd)
      syncLabel()
    })

    pi.on('session_info_changed', event => {
      if (!active) return
      sessionName = cleanSessionName(event.name)
      syncLabel()
    })

    pi.on('session_shutdown', () => {
      active = false
      projectName = 'dev'
      sessionName = ''
      programStatus.setTitleLabel(undefined)
    })
  }
