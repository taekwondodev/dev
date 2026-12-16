import { AsyncLocalStorage } from 'node:async_hooks'
import type {
  Extension as PiExtension,
  ExtensionRuntime as PiExtensionRuntime,
  LoadExtensionsResult,
} from '@earendil-works/pi-coding-agent'

const OMITTED_CHILD_EVENTS = new Set(['input', 'user_bash', 'resources_discover'])

const guardRuntimeProperty = <K extends keyof PiExtensionRuntime>(
  runtime: PiExtensionRuntime,
  key: K,
  onChild: (child: PiExtensionRuntime) => PiExtensionRuntime[K],
  scope: AsyncLocalStorage<PiExtensionRuntime>
): void => {
  let current = runtime[key]
  Object.defineProperty(runtime, key, {
    configurable: true,
    enumerable: true,
    get: () => {
      const child = scope.getStore()
      return child === undefined ? current : onChild(child)
    },
    set: (next: PiExtensionRuntime[K]) => {
      current = next
    },
  })
}

const readOnlyPendingNamespaces = (
  target: PiExtensionRuntime['pendingNamespaces']
): PiExtensionRuntime['pendingNamespaces'] => {
  const view: PiExtensionRuntime['pendingNamespaces'] = {
    get size() {
      return target.size
    },
    [Symbol.toStringTag]: 'Map',
    [Symbol.iterator]: () => target[Symbol.iterator](),
    entries: () => target.entries(),
    forEach: (callback, thisArg) => {
      for (const [key, value] of target) callback.call(thisArg, value, key, view)
    },
    get: key => target.get(key),
    has: key => target.has(key),
    keys: () => target.keys(),
    values: () => target.values(),
    set: () => view,
    delete: () => false,
    clear: () => undefined,
  }
  return view
}

const readOnlyMcpServers = (
  target: PiExtensionRuntime['mcpServers']
): PiExtensionRuntime['mcpServers'] =>
  new Proxy(target, {
    get(registry, prop): unknown {
      switch (prop) {
        case 'register':
        case 'unregister':
        case 'setChangeListener':
          return () => undefined
        case 'get':
          return (name: string) => registry.get(name)
        case 'list':
          return () => registry.list()
        default:
          return Reflect.get(registry, prop, registry)
      }
    },
  })

const guardKey =
  <K extends keyof PiExtensionRuntime>(
    key: K,
    onChild: (child: PiExtensionRuntime) => PiExtensionRuntime[K]
  ) =>
  (runtime: PiExtensionRuntime, scope: AsyncLocalStorage<PiExtensionRuntime>): void =>
    guardRuntimeProperty(runtime, key, onChild, scope)

const leaveUnguarded = (): void => undefined

const LEAD_RUNTIME_GUARDS: {
  readonly [K in keyof PiExtensionRuntime]: (
    runtime: PiExtensionRuntime,
    scope: AsyncLocalStorage<PiExtensionRuntime>
  ) => void
} = {
  assertActive: guardKey('assertActive', child => () => child.assertActive()),
  getActiveTools: guardKey('getActiveTools', child => () => child.getActiveTools()),
  getAllTools: guardKey('getAllTools', child => () => child.getAllTools()),
  getSettings: guardKey('getSettings', child => () => child.getSettings()),
  getThinkingLevel: guardKey('getThinkingLevel', child => () => child.getThinkingLevel()),
  getSessionName: guardKey('getSessionName', child => () => child.getSessionName()),
  getCommands: guardKey('getCommands', child => () => child.getCommands()),
  pendingNamespaces: guardKey('pendingNamespaces', child =>
    readOnlyPendingNamespaces(child.pendingNamespaces)
  ),
  mcpServers: guardKey('mcpServers', child => readOnlyMcpServers(child.mcpServers)),
  setActiveTools: guardKey('setActiveTools', () => () => undefined),
  sendMessage: guardKey('sendMessage', () => () => undefined),
  sendUserMessage: guardKey('sendUserMessage', () => () => undefined),
  appendEntry: guardKey('appendEntry', () => () => undefined),
  appendUsage: guardKey('appendUsage', () => () => undefined),
  setSessionName: guardKey('setSessionName', () => () => undefined),
  setLabel: guardKey('setLabel', () => () => undefined),
  setModel: guardKey('setModel', () => () => Promise.resolve(false)),
  setThinkingLevel: guardKey('setThinkingLevel', () => () => undefined),
  refreshTools: guardKey('refreshTools', () => () => undefined),
  registerProvider: guardKey('registerProvider', () => () => undefined),
  unregisterProvider: guardKey('unregisterProvider', () => () => undefined),
  registerNativeProvider: guardKey('registerNativeProvider', () => () => undefined),
  registerVirtualModel: guardKey('registerVirtualModel', () => () => undefined),
  unregisterVirtualModel: guardKey('unregisterVirtualModel', () => () => undefined),
  flagValues: leaveUnguarded,
  pendingProviderRegistrations: leaveUnguarded,
  pendingNativeProviderRegistrations: leaveUnguarded,
  pendingVirtualModelRegistrations: leaveUnguarded,
  createContext: leaveUnguarded,
  invalidate: leaveUnguarded,
  trackEventBusSubscription: leaveUnguarded,
  reportError: leaveUnguarded,
}

