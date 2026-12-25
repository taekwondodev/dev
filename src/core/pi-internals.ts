import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { isContextOverflow, normalizeContext } from '@earendil-works/pi-ai'
import type * as CodemodeSource from '@earendil-works/pi-codemode/source'
import type * as PiTui from '@earendil-works/pi-tui'
import type * as NativeCompaction from '../../.dev/pi-release/packages/coding-agent/dist/core/compaction/compaction.js'
import type * as PiAuthStorage from '../../.dev/pi-release/packages/coding-agent/dist/core/auth-storage.js'
import type * as PiPackageManager from '../../.dev/pi-release/packages/coding-agent/dist/core/package-manager.js'
import type * as PiProjectTrust from '../../.dev/pi-release/packages/coding-agent/dist/core/project-trust.js'
import type * as PiSettingsManager from '../../.dev/pi-release/packages/coding-agent/dist/core/settings-manager.js'
import type * as VirtualModels from '../../.dev/pi-release/packages/coding-agent/dist/core/virtual-models.js'
import type * as PiMcpConfig from '../../.dev/pi-release/packages/coding-agent/dist/extensions/mcp/config.js'
import type * as PiMcpOAuth from '../../.dev/pi-release/packages/coding-agent/dist/extensions/mcp/oauth.js'
import type * as PiTheme from '../../.dev/pi-release/packages/coding-agent/dist/modes/interactive/theme/theme.js'
import { PiError, importPiModule } from './pi-runtime.ts'

export const PI_VIRTUAL_MODEL_API: typeof VirtualModels.VIRTUAL_MODEL_API = 'pi-virtual'

export interface PiInternalContract {
  readonly id: string
  readonly relativePath: string
  readonly requiredExports: readonly string[]
}

const CONTRACTS = {
  compaction: {
    id: 'compaction',
    relativePath: 'dist/dev-bundle/compaction.js',
    requiredExports: [
      'compact',
      'completeSummarization',
      'estimateProjectedContextTokens',
      'getSummarizationFailure',
      'prepareCompaction',
      'isContextOverflow',
      'normalizeContext',
    ],
  },
  codemodeSource: {
    id: 'codemode-source',
    relativePath: 'dist/dev-bundle/index.js',
    requiredExports: ['parseCodemodeSource'],
  },
  projectTrust: {
    id: 'project-trust',
    relativePath: 'dist/dev-bundle/project-trust.js',
    requiredExports: ['resolveProjectTrusted'],
  },
  mcpInternals: {
    id: 'mcp-internals',
    relativePath: 'dist/dev-bundle/mcp-internals.js',
    requiredExports: ['loadMcpConfig', 'McpOAuthCredentialStore', 'FileAuthStorageBackend'],
  },
  tui: {
    id: 'tui',
    relativePath: 'dist/dev-bundle/tui.js',
    requiredExports: [
      'InteractiveMode',
      'AssistantMessageComponent',
      'CustomMessageComponent',
      'ToolExecutionComponent',
      'DynamicBorder',
      'getSelectListTheme',
      'initTheme',
      'theme',
      'tui',
    ],
  },
  packageManager: {
    id: 'package-manager',
    relativePath: 'dist/dev-bundle/package-manager.js',
    requiredExports: ['DefaultPackageManager', 'SettingsManager', 'getAgentDir'],
  },
} as const satisfies Record<string, PiInternalContract>

export const PI_INTERNAL_CONTRACTS: readonly PiInternalContract[] = Object.values(CONTRACTS)

export type PiCompactionPreparation = NativeCompaction.CompactionPreparation
export type PiCompactionResult = NativeCompaction.CompactionResult

export type PiCompactionInternals = Pick<
  typeof NativeCompaction,
  | 'compact'
  | 'completeSummarization'
  | 'estimateProjectedContextTokens'
  | 'getSummarizationFailure'
  | 'prepareCompaction'
>

export interface PiAiCompactionHelpers {
  readonly isContextOverflow: typeof isContextOverflow
  readonly normalizeContext: typeof normalizeContext
}

