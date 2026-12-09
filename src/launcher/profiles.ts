import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type * as Pi from '@earendil-works/pi-coding-agent'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import { INSTALLATION_ROOT } from '../core/installation-root.ts'
import { errorText } from '../core/error-text.ts'

export class ProfileError extends Schema.TaggedError<
  ProfileError,
  { readonly brand: unique symbol }
>()('ProfileError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Profile {
  readonly name: string
  readonly skillPaths: readonly string[]
  readonly soulPath: string
  readonly guidance: string
}

export interface ProfileCatalog {
  readonly manifestPath: string
  readonly defaultProfile: string
  readonly names: readonly string[]
  readonly load: (name: string) => Effect.Effect<Profile, ProfileError, FileSystem.FileSystem>
}

export interface ResourceProvenance {
  readonly path: string
  readonly source: string
  readonly precedence: number
}

export interface ComposedResources {
  readonly skillPaths: readonly string[]
  readonly prioritySkillPaths: readonly string[]
  readonly provenance: readonly ResourceProvenance[]
  readonly guidance: string
  readonly soulPath: string
}

export interface ComposeResourcesOptions {
  readonly cwd: string
  readonly gitRoot: string | undefined
  readonly profile: Profile
}

export const MANIFEST_FILE = 'manifest.json'

const installationRoot = INSTALLATION_ROOT

const DEFAULT_MANIFEST = join(installationRoot, 'config', 'default-profiles.json')

const toProfileError = (error: unknown, operation: string): ProfileError =>
  error instanceof ProfileError
    ? error
    : new ProfileError({ message: `${operation}: ${errorText(error)}`, cause: error })

const homeDirectory = Effect.sync(() => process.env.HOME ?? process.env.USERPROFILE).pipe(
  Effect.filterOrFail(
    (home): home is string => home !== undefined,
    () => new ProfileError({ message: 'HOME is required to locate shared workflow skills' })
  )
)

export const profilesRoot: Effect.Effect<string, ProfileError> = Effect.sync(() =>
  resolve(process.env.DEV_PROFILES || join(installationRoot, 'profiles'))
)

export const manifestPaths: Effect.Effect<
  { readonly personal: string; readonly fallback: string },
  ProfileError
> = Effect.map(profilesRoot, root => ({
  personal: join(root, MANIFEST_FILE),
  fallback: DEFAULT_MANIFEST,
}))

const ProfileLocalPath = Schema.NonEmptyString.check(
  Schema.makeFilter((path: string) =>
    isAbsolute(path) || path.split(/[\\/]/).includes('..')
      ? `"${path}" must be a relative path inside the profiles directory`
      : undefined
  )
)

const ProfileDefinition = Schema.Struct({
  soul: ProfileLocalPath,
  skills: Schema.optional(Schema.Array(ProfileLocalPath)),
})

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    default: Schema.NonEmptyString,
    profiles: Schema.Record(Schema.NonEmptyString, ProfileDefinition),
  }).check(
    Schema.makeFilter(manifest =>
      Object.hasOwn(manifest.profiles, manifest.default)
        ? undefined
        : `default profile "${manifest.default}" is not one of the defined profiles: ${Object.keys(manifest.profiles).join(', ')}`
    )
  )
)

const decodeManifest = Schema.decodeEffect(Manifest)

type ManifestProfiles = typeof Manifest.Type.profiles

const definitionOf = (
  profiles: ManifestProfiles,
  name: string
): ManifestProfiles[string] | undefined =>
  Object.hasOwn(profiles, name) ? profiles[name] : undefined

export const selectPersonalFile = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  paths: { readonly personal: string; readonly fallback: string },
  name: string
) {
  const { personal, fallback } = paths
  const present = yield* fs.exists(personal).pipe(
    Effect.catchIf(
      error => error.reason._tag === 'BadResource',
      error =>
        fs.readLink(personal).pipe(
          Effect.as(false),
          Effect.mapError(() => error)
        )
    )
  )
  if (present) return personal
  const link = yield* fs.readLink(personal).pipe(Effect.orElseSucceed(() => undefined))
  if (link !== undefined)
    return yield* new ProfileError({
      message: `The ${name} ${personal} is a symbolic link to ${link}, which does not exist. Restore the link target or replace the link with the ${name}.`,
    })
  return fallback
})

const selectManifest = Effect.fnUntraced(
  function* (fs: FileSystem.FileSystem, root: string) {
    const path = yield* selectPersonalFile(
      fs,
      { personal: join(root, MANIFEST_FILE), fallback: DEFAULT_MANIFEST },
      'profile manifest'
    )
    return { path, root: path === DEFAULT_MANIFEST ? dirname(DEFAULT_MANIFEST) : root }
  },
  Effect.mapError(error => toProfileError(error, 'Cannot read the profile manifests'))
)

