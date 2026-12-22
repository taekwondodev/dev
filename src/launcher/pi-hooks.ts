import type { AgentSessionRuntime, ExtensionUIContext } from '@earendil-works/pi-coding-agent'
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

export const silenceToolExpansionStatus = (mode: object): void => {
  const target = mode as { showStatus?: (message: string) => void }
  const { showStatus } = target
  if (typeof showStatus !== 'function') return
  target.showStatus = function (this: object, message: string) {
    if (!toolExpansionStatus.test(message)) showStatus.call(this, message)
  }
}

interface NoticeComponent {
  render(width: number): readonly string[]
  invalidate(): void
}

interface InteractiveChatHost {
  readonly chatContainer?: { readonly addChild: (component: NoticeComponent) => void }
  readonly ui?: { readonly requestRender: () => void }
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
  const host = mode as InteractiveChatHost
  if (
    typeof host.chatContainer?.addChild !== 'function' ||
    typeof host.ui?.requestRender !== 'function'
  ) {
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
  host.chatContainer.addChild(spacer)
  host.chatContainer.addChild(makeUpdateBorder(api, borderColor))
  host.chatContainer.addChild(body)
  host.chatContainer.addChild(makeUpdateBorder(api, borderColor))
  host.ui.requestRender()
}
