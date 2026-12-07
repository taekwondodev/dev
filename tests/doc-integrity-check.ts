import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as Schema from 'effect/Schema'
import { PI_CONTRACT_PAGES } from '../scripts/pi-upgrade.ts'
import { LAUNCHER_ENTRY, STANDALONE_ENTRIES } from '../src/dist-bundle.ts'
import { globalPiAuthPath } from '../src/preferences.ts'
import { walResetSafe } from '../src/sqlite-version.ts'
import { makeTerminalModuleSource } from '../src/terminal-module.ts'
import { COPIED_PROFILE_DIRECTORIES, COPIED_PROFILE_FILES } from '../src/web-profile.ts'
import { CoordinatorWorkInputSchema, LeadWorkInputSchema } from '../src/work-protocol.ts'
import { WorkspaceToolInputSchema } from '../src/workspace-tool.ts'
import { makeClaims } from './workspace/workspace-check-support.ts'

const { claim, passed } = makeClaims()
const checkout = fileURLToPath(new URL('..', import.meta.url))
const IGNORED_DIRS = new Set([
  '.git',
  '.dev',
  'node_modules',
  'profiles',
  'dist',
  'build',
  'coverage',
])

const walkFiles = (directory: string, predicate: (name: string) => boolean): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) return []
      return walkFiles(join(directory, entry.name), predicate)
    }
    return predicate(entry.name) ? [join(directory, entry.name)] : []
  })

const trackedFiles = (predicate: (name: string) => boolean): string[] => {
  try {
    return execFileSync('git', ['ls-files', '-z'], { cwd: checkout, encoding: 'utf8' })
      .split('\0')
      .filter(name => name.length > 0 && predicate(name))
      .map(name => join(checkout, name))
      .filter(existsSync)
  } catch {
    return walkFiles(checkout, predicate)
  }
}

const markdownLinks = (content: string): string[] => {
  const withoutCode = content.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, 'code')
  return Array.from(withoutCode.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g), match => match[1]!)
}

await claim('.gitignore keeps .dev/ and profiles/ untracked', () => {
  const lines = readFileSync(join(checkout, '.gitignore'), 'utf8')
    .split('\n')
    .map(line => line.trim())
  assert.ok(
    lines.some(line => /^\/?\.dev\/?$/.test(line)),
    '.gitignore covers .dev/'
  )
  assert.ok(
    lines.some(line => /^\/?profiles\/?$/.test(line)),
    '.gitignore covers profiles/'
  )
})

await claim('every ADR file is linked in docs/ARCHITECTURE.md', () => {
  const architecture = readFileSync(join(checkout, 'docs', 'ARCHITECTURE.md'), 'utf8')
  const adrs = readdirSync(join(checkout, 'docs', 'adr'))
    .filter(name => name.endsWith('.md'))
    .toSorted()
  assert.ok(adrs.length > 0, 'docs/adr/ contains ADR records')
  const missing = adrs.filter(name => !architecture.includes(`adr/${name}`))
  assert.deepEqual(missing, [], `ADRs missing from docs/ARCHITECTURE.md: ${missing.join(', ')}`)
})

await claim('every relative markdown link across repo docs resolves to an existing file', () => {
  const docs = trackedFiles(name => name.endsWith('.md'))
  const broken: string[] = []
  for (const file of docs) {
    const content = readFileSync(file, 'utf8')
    for (const rawTarget of markdownLinks(content)) {
      if (
        rawTarget.startsWith('#') ||
        rawTarget.startsWith('http://') ||
        rawTarget.startsWith('https://') ||
        rawTarget.startsWith('mailto:')
      )
        continue
      const [pathPart] = rawTarget.split('#')
      if (pathPart === undefined || pathPart.length === 0) continue
      const target = resolve(dirname(file), pathPart)
      if (!existsSync(target)) broken.push(`${relative(checkout, file)} -> ${rawTarget}`)
    }
  }
  assert.deepEqual(broken, [], `broken relative markdown links: ${broken.join('; ')}`)
})

await claim('no committed JSON file contains private usage report drilldowns', () => {
  const jsonFiles = trackedFiles(name => name.endsWith('.json'))
  const privateReports: string[] = []
  for (const file of jsonFiles) {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      ('drilldowns' in parsed || 'compaction' in parsed)
    )
      privateReports.push(relative(checkout, file))
  }
  assert.deepEqual(privateReports, [])
})

await claim('walResetSafe checks SQLite release-line boundaries accurately', () => {
  for (const safe of ['3.44.6', '3.44.9', '3.50.7', '3.50.10', '3.51.3', '3.52.0', '4.0.0'])
    assert.equal(walResetSafe(safe), true, `expected ${safe} to be safe`)
  for (const unsafe of ['2.99.99', '3.44.5', '3.45.0', '3.50.6', '3.51.2', 'invalid', ''])
    assert.equal(walResetSafe(unsafe), false, `expected ${unsafe} to be unsafe`)
})

await claim('browser profile copy allowlist excludes sensitive non-cookie Chrome databases', () => {
  const copied = new Set<string>([...COPIED_PROFILE_FILES, ...COPIED_PROFILE_DIRECTORIES])
  const forbidden = ['Login Data', 'History', 'Web Data', 'Bookmarks', 'Shortcuts', 'Top Sites']
  const leaked = forbidden.filter(name => copied.has(name))
  assert.deepEqual(leaked, [])
})

await claim(
  'terminal module answering extension stays TypeScript and outside dist bundle entries',
  () => {
    const { answeringExtensionPath } = makeTerminalModuleSource()
    assert.ok(answeringExtensionPath.endsWith('.ts'), answeringExtensionPath)
    assert.ok(existsSync(answeringExtensionPath), `${answeringExtensionPath} exists`)
    const bundled = new Set<string>([LAUNCHER_ENTRY, ...STANDALONE_ENTRIES])
    assert.ok(
      !bundled.has(basename(answeringExtensionPath)),
      'answering extension is never bundled'
    )
  }
)

await claim(
  'agent workspace tool exposes no release action and work tool exposes no artifacts field',
  () => {
    const workspaceActions = WorkspaceToolInputSchema.members.map(
      member => member.fields.action.literal
    )
    assert.ok(
      !workspaceActions.includes('release' as never),
      'workspace tool has no release action'
    )
    for (const schema of [LeadWorkInputSchema, CoordinatorWorkInputSchema]) {
      const serialized = JSON.stringify(Schema.toJsonSchemaDocument(schema).schema)
      assert.ok(!serialized.includes('"artifacts"'), 'work tool exposes no artifacts field')
    }
  }
)

await claim('globalPiAuthPath is invariant to DEV_DATA_HOME', () => {
  const previous = process.env.DEV_DATA_HOME
  try {
    process.env.DEV_DATA_HOME = '/tmp/dev-data-home-a'
    const first = globalPiAuthPath()
    process.env.DEV_DATA_HOME = '/tmp/dev-data-home-b'
    const second = globalPiAuthPath()
    assert.equal(first, second)
    assert.ok(!first.startsWith('/tmp/dev-data-home-'))
  } finally {
    if (previous === undefined) delete process.env.DEV_DATA_HOME
    else process.env.DEV_DATA_HOME = previous
  }
})

await claim('PI_CONTRACT_PAGES defines unique markdown pages for Pi upgrade comparison', () => {
  assert.ok(PI_CONTRACT_PAGES.length >= 10)
  assert.equal(new Set(PI_CONTRACT_PAGES).size, PI_CONTRACT_PAGES.length)
  assert.ok(PI_CONTRACT_PAGES.every(page => page.endsWith('.md')))
})

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