export const loadCatalog: Effect.Effect<ProfileCatalog, ProfileError, FileSystem.FileSystem> =
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { path, root } = yield* selectManifest(fs, yield* profilesRoot)
    const manifest = yield* fs.readFileString(path).pipe(
      Effect.mapError(error => toProfileError(error, `Cannot read the profile manifest ${path}`)),
      Effect.flatMap(text =>
        decodeManifest(text).pipe(
          Effect.mapError(error => toProfileError(error, `Invalid profile manifest ${path}`))
        )
      )
    )
    const names = Object.keys(manifest.profiles)
    const load = Effect.fnUntraced(
      function* (name: string) {
        const definition = definitionOf(manifest.profiles, name)
        if (definition === undefined)
          return yield* new ProfileError({
            message: `Unknown profile "${name}". Choose one of: ${names.join(', ')} (defined in ${path}).`,
          })
        const soulPath = join(root, definition.soul)
        const guidance = yield* fs.readFileString(soulPath).pipe(
          Effect.mapError(error =>
            error.reason._tag === 'NotFound'
              ? new ProfileError({
                  message: `Profile "${name}" is unavailable: its SOUL ${soulPath} is missing. Restore the file or change its entry in ${path}.`,
                })
              : toProfileError(error, `Cannot read SOUL of profile "${name}" at ${soulPath}`)
          )
        )
        return {
          name,
          skillPaths: (definition.skills ?? []).map(skill => join(root, skill)),
          soulPath,
          guidance,
        } satisfies Profile
      },
      (effect, name) =>
        Effect.mapError(effect, error => toProfileError(error, `Cannot load profile "${name}"`))
    )
    return { manifestPath: path, defaultProfile: manifest.default, names, load }
  })

const canonicalOrResolve = (fs: FileSystem.FileSystem, path: string): Effect.Effect<string> =>
  fs.realPath(path).pipe(Effect.orElseSucceed(() => resolve(path)))

const projectSkillPathCandidates = (
  cwd: string,
  gitRoot: string | undefined
): readonly string[] => {
  const paths: string[] = []
  let current = resolve(cwd)
  const stop = gitRoot === undefined ? undefined : resolve(gitRoot)
  while (true) {
    for (const folder of ['.pi/skills', '.agents/skills']) paths.push(join(current, folder))
    if (stop !== undefined && current === stop) break
    const parent = resolve(current, '..')
    if (parent === current) break
    current = parent
  }
  return paths
}

const resolveRealPath = (
  fs: FileSystem.FileSystem,
  path: string
): Effect.Effect<string | undefined> =>
  fs.realPath(path).pipe(Effect.orElseSucceed(() => undefined))

export const CANNOT_COMPOSE_PROFILE_RESOURCES = 'Cannot compose profile resources'

export const composeResources: (
  options: ComposeResourcesOptions
) => Effect.Effect<ComposedResources, ProfileError, FileSystem.FileSystem> = Effect.fnUntraced(
  function* (options) {
    const fs = yield* FileSystem.FileSystem
    const sharedSkills = resolve(yield* homeDirectory, '.agents/skills')
    const canonicalCwd = yield* canonicalOrResolve(fs, options.cwd)
    const canonicalRoot =
      options.gitRoot === undefined ? undefined : yield* canonicalOrResolve(fs, options.gitRoot)
    const projectCandidates = projectSkillPathCandidates(canonicalCwd, canonicalRoot)
    const [projectResolved, profileResolved, sharedResolved] = yield* Effect.all(
      [
        Effect.forEach(
          projectCandidates,
          path =>
            resolveRealPath(fs, path).pipe(
              Effect.map(resolved =>
                resolved === undefined
                  ? undefined
                  : { path, source: 'project', priority: true, resolved }
              )
            ),
          { concurrency: 'unbounded' }
        ),
        Effect.forEach(
          options.profile.skillPaths,
          path =>
            resolveRealPath(fs, path).pipe(
              Effect.map(resolved => ({
                path,
                source: options.profile.name,
                priority: true,
                resolved,
              }))
            ),
          { concurrency: 'unbounded' }
        ),
        resolveRealPath(fs, sharedSkills),
      ],
      { concurrency: 'unbounded' }
    )
    const canonical = [
      ...projectResolved.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined),
      ...profileResolved,
      ...(sharedResolved === undefined
        ? []
        : [
            {
              path: sharedSkills,
              source: options.profile.name,
              priority: false,
              resolved: sharedResolved,
            },
          ]),
    ]
    const seen = new Set<string>()
    const deduped: {
      readonly path: string
      readonly source: string
      readonly priority: boolean
    }[] = []
    for (const entry of canonical) {
      if (entry.resolved !== undefined) {
        if (seen.has(entry.resolved)) continue
        seen.add(entry.resolved)
      }
      deduped.push({ path: entry.path, source: entry.source, priority: entry.priority })
    }
    const paths = deduped.map(({ path }) => path)
    const prioritySkillPaths = deduped.filter(({ priority }) => priority).map(({ path }) => path)
    const provenance = deduped.map(({ path, source }, index) => ({
      path,
      source,
      precedence: index,
    }))
    return {
      skillPaths: paths,
      prioritySkillPaths,
      provenance,
      guidance: options.profile.guidance,
      soulPath: options.profile.soulPath,
    }
  },
  Effect.mapError(error => toProfileError(error, CANNOT_COMPOSE_PROFILE_RESOURCES))
)

