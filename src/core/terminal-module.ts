import type * as PiTui from '@earendil-works/pi-tui'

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

export interface TerminalModuleSource {
  readonly current: () => TerminalModule | undefined
}

export const makeTerminalModuleSource = (
  terminalModule?: TerminalModule
): TerminalModuleSource => ({
  current: () => terminalModule,
})