export type ParseCodemodeSource = typeof CodemodeSource.parseCodemodeSource
export type ParsedCodemodeSource = CodemodeSource.ParsedCodemodeSource
export type ResolveProjectTrusted = typeof PiProjectTrust.resolveProjectTrusted

export interface PiMcpInternals {
  readonly loadMcpConfig: typeof PiMcpConfig.loadMcpConfig
  readonly McpOAuthCredentialStore: typeof PiMcpOAuth.McpOAuthCredentialStore
  readonly FileAuthStorageBackend: typeof PiAuthStorage.FileAuthStorageBackend
}

export type PiPickerTheme = Pick<typeof PiTheme, 'getSelectListTheme' | 'initTheme' | 'theme'>

export interface PiPickerModules {
  readonly tui: typeof PiTui
  readonly theme: PiPickerTheme
}

export interface PiPackageManagerModules {
  readonly DefaultPackageManager: typeof PiPackageManager.DefaultPackageManager
  readonly SettingsManager: typeof PiSettingsManager.SettingsManager
  readonly getAgentDir: () => string
}

const PICKER_TUI_EXPORTS = [
  'Container',
  'Input',
  'ProcessTerminal',
  'SelectList',
  'Spacer',
  'TruncatedText',
  'TuiMainScreen',
  'fuzzyFilter',
  'getKeybindings',
  'truncateToWidth',
  'visibleWidth',
] as const

const requireFunctions = (
  moduleObject: Record<string, unknown>,
  names: readonly string[],
  description: string
): void => {
  for (const name of names) {
    if (typeof moduleObject[name] !== 'function')
      throw new PiError({ message: `Installed Pi does not provide ${description} (${name})` })
  }
}

const requireDefined = (
  moduleObject: Record<string, unknown>,
  names: readonly string[],
  description: string
): void => {
  for (const name of names) {
    if (moduleObject[name] === undefined)
      throw new PiError({ message: `Installed Pi does not provide ${description} (${name})` })
  }
}

interface CompactionBundle extends PiCompactionInternals, PiAiCompactionHelpers {}

const cachedCompaction = new Map<string, PiCompactionInternals>()
const pendingCompaction = new Map<string, Promise<PiCompactionInternals>>()

export const getCachedPiCompactionInternals = (
  packageRoot: string
): PiCompactionInternals | undefined => cachedCompaction.get(packageRoot)

export const loadPiCompactionInternals = (packageRoot: string): Promise<PiCompactionInternals> => {
  const ready = cachedCompaction.get(packageRoot)
  if (ready !== undefined) return Promise.resolve(ready)
  const existing = pendingCompaction.get(packageRoot)
  if (existing !== undefined) return existing
  const modulePath = join(packageRoot, CONTRACTS.compaction.relativePath)
  const pending = importPiModule<CompactionBundle>(modulePath)
    .then(loaded => {
      requireFunctions(
        loaded as unknown as Record<string, unknown>,
        [
          'compact',
          'completeSummarization',
          'estimateProjectedContextTokens',
          'getSummarizationFailure',
          'prepareCompaction',
        ],
        'native Pi compaction'
      )
      const internals: PiCompactionInternals = {
        compact: loaded.compact,
        completeSummarization: loaded.completeSummarization,
        estimateProjectedContextTokens: loaded.estimateProjectedContextTokens,
        getSummarizationFailure: loaded.getSummarizationFailure,
        prepareCompaction: loaded.prepareCompaction,
      }
      cachedCompaction.set(packageRoot, internals)
      return internals
    })
    .catch((cause: unknown) => {
      if (cause instanceof PiError) throw cause
      throw new PiError({ message: 'Cannot load native Pi compaction', cause })
    })
    .finally(() => {
      pendingCompaction.delete(packageRoot)
    })
  pendingCompaction.set(packageRoot, pending)
  return pending
}

const cachedPiAiHelpers = new Map<string, PiAiCompactionHelpers>()
const pendingPiAiHelpers = new Map<string, Promise<PiAiCompactionHelpers | undefined>>()

