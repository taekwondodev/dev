import type {
  AgentSessionRuntime,
  ExtensionUIContext,
  Theme,
} from '@earendil-works/pi-coding-agent'
import type { PiApi } from '../core/pi-runtime.ts'
import type { TerminalModule } from '../core/terminal-module.ts'
import type { DisposeForDev } from './session-end.ts'
import type * as LauncherSessionModules from './session-modules.ts'
import type { PendingUpdate } from './update-check.ts'

export interface PiRuntimeLifecycleBindings<Runtime extends AgentSessionRuntime> {
  readonly fenceCompactionDisposal: (runtime: Runtime) => void
  readonly parkSessionEnd: (runtime: Runtime) => DisposeForDev
  readonly bindWorkspaceHost?: (runtime: Runtime) => void
  readonly bindSessionGuard: (runtime: Runtime) => void
}

export const bindPiRuntimeLifecycle = <Runtime extends AgentSessionRuntime>(
  runtime: Runtime,
  bindings: PiRuntimeLifecycleBindings<Runtime>
): { readonly runtime: Runtime; readonly dispose: DisposeForDev } => {
  bindings.fenceCompactionDisposal(runtime)
  const dispose = bindings.parkSessionEnd(runtime)
  bindings.bindWorkspaceHost?.(runtime)
  bindings.bindSessionGuard(runtime)
  return { runtime, dispose }
}

const toolExpansionStatus = /^Tool output: (?:expanded|collapsed)$/

export const filterToolExpansionStatus = (message: string): boolean =>
  !toolExpansionStatus.test(message)

interface NoticeComponent {
  render(width: number): readonly string[]
  invalidate(): void
}

interface InteractiveNoticeHost {
  readonly appendChatNotice?: (components: readonly NoticeComponent[]) => void
}

interface InteractiveBorderHost {
  isBashMode?: boolean
  editor?: { borderColor?: (text: string) => string }
  activeStatusIndicator?: { invalidate(): void }
  ui?: { requestRender(): void }
  updateEditorBorderColor?: () => void
}

export const installYoloEditorBorder = (
  mode: object,
  theme: Pick<Theme, 'fg'> | undefined
): void => {
  if (theme === undefined) return
  const host = mode as InteractiveBorderHost
  const original = host.updateEditorBorderColor
  if (typeof original !== 'function') return
  const yoloBorder = (text: string): string => theme.fg('warning', text)
  const apply = (): void => {
    original.call(mode)
    if (!host.isBashMode && host.editor !== undefined) {
      host.editor.borderColor = yoloBorder
      host.activeStatusIndicator?.invalidate()
      host.ui?.requestRender()
    }
  }
  host.updateEditorBorderColor = apply
  if (!host.isBashMode && host.editor !== undefined) host.editor.borderColor = yoloBorder
}

const makeUpdateBorder = (api: PiApi, borderColor: (text: string) => string): NoticeComponent =>
  typeof api.DynamicBorder === 'function'
    ? new api.DynamicBorder(borderColor)
    : {
        render: width => [borderColor('─'.repeat(Math.max(1, width)))],
        invalidate: () => undefined,
      }

export const showUpdateNotice = (
  mode: object,
  api: PiApi,
  update: PendingUpdate,
  uiContext: ExtensionUIContext | undefined,
  tui: TerminalModule | undefined,
  formatUpdateNoticeText: typeof LauncherSessionModules.formatUpdateNoticeText,
  renderUpdateNoticeLines: typeof LauncherSessionModules.renderUpdateNoticeLines
): void => {
  if (uiContext === undefined) return
  const host = mode as InteractiveNoticeHost
  if (typeof host.appendChatNotice !== 'function') {
    uiContext.notify(formatUpdateNoticeText(update), 'info')
    return
  }
  const borderColor = (text: string) => uiContext.theme.fg('accent', text)
  const spacer: NoticeComponent =
    tui === undefined ? { render: () => [''], invalidate: () => undefined } : new tui.Spacer(1)
  const body: NoticeComponent = {
    render: width => renderUpdateNoticeLines(update, uiContext.theme, width, tui?.wrapTextWithAnsi),
    invalidate: () => undefined,
  }
  host.appendChatNotice([
    spacer,
    makeUpdateBorder(api, borderColor),
    body,
    makeUpdateBorder(api, borderColor),
  ])
}
