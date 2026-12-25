import { join } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type * as PiTui from '@earendil-works/pi-tui'
import { INSTALLATION_ROOT } from './installation-root.ts'

export type TerminalModule = Pick<
  typeof PiTui,
  | 'Box'
  | 'Key'
  | 'ProcessTerminal'
  | 'Spacer'
  | 'Text'
  | 'allocateImageId'
  | 'backgroundAnsi'
  | 'colorToOkhsl'
  | 'getCapabilities'
  | 'getCellDimensions'
  | 'getKeybindings'
  | 'hyperlink'
  | 'isViewportTUI'
  | 'matchesKey'
  | 'okhslColor'
  | 'renderImage'
  | 'sliceByColumn'
  | 'truncateToWidth'
  | 'visibleWidth'
  | 'wrapTextWithAnsi'
>

export const TERMINAL_MODULE_REQUEST = 'dev/terminal-module'

export type TerminalModuleAnswer = (terminalModule: TerminalModule) => void

export interface TerminalModuleSource {
  readonly answeringExtensionPath: string
  readonly askingExtension: (pi: ExtensionAPI) => void
  readonly current: () => TerminalModule | undefined
}

export const makeTerminalModuleSource = (): TerminalModuleSource => {
  let terminalModule: TerminalModule | undefined
  const answer: TerminalModuleAnswer = answered => {
    terminalModule = answered
  }
  return {
    answeringExtensionPath: join(INSTALLATION_ROOT, 'src', 'core', 'terminal-module-extension.ts'),
    askingExtension: pi => {
      pi.events.emit(TERMINAL_MODULE_REQUEST, answer)
    },
    current: () => terminalModule,
  }
}