const guardLeadRuntime = (
  runtime: PiExtensionRuntime,
  scope: AsyncLocalStorage<PiExtensionRuntime>
): void => {
  for (const apply of Object.values(LEAD_RUNTIME_GUARDS)) apply(runtime, scope)
}

const isUserProviderExtension = (extension: PiExtension, paths: ReadonlySet<string>): boolean =>
  extension.sourceInfo.source !== 'sdk' &&
  extension.sourceInfo.scope === 'user' &&
  (paths.has(extension.resolvedPath) || paths.has(extension.path))

export interface ProviderExtensionForwarder {
  readonly record: (loaded: LoadExtensionsResult) => LoadExtensionsResult
  readonly forChild: (
    extensions: readonly PiExtension[],
    childRuntime: PiExtensionRuntime
  ) => readonly PiExtension[]
}

export const createProviderExtensionForwarder = (): ProviderExtensionForwarder => {
  const activePaths = new Set<string>()
  const childScope = new AsyncLocalStorage<PiExtensionRuntime>()
  const guardedRuntimes = new WeakSet<PiExtensionRuntime>()

  const record = (loaded: LoadExtensionsResult): LoadExtensionsResult => {
    const registered = new Set<string>()
    for (const registration of loaded.runtime.pendingProviderRegistrations)
      registered.add(registration.extensionPath)
    for (const registration of loaded.runtime.pendingNativeProviderRegistrations)
      registered.add(registration.extensionPath)
    for (const registration of loaded.runtime.pendingVirtualModelRegistrations)
      registered.add(registration.extensionPath)
    activePaths.clear()
    for (const extension of loaded.extensions) {
      if (!registered.has(extension.resolvedPath) && !registered.has(extension.path)) continue
      activePaths.add(extension.resolvedPath)
      activePaths.add(extension.path)
    }
    if (!guardedRuntimes.has(loaded.runtime)) {
      guardedRuntimes.add(loaded.runtime)
      guardLeadRuntime(loaded.runtime, childScope)
    }
    return loaded
  }

  const wrapForChild = (extension: PiExtension, childRuntime: PiExtensionRuntime): PiExtension => {
    const handlers: PiExtension['handlers'] = new Map()
    for (const [event, listeners] of extension.handlers) {
      if (OMITTED_CHILD_EVENTS.has(event)) continue
      handlers.set(
        event,
        listeners.map(
          listener =>
            (...args: unknown[]) =>
              childScope.run(childRuntime, () => listener(...args))
        )
      )
    }
    return {
      path: extension.path,
      resolvedPath: extension.resolvedPath,
      sourceInfo: extension.sourceInfo,
      handlers,
      tools: new Map(),
      commands: new Map(),
      shortcuts: new Map(),
      flags: new Map(),
      messageRenderers: new Map(),
      entryRenderers: new Map(),
      toolRenderers: [],
    }
  }

  return {
    record,
    forChild: (extensions, childRuntime) => {
      const selected: PiExtension[] = []
      for (const extension of extensions) {
        if (!isUserProviderExtension(extension, activePaths)) continue
        selected.push(wrapForChild(extension, childRuntime))
      }
      return selected
    },
  }
}
