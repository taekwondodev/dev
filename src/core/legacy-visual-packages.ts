import type { LoadExtensionsResult } from '@earendil-works/pi-coding-agent'

const LEGACY_VISUAL_REPOS = new Set([
  'dev-footer',
  'dev-header',
  'dev-hush',
  'terminal-status-title',
])

const LEGACY_VISUAL_PATH_PATTERN =
  /(?:^|[/\\])github\.com[/\\]taekwondodev[/\\](dev-footer|dev-header|dev-hush|terminal-status-title)(?:[/\\]|$)/i

export const legacyVisualPackageRepo = (specifier: string): string | undefined => {
  let value = specifier.trim()
  if (value.length === 0) return undefined
  if (value.toLowerCase().startsWith('git:')) value = value.slice(4)
  value = value.replace(/^(?:https?|ssh):\/\/(?:[^@/]+@)?/i, '')
  value = value.replace(/^git@([^:]+):/i, '$1/')
  const at = value.indexOf('@')
  if (at !== -1) value = value.slice(0, at)
  const hash = value.indexOf('#')
  if (hash !== -1) value = value.slice(0, hash)
  const query = value.indexOf('?')
  if (query !== -1) value = value.slice(0, query)
  value = value.replace(/\/+$/, '').replace(/\.git$/i, '')
  const parts = value.split('/')
  if (parts.length !== 3) return undefined
  const [host, owner, repo] = parts
  if (
    host === undefined ||
    owner === undefined ||
    repo === undefined ||
    host.toLowerCase() !== 'github.com' ||
    owner.toLowerCase() !== 'taekwondodev'
  )
    return undefined
  const normalized = repo.toLowerCase()
  return LEGACY_VISUAL_REPOS.has(normalized) ? normalized : undefined
}

export const isLegacyVisualPackageSpecifier = (specifier: string): boolean =>
  legacyVisualPackageRepo(specifier) !== undefined

export const isLegacyVisualExtensionPath = (path: string): boolean =>
  LEGACY_VISUAL_PATH_PATTERN.test(path)

export const filterLegacyVisualExtensions = (
  loaded: LoadExtensionsResult
): LoadExtensionsResult => {
  const removedPaths = new Set<string>()
  const extensions = loaded.extensions.filter(extension => {
    const legacy =
      isLegacyVisualExtensionPath(extension.resolvedPath) ||
      isLegacyVisualExtensionPath(extension.path) ||
      isLegacyVisualPackageSpecifier(extension.sourceInfo.source)
    if (legacy) {
      removedPaths.add(extension.resolvedPath)
      removedPaths.add(extension.path)
      return false
    }
    return true
  })
  if (removedPaths.size === 0) return loaded
  const removedList = [...removedPaths]
  const errors = loaded.errors.filter(
    entry =>
      !isLegacyVisualExtensionPath(entry.path) &&
      !removedPaths.has(entry.path) &&
      !removedList.some(path => entry.error.includes(path))
  )
  return {
    ...loaded,
    extensions,
    errors,
  }
}