export const getCachedPiAiCompactionHelpers = (
  packageRoot: string
): PiAiCompactionHelpers | undefined => cachedPiAiHelpers.get(packageRoot)

export const loadPiAiCompactionHelpers = (
  packageRoot: string
): Promise<PiAiCompactionHelpers | undefined> => {
  const ready = cachedPiAiHelpers.get(packageRoot)
  if (ready !== undefined) return Promise.resolve(ready)
  const existing = pendingPiAiHelpers.get(packageRoot)
  if (existing !== undefined) return existing
  const modulePath = join(packageRoot, CONTRACTS.compaction.relativePath)
  if (!existsSync(modulePath)) return Promise.resolve(undefined)
  const pending = importPiModule<Partial<CompactionBundle>>(modulePath)
    .then(loaded => {
      const { isContextOverflow: checkOverflow, normalizeContext: normalize } = loaded
      if (typeof checkOverflow !== 'function')
        throw new PiError({
          message:
            'Installed Pi does not provide Pi compaction overflow detection (isContextOverflow)',
        })
      if (typeof normalize !== 'function')
        throw new PiError({
          message:
            'Installed Pi does not provide Pi compaction transcript normalization (normalizeContext)',
        })
      const helpers: PiAiCompactionHelpers = {
        isContextOverflow: checkOverflow,
        normalizeContext: normalize,
      }
      cachedPiAiHelpers.set(packageRoot, helpers)
      return helpers
    })
    .catch((cause: unknown) => {
      if (cause instanceof PiError) throw cause
      throw new PiError({ message: 'Cannot load Pi compaction helpers', cause })
    })
    .finally(() => {
      pendingPiAiHelpers.delete(packageRoot)
    })
  pendingPiAiHelpers.set(packageRoot, pending)
  return pending
}

const cachedCodemodeParsers = new Map<string, ParseCodemodeSource>()
const pendingCodemodeParsers = new Map<string, Promise<ParseCodemodeSource>>()

export const getCachedPiCodemodeParser = (packageRoot: string): ParseCodemodeSource | undefined =>
  cachedCodemodeParsers.get(packageRoot)

export const loadPiCodemodeParser = (packageRoot: string): Promise<ParseCodemodeSource> => {
  const ready = cachedCodemodeParsers.get(packageRoot)
  if (ready !== undefined) return Promise.resolve(ready)
  const existing = pendingCodemodeParsers.get(packageRoot)
  if (existing !== undefined) return existing
  const sourcePath = join(packageRoot, CONTRACTS.codemodeSource.relativePath)
  const pending = importPiModule<{ readonly parseCodemodeSource?: ParseCodemodeSource }>(sourcePath)
    .then(({ parseCodemodeSource }) => {
      if (typeof parseCodemodeSource !== 'function')
        throw new PiError({
          message: 'Installed Pi does not provide codemode source parsing',
        })
      cachedCodemodeParsers.set(packageRoot, parseCodemodeSource)
      return parseCodemodeSource
    })
    .catch((cause: unknown) => {
      if (cause instanceof PiError) throw cause
      throw new PiError({ message: 'Cannot load Pi codemode source parsing', cause })
    })
    .finally(() => {
      pendingCodemodeParsers.delete(packageRoot)
    })
  pendingCodemodeParsers.set(packageRoot, pending)
  return pending
}

const cachedTrustResolvers = new Map<string, ResolveProjectTrusted>()
const pendingTrustResolvers = new Map<string, Promise<ResolveProjectTrusted>>()

export const loadPiProjectTrustResolver = (packageRoot: string): Promise<ResolveProjectTrusted> => {
  const ready = cachedTrustResolvers.get(packageRoot)
  if (ready !== undefined) return Promise.resolve(ready)
  const existing = pendingTrustResolvers.get(packageRoot)
  if (existing !== undefined) return existing
  const trustPath = join(packageRoot, CONTRACTS.projectTrust.relativePath)
  const pending = importPiModule<{ readonly resolveProjectTrusted?: ResolveProjectTrusted }>(
    trustPath
  )
    .then(({ resolveProjectTrusted }) => {
      if (typeof resolveProjectTrusted !== 'function')
        throw new PiError({ message: 'Installed Pi does not provide project trust resolution' })
      cachedTrustResolvers.set(packageRoot, resolveProjectTrusted)
      return resolveProjectTrusted
    })
    .catch((cause: unknown) => {
      if (cause instanceof PiError) throw cause
      throw new PiError({ message: 'Cannot load Pi project trust resolution', cause })
    })
    .finally(() => {
      pendingTrustResolvers.delete(packageRoot)
    })
  pendingTrustResolvers.set(packageRoot, pending)
  return pending
}