const makeCanonicalSkillPath = () => {
  const cache = new Map<string, string>()
  return (path: string): string => {
    const cached = cache.get(path)
    if (cached !== undefined) return cached
    let resolved: string
    try {
      resolved = realpathSync.native(path)
    } catch {
      resolved = resolve(path)
    }
    cache.set(path, resolved)
    return resolved
  }
}

const diagnosticKey = (
  diagnostic: Pi.ResourceDiagnostic,
  canonicalPath: (path: string) => string
): string => {
  if (diagnostic.type === 'collision' && diagnostic.collision !== undefined) {
    return `collision:${diagnostic.collision.name}:${canonicalPath(diagnostic.collision.loserPath)}`
  }
  const path = diagnostic.path === undefined ? '' : canonicalPath(diagnostic.path)
  return `${diagnostic.type}:${path}:${diagnostic.message}`
}

export interface PrioritizeSkillsOptions {
  readonly loadSkills: typeof Pi.loadSkills
  readonly cwd: string
  readonly agentDir: string
  readonly skillPaths: readonly string[]
}

export function prioritizeSkills(
  options: PrioritizeSkillsOptions,
  base: Pi.LoadSkillsResult
): Pi.LoadSkillsResult {
  if (options.skillPaths.length === 0) return base
  const priority = options.loadSkills({
    cwd: options.cwd,
    agentDir: options.agentDir,
    skillPaths: [...options.skillPaths],
    includeDefaults: false,
  })
  if (priority.skills.length === 0 && priority.diagnostics.length === 0) return base
  const canonicalPath = makeCanonicalSkillPath()
  const skillMap = new Map<string, Pi.Skill>()
  const realPaths = new Set<string>()
  for (const skill of priority.skills) {
    skillMap.set(skill.name, skill)
    realPaths.add(canonicalPath(skill.filePath))
  }
  const collisionDiagnostics: Pi.ResourceDiagnostic[] = []
  for (const skill of base.skills) {
    const realPath = canonicalPath(skill.filePath)
    if (realPaths.has(realPath)) continue
    const existing = skillMap.get(skill.name)
    if (existing !== undefined) {
      collisionDiagnostics.push({
        type: 'collision',
        message: `name "${skill.name}" collision`,
        path: skill.filePath,
        collision: {
          resourceType: 'skill',
          name: skill.name,
          winnerPath: existing.filePath,
          loserPath: skill.filePath,
        },
      })
      continue
    }
    skillMap.set(skill.name, skill)
    realPaths.add(realPath)
  }
  const seenDiagnostics = new Set<string>()
  const diagnostics: Pi.ResourceDiagnostic[] = []
  const recordDiagnostic = (diagnostic: Pi.ResourceDiagnostic): void => {
    const key = diagnosticKey(diagnostic, canonicalPath)
    if (seenDiagnostics.has(key)) return
    seenDiagnostics.add(key)
    diagnostics.push(diagnostic)
  }
  for (const diagnostic of priority.diagnostics) recordDiagnostic(diagnostic)
  for (const diagnostic of base.diagnostics) {
    if (diagnostic.type === 'collision' && diagnostic.collision !== undefined) {
      const winner = skillMap.get(diagnostic.collision.name)
      if (winner !== undefined) {
        if (canonicalPath(winner.filePath) === canonicalPath(diagnostic.collision.loserPath))
          continue
        if (winner.filePath !== diagnostic.collision.winnerPath) {
          recordDiagnostic({
            ...diagnostic,
            collision: { ...diagnostic.collision, winnerPath: winner.filePath },
          })
          continue
        }
      }
    }
    recordDiagnostic(diagnostic)
  }
  for (const diagnostic of collisionDiagnostics) recordDiagnostic(diagnostic)
  return { skills: [...skillMap.values()], diagnostics }
}

export function resourceSummary(resources: ComposedResources): string {
  return resources.provenance.map(({ source, path }) => `${source}: ${path}`).join('\n')
}
