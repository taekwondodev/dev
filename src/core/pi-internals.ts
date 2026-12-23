import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { isContextOverflow, normalizeContext } from '@earendil-works/pi-ai'
import type * as CodemodeSource from '@earendil-works/pi-codemode/source'
import type * as PiTui from '@earendil-works/pi-tui'
import type * as NativeCompaction from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js'
import type * as PiAuthStorage from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js'
import type * as PiProjectTrust from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/project-trust.js'
import type * as VirtualModels from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/virtual-models.js'
import type * as PiMcpConfig from '../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/config.js'
import type * as PiMcpOAuth from '../../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/oauth.js'
import type * as PiTheme from '../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js'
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
    relativePath: 'dist/core/compaction/compaction.js',
    requiredExports: [
      'completeSummarization',
      'estimateProjectedContextTokens',
      'getSummarizationFailure',
      'prepareCompaction',
    ],
  },
  piAiOverflow: {
    id: 'pi-ai-overflow',
    relativePath: '../pi-ai/dist/utils/overflow.js',
    requiredExports: ['isContextOverflow'],
  },
  piAiTranscript: {
    id: 'pi-ai-transcript',
    relativePath: '../pi-ai/dist/utils/transcript.js',
    requiredExports: ['normalizeContext'],
  },
  piCodemodeSource: {
    id: 'pi-codemode-source',
    relativePath: '../pi-codemode/dist/source.js',
    requiredExports: ['parseCodemodeSource'],
  },
  projectTrust: {
    id: 'project-trust',
    relativePath: 'dist/core/project-trust.js',
    requiredExports: ['resolveProjectTrusted'],
  },
  mcpConfig: {
    id: 'mcp-config',
    relativePath: 'dist/extensions/mcp/config.js',
    requiredExports: ['loadMcpConfig'],
  },
  mcpOAuth: {
    id: 'mcp-oauth',
    relativePath: 'dist/extensions/mcp/oauth.js',
    requiredExports: ['McpOAuthCredentialStore'],
  },
  authStorage: {
    id: 'auth-storage',
    relativePath: 'dist/core/auth-storage.js',
    requiredExports: ['FileAuthStorageBackend'],
  },
  pickerTui: {
    id: 'picker-tui',
    relativePath: '../pi-tui/dist/index.js',
    requiredExports: [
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
    ],
  },
  pickerTheme: {
    id: 'picker-theme',
    relativePath: 'dist/modes/interactive/theme/theme.js',
    requiredExports: ['getSelectListTheme', 'initTheme', 'theme'],
  },
} as const satisfies Record<string, PiInternalContract>

export const PI_INTERNAL_CONTRACTS: readonly PiInternalContract[] = Object.values(CONTRACTS)

export type PiCompactionPreparation = NativeCompaction.CompactionPreparation
export type PiCompactionResult = NativeCompaction.CompactionResult

export type PiCompactionInternals = Pick<
  typeof NativeCompaction,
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
  const pending = importPiModule<typeof NativeCompaction>(modulePath)
    .then(loaded => {
      requireFunctions(
        loaded as unknown as Record<string, unknown>,
        CONTRACTS.compaction.requiredExports,
        'native Pi compaction'
      )
      const internals: PiCompactionInternals = {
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
  const overflowPath = join(packageRoot, CONTRACTS.piAiOverflow.relativePath)
  const transcriptPath = join(packageRoot, CONTRACTS.piAiTranscript.relativePath)
  if (!existsSync(overflowPath) || !existsSync(transcriptPath)) return Promise.resolve(undefined)
  const pending = Promise.all([
    importPiModule<{ readonly isContextOverflow?: typeof isContextOverflow }>(overflowPath),
    importPiModule<{ readonly normalizeContext?: typeof normalizeContext }>(transcriptPath),
  ])
    .then(([overflow, transcript]) => {
      const { isContextOverflow: checkOverflow } = overflow
      const { normalizeContext: normalize } = transcript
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
  const sourcePath = join(packageRoot, CONTRACTS.piCodemodeSource.relativePath)
  const pending = importPiModule<typeof CodemodeSource>(sourcePath)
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
  const pending = importPiModule<typeof PiProjectTrust>(trustPath)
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
  const pending = Promise.all([
    importPiModule<typeof PiMcpConfig>(join(packageRoot, CONTRACTS.mcpConfig.relativePath)),
    importPiModule<typeof PiMcpOAuth>(join(packageRoot, CONTRACTS.mcpOAuth.relativePath)),
    importPiModule<typeof PiAuthStorage>(join(packageRoot, CONTRACTS.authStorage.relativePath)),
  ])
    .then(([config, oauth, authStorage]) => {
      requireFunctions(
        config as unknown as Record<string, unknown>,
        CONTRACTS.mcpConfig.requiredExports,
        'Pi MCP configuration'
      )
      requireFunctions(
        oauth as unknown as Record<string, unknown>,
        CONTRACTS.mcpOAuth.requiredExports,
        'Pi MCP OAuth store'
      )
      requireFunctions(
        authStorage as unknown as Record<string, unknown>,
        CONTRACTS.authStorage.requiredExports,
        'Pi auth storage backend'
      )
      const internals: PiMcpInternals = {
        loadMcpConfig: config.loadMcpConfig,
        McpOAuthCredentialStore: oauth.McpOAuthCredentialStore,
        FileAuthStorageBackend: authStorage.FileAuthStorageBackend,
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

export const loadPiPickerModules = async (packageRoot: string): Promise<PiPickerModules> => {
  try {
    const [tui, theme] = await Promise.all([
      importPiModule<typeof PiTui>(join(packageRoot, CONTRACTS.pickerTui.relativePath)),
      importPiModule<typeof PiTheme>(join(packageRoot, CONTRACTS.pickerTheme.relativePath)),
    ])
    requireFunctions(
      tui as unknown as Record<string, unknown>,
      CONTRACTS.pickerTui.requiredExports,
      'Pi terminal interface'
    )
    requireFunctions(
      theme as unknown as Record<string, unknown>,
      ['getSelectListTheme', 'initTheme'],
      'Pi theme interface'
    )
    requireDefined(theme as unknown as Record<string, unknown>, ['theme'], 'Pi theme instance')
    return { tui, theme }
  } catch (cause: unknown) {
    if (cause instanceof PiError) throw cause
    throw new PiError({ message: 'Cannot load Pi terminal picker modules', cause })
  }
}