const cachedMcpInternals = new Map<string, PiMcpInternals>()
const pendingMcpInternals = new Map<string, Promise<PiMcpInternals>>()

export const loadPiMcpInternals = (packageRoot: string): Promise<PiMcpInternals> => {
  const ready = cachedMcpInternals.get(packageRoot)
  if (ready !== undefined) return Promise.resolve(ready)
  const existing = pendingMcpInternals.get(packageRoot)
  if (existing !== undefined) return existing
  const mcpPath = join(packageRoot, CONTRACTS.mcpInternals.relativePath)
  const pending = importPiModule<PiMcpInternals>(mcpPath)
    .then(loaded => {
      requireFunctions(
        loaded as unknown as Record<string, unknown>,
        CONTRACTS.mcpInternals.requiredExports,
        'Pi MCP internals'
      )
      const internals: PiMcpInternals = {
        loadMcpConfig: loaded.loadMcpConfig,
        McpOAuthCredentialStore: loaded.McpOAuthCredentialStore,
        FileAuthStorageBackend: loaded.FileAuthStorageBackend,
      }
      cachedMcpInternals.set(packageRoot, internals)
      return internals
    })
    .catch((cause: unknown) => {
      if (cause instanceof PiError) throw cause
      throw new PiError({ message: 'Cannot load Pi MCP internals', cause })
    })
    .finally(() => {
      pendingMcpInternals.delete(packageRoot)
    })
  pendingMcpInternals.set(packageRoot, pending)
  return pending
}

interface TuiBundle extends PiPickerTheme {
  readonly tui?: typeof PiTui
}

export const loadPiPickerModules = async (packageRoot: string): Promise<PiPickerModules> => {
  try {
    const loaded = await importPiModule<TuiBundle>(join(packageRoot, CONTRACTS.tui.relativePath))
    const { tui } = loaded
    if (typeof tui !== 'object' || tui === null)
      throw new PiError({ message: 'Installed Pi does not provide Pi terminal interface (tui)' })
    requireFunctions(
      tui as unknown as Record<string, unknown>,
      PICKER_TUI_EXPORTS,
      'Pi terminal interface'
    )
    requireFunctions(
      loaded as unknown as Record<string, unknown>,
      ['getSelectListTheme', 'initTheme'],
      'Pi theme interface'
    )
    requireDefined(loaded as unknown as Record<string, unknown>, ['theme'], 'Pi theme instance')
    return {
      tui,
      theme: {
        getSelectListTheme: loaded.getSelectListTheme,
        initTheme: loaded.initTheme,
        theme: loaded.theme,
      },
    }
  } catch (cause: unknown) {
    if (cause instanceof PiError) throw cause
    throw new PiError({ message: 'Cannot load Pi terminal picker modules', cause })
  }
}

export const loadPiPackageManager = async (
  packageRoot: string
): Promise<PiPackageManagerModules> => {
  try {
    const loaded = await importPiModule<PiPackageManagerModules>(
      join(packageRoot, CONTRACTS.packageManager.relativePath)
    )
    requireFunctions(
      loaded as unknown as Record<string, unknown>,
      CONTRACTS.packageManager.requiredExports,
      'Pi package manager'
    )
    return {
      DefaultPackageManager: loaded.DefaultPackageManager,
      SettingsManager: loaded.SettingsManager,
      getAgentDir: loaded.getAgentDir,
    }
  } catch (cause: unknown) {
    if (cause instanceof PiError) throw cause
    throw new PiError({ message: 'Cannot load Pi package manager modules', cause })
  }
}
