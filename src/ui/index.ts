import type { InlineExtension } from '@earendil-works/pi-coding-agent'
import type { PiApi } from '../core/pi-runtime.ts'
import type { LeadProgramStatus } from '../core/program-status.ts'
import type { TerminalModule } from '../core/terminal-module.ts'
import { createFooterExtension } from './footer/index.ts'
import { createHeaderExtension } from './header.ts'
import { createHushExtension } from './hush/index.ts'
import { createTerminalTitleExtension } from './title.ts'

export {
  createSlashGuardWidget,
  renderSlashGuardNotice,
  type SlashGuardNotice,
} from './slash-guard.ts'

export type VisualExtension = Extract<InlineExtension, { readonly factory: unknown }>

export interface VisualExtensionsOptions {
  readonly api: PiApi
  readonly terminalModule: () => TerminalModule | undefined
  readonly programStatus: LeadProgramStatus
  readonly logoPath?: string
  readonly sandboxMode?: 'teca' | 'no-sandbox' | 'broad-root'
}

export const UI_TITLE_EXTENSION = 'dev:ui-title'
export const UI_HEADER_EXTENSION = 'dev:ui-header'
export const UI_FOOTER_EXTENSION = 'dev:ui-footer'
export const UI_HUSH_EXTENSION = 'dev:ui-hush'

export const createVisualExtensions = (
  options: VisualExtensionsOptions
): readonly VisualExtension[] => [
  { name: UI_TITLE_EXTENSION, factory: createTerminalTitleExtension(options.programStatus) },
  {
    name: UI_HEADER_EXTENSION,
    factory: createHeaderExtension({
      terminalModule: options.terminalModule,
      ...(options.logoPath === undefined ? {} : { logoPath: options.logoPath }),
      ...(options.sandboxMode === undefined ? {} : { sandboxMode: options.sandboxMode }),
    }),
  },
  {
    name: UI_FOOTER_EXTENSION,
    factory: createFooterExtension(options.terminalModule, options.sandboxMode),
  },
  {
    name: UI_HUSH_EXTENSION,
    factory: createHushExtension({
      api: options.api,
      terminalModule: options.terminalModule,
      programStatus: options.programStatus,
    }),
  },
]
