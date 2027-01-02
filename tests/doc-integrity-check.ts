import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { EFFECT_BOUNDARY_ALLOWLIST } from '../scripts/code-policy.ts'
import { commandOptions } from '../scripts/maintain.ts'
import { PI_CONTRACT_PAGES } from '../scripts/pi-upgrade.ts'
import { LAUNCHER_ENTRY, STANDALONE_ENTRIES } from '../src/core/dist-bundle.ts'
import * as integratedTools from '../src/core/integrated-tools.ts'
import { globalPiAuthPath } from '../src/launcher/preferences.ts'
import { LeadWorkInputSchema } from '../src/work/protocol.ts'
import { parseWorkspaceCommand } from '../src/workspace/command.ts'
import { resolveToolEffect } from '../src/workspace/host/admission.ts'
import { WorkspaceToolInputSchema } from '../src/workspace/tool.ts'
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
  'vendor',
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

const stripFencedCode = (content: string): string => {
  const lines = content.split('\n')
  const kept: string[] = []
  let fence: { readonly char: string; readonly length: number } | undefined
  for (const line of lines) {
    if (fence === undefined) {
      const open = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
      if (open !== null) {
        const marker = open[1]!
        const info = open[2]!
        if (marker[0] === '`' && info.includes('`')) {
          kept.push(line)
          continue
        }
        fence = { char: marker[0]!, length: marker.length }
        continue
      }
      kept.push(line)
      continue
    }
    const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line)
    if (close !== null) {
      const marker = close[1]!
      if (marker[0] === fence.char && marker.length >= fence.length) fence = undefined
    }
  }
  return kept.join('\n')
}

const markdownLinks = (content: string): string[] => {
  const withoutCode = stripFencedCode(content).replace(/`[^`]*`/g, 'code')
  return Array.from(withoutCode.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g), match => match[1]!)
}

const stripEmphasisOutsideCode = (text: string): string => {
  const codeSpans: string[] = []
  const masked = text.replace(/`([^`]*)`/g, (_match, inner: string) => {
    const index = codeSpans.length
    codeSpans.push(inner)
    return `\uE000${index}\uE000`
  })
  const stripped = masked
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*~]/g, '')
    .replace(/(^|[^\p{L}\p{N}\uE000])_+([\p{L}\p{N}\uE000])/gu, '$1$2')
    .replace(/([\p{L}\p{N}\uE000])_+(?=$|[^\p{L}\p{N}\uE000])/gu, '$1')
  return stripped.replace(/\uE000(\d+)\uE000/g, (_match, rawIndex: string) => {
    return codeSpans[Number(rawIndex)] ?? ''
  })
}

const headingSlug = (rawHeading: string): string =>
  stripEmphasisOutsideCode(rawHeading)
    .toLowerCase()
    .replace(/[^\p{L}\p{N} \t_-]/gu, '')
    .trim()
    .replace(/[ \t]/g, '-')

const markdownHeadingSlugs = (content: string): Set<string> => {
  const slugs = new Set<string>()
  const counts = new Map<string, number>()
  for (const line of stripFencedCode(content).split('\n')) {
    const match = /^#{1,6}\s+(.+?)(?:\s+#+)?\s*$/.exec(line)
    if (match === null) continue
    const base = headingSlug(match[1]!)
    if (base.length === 0) continue
    let suffix = counts.get(base) ?? 0
    let candidate = suffix === 0 ? base : `${base}-${suffix}`
    while (slugs.has(candidate)) {
      suffix += 1
      candidate = `${base}-${suffix}`
    }
    counts.set(base, suffix + 1)
    slugs.add(candidate)
  }
  return slugs
}

const decodeAnchor = (rawAnchor: string): string => {
  try {
    return decodeURIComponent(rawAnchor)
  } catch {
    return rawAnchor
  }
}

const findBrokenMarkdownLinks = (
  docs: readonly string[],
  root: string,
  fileExists: (target: string) => boolean,
  readText: (target: string) => string
): string[] => {
  const headingCache = new Map<string, Set<string>>()
  const headingsFor = (target: string): Set<string> => {
    let cached = headingCache.get(target)
    if (cached === undefined) {
      cached = markdownHeadingSlugs(readText(target))
      headingCache.set(target, cached)
    }
    return cached
  }
  const broken: string[] = []
  for (const file of docs) {
    const content = readText(file)
    for (const rawTarget of markdownLinks(content)) {
      if (
        rawTarget.startsWith('http://') ||
        rawTarget.startsWith('https://') ||
        rawTarget.startsWith('mailto:')
      )
        continue
      const hashIndex = rawTarget.indexOf('#')
      const pathPart = hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex)
      const rawAnchor = hashIndex === -1 ? undefined : rawTarget.slice(hashIndex + 1)
      const target = pathPart.length === 0 ? file : resolve(dirname(file), pathPart)
      if (!fileExists(target)) {
        broken.push(`${relative(root, file)} -> ${rawTarget}`)
        continue
      }
      if (rawAnchor !== undefined && target.endsWith('.md')) {
        const anchor = decodeAnchor(rawAnchor)
        if (anchor.length === 0 || !headingsFor(target).has(anchor))
          broken.push(`${relative(root, file)} -> ${rawTarget}`)
      }
    }
  }
  return broken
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

await claim(
  'every relative markdown link and #anchor across repo docs resolves to an existing target',
  () => {
    const fixtureRoot = '/fixture'
    const fixtureFiles = new Map<string, string>([
      [
        '/fixture/docs/a.md',
        [
          '# _Important_ Notes',
          '## __Bold__ Heading',
          '## Details',
          '## Details 1',
          '### Details',
          '```md',
          '```bash',
          '# ignored heading',
          '[ignored](missing.md#nope)',
          '```',
          '```inline``` [valid inline](#details)',
          '[same-dup-1](#details-1) [same-dup-2](#details-2)',
          '[emph](#important-notes) [bold](#bold-heading)',
          '[cross](b.md#read_url-guide) [encoded](b.md#read_url%2Dguide) [code-link](b.md#linked_code) [amp](b.md#intro--overview) [tab](b.md#foo-bar)',
          '[code-line](../src/x.ts#L10-L20)',
          '[bad-same](#missing) [bad-cross](b.md#missing) [empty-same](#) [empty-cross](b.md#) [bad-file](nope.md)',
        ].join('\n'),
      ],
      [
        '/fixture/docs/b.md',
        [
          '# Intro & Overview',
          '## `read_url` [Guide](a.md)',
          '## [`linked_code`](a.md)',
          '## Foo\tBar',
        ].join('\n'),
      ],
      ['/fixture/src/x.ts', 'export const x = 1\n'],
    ])
    const fixtureBroken = findBrokenMarkdownLinks(
      ['/fixture/docs/a.md', '/fixture/docs/b.md'],
      fixtureRoot,
      target => fixtureFiles.has(target),
      target => fixtureFiles.get(target)!
    )
    assert.deepEqual(fixtureBroken, [
      'docs/a.md -> #missing',
      'docs/a.md -> b.md#missing',
      'docs/a.md -> #',
      'docs/a.md -> b.md#',
      'docs/a.md -> nope.md',
    ])

    const docs = trackedFiles(name => name.endsWith('.md'))
    const broken = findBrokenMarkdownLinks(docs, checkout, existsSync, target =>
      readFileSync(target, 'utf8')
    )
    assert.deepEqual(broken, [], `broken relative markdown links or anchors: ${broken.join('; ')}`)
  }
)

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

await claim(
  'no jiti terminal-module-extension workaround remains and dev-bundle entries are outside dist bundle',
  () => {
    assert.ok(
      !existsSync(join(checkout, 'src', 'core', 'terminal-module-extension.ts')),
      'terminal-module-extension.ts is removed in favor of the unified runtime bundle'
    )
    const distEntries = [LAUNCHER_ENTRY, ...STANDALONE_ENTRIES]
    assert.ok(distEntries.length > 0)
    for (const entry of distEntries) {
      assert.ok(
        !entry.includes('vendor/dev-foundation') && !entry.includes('dev-bundle'),
        `dist-bundle entry ${entry} must remain outside vendor/dev-foundation and dev-bundle`
      )
    }
    const distBundleSource = readFileSync(join(checkout, 'src', 'core', 'dist-bundle.ts'), 'utf8')
    assert.ok(!distBundleSource.includes('terminal-module-extension'))
    assert.ok(!distBundleSource.includes('vendor/dev-foundation'))
  }
)

await claim(
  'external surface stays limited to 4 tools with no release/publication/nested-delegation drift',
  () => {
    const toolRegistrations = trackedFiles(name => name.endsWith('.ts'))
      .filter(file => relative(checkout, file).startsWith('src/'))
      .filter(file => readFileSync(file, 'utf8').includes('.registerTool('))
      .map(file => relative(checkout, file))
      .toSorted()
    assert.deepEqual(toolRegistrations, [
      'src/core/read-tool.ts',
      'src/lavagna/extension.ts',
      'src/web/extension.ts',
      'src/work/extension.ts',
      'src/workspace/host.ts',
    ])
    const readToolSource = readFileSync(join(checkout, 'src/core/read-tool.ts'), 'utf8')
    assert.ok(
      readToolSource.includes('api.createReadToolDefinition(') && !readToolSource.includes('name:'),
      'read-tool.ts only overrides Pi built-in read tool without declaring a new tool name'
    )
    const workspaceActions = WorkspaceToolInputSchema.members.map(
      member => member.fields.action.literal
    )
    assert.ok(
      !workspaceActions.includes('release' as never),
      'workspace tool has no release action'
    )
    assert.ok(
      !workspaceActions.includes('record-publication' as never),
      'workspace tool has no record-publication action'
    )
    const serialized = JSON.stringify(Schema.toJsonSchemaDocument(LeadWorkInputSchema).schema)
    assert.ok(!serialized.includes('"artifacts"'), 'work tool exposes no artifacts field')
    assert.ok(
      !serialized.includes('"coordinator"') && !serialized.includes('"role"'),
      'work tool exposes no nested delegation fields'
    )
    for (const unattended of [
      ['release', 'task-1', '--yes'],
      ['release', 'task-1', '-y'],
    ])
      assert.ok(
        Exit.isFailure(Effect.runSyncExit(parseWorkspaceCommand(unattended))),
        `workspace CLI rejects unattended release flag: ${unattended.join(' ')}`
      )
  }
)

await claim('scripts/maintain.ts keeps finish-update --reinstalled compatible', () => {
  assert.ok(
    commandOptions['finish-update'].switches.includes('--reinstalled'),
    'finish-update accepts --reinstalled for pre-merge upgrade callers'
  )
})

await claim(
  'backticked repo paths in tracked markdown docs resolve and prose has no em-dashes',
  () => {
    const docs = trackedFiles(name => name.endsWith('.md'))
    const missingPaths: string[] = []
    const emDashes: string[] = []
    for (const file of docs) {
      const stripped = stripFencedCode(readFileSync(file, 'utf8'))
      const rel = relative(checkout, file)
      if (stripped.includes('\u2014')) emDashes.push(rel)
      for (const match of stripped.matchAll(
        /`((?:src|scripts|tests|docs|config)\/[A-Za-z0-9._/-]+)`/g
      )) {
        const target = match[1]!
        if (target.includes('*') || target.includes('<') || target.endsWith('/')) continue
        if (!existsSync(join(checkout, target))) missingPaths.push(`${rel} -> ${target}`)
      }
    }
    assert.deepEqual(missingPaths, [], `stale backticked repo paths: ${missingPaths.join('; ')}`)
    assert.deepEqual(
      emDashes,
      [],
      `em-dashes found in tracked markdown docs: ${emDashes.join(', ')}`
    )
  }
)

await claim('active overview docs stay free of retired concepts', () => {
  for (const doc of ['AGENTS.md', 'GLOSSARY.md', 'docs/ARCHITECTURE.md']) {
    const text = readFileSync(join(checkout, doc), 'utf8')
    assert.equal(
      /\b(?:browser[\s-]owner|record-publication|ADR\s*0008)\b/i.exec(text),
      null,
      `${doc} references a retired concept`
    )
  }
})

await claim('AGENTS.md stays compact (<= 750 bytes) and links only domain docs', () => {
  const agents = readFileSync(join(checkout, 'AGENTS.md'), 'utf8')
  const bytes = Buffer.byteLength(agents, 'utf8')
  assert.ok(bytes <= 750, `AGENTS.md is ${bytes} bytes (ceiling: 750)`)
  const allowedLinks = new Set([
    'SECURITY.md',
    'GLOSSARY.md',
    'docs/ARCHITECTURE.md',
    'docs/web-read-security.md',
  ])
  const extra = markdownLinks(agents).filter(target => !allowedLinks.has(target))
  assert.deepEqual(
    extra,
    [],
    `AGENTS.md must link only domain docs (proven by #470 ablation): ${extra.join(', ')}`
  )
})

await claim('GitHub issue templates exist and match triage labels and objectives', () => {
  const templateDir = join(checkout, '.github', 'ISSUE_TEMPLATE')
  const config = readFileSync(join(templateDir, 'config.yml'), 'utf8')
  assert.match(config, /^blank_issues_enabled:\s*false$/m)
  for (const [file, category] of [
    ['bug_report.yml', 'bug'],
    ['feature_request.yml', 'enhancement'],
  ] as const) {
    const content = readFileSync(join(templateDir, file), 'utf8')
    assert.ok(!content.includes('\u2014'), `${file} contains no em-dashes`)
    assert.match(
      content,
      new RegExp(`^labels:\\s*\\['${category}',\\s*'needs-grilling',\\s*'parked'\\]$`, 'm')
    )
    assert.ok(
      content.includes('docs/ARCHITECTURE.md#ownership'),
      `${file} references ownership areas`
    )
    assert.ok(content.includes('id: ownership-area'), `${file} requires ownership area selection`)
  }
})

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

await claim('ADR 0009 matches EFFECT_BOUNDARY_ALLOWLIST for every direct Node builtin', () => {
  const adr = readFileSync(join(checkout, 'docs', 'adr', '0009-effect-boundary.md'), 'utf8')
  const nodeEntries = [...EFFECT_BOUNDARY_ALLOWLIST.entries()].filter(([specifier]) =>
    specifier.startsWith('node:')
  )
  assert.ok(nodeEntries.length > 0, 'EFFECT_BOUNDARY_ALLOWLIST defines node:* entries')
  for (const [specifier, allowed] of nodeEntries) {
    const bare = specifier.slice('node:'.length)
    const bareAllowed = EFFECT_BOUNDARY_ALLOWLIST.get(bare)
    assert.ok(bareAllowed !== undefined, `EFFECT_BOUNDARY_ALLOWLIST includes bare "${bare}"`)
    const expected = [...allowed].toSorted()
    assert.deepEqual(
      [...bareAllowed].toSorted(),
      expected,
      `${specifier} and ${bare} allowlists match`
    )
    for (const file of expected)
      assert.ok(existsSync(join(checkout, file)), `allowlisted file exists: ${file}`)
    const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
    const match = new RegExp(`^- \\*\\*Direct \`${escaped}\` \\(([^)]+)\\):\\*\\*`, 'm').exec(adr)
    if (expected.length === 0) {
      assert.equal(match, null, `ADR 0009 has no direct allowlist bullet for empty ${specifier}`)
      continue
    }
    assert.ok(match !== null, `ADR 0009 documents direct ${specifier} allowlist`)
    const documented = Array.from(match[1]!.matchAll(/`([^`]+)`/g), item => item[1]!).toSorted()
    assert.deepEqual(
      documented,
      expected,
      `ADR 0009 direct ${specifier} list matches EFFECT_BOUNDARY_ALLOWLIST`
    )
  }
})

const fakeAdmissionApi = (tool: integratedTools.ToolOrigin) =>
  ({ getAllTools: () => [tool] }) as unknown as Parameters<typeof resolveToolEffect>[0]

await claim(
  'every isIntegrated* helper in src/core/integrated-tools.ts resolves to a defined ToolEffect',
  () => {
    const exportedHelpers = Object.entries(integratedTools)
      .filter(
        (entry): entry is [string, (tool: integratedTools.ToolOrigin | undefined) => boolean] =>
          /^isIntegrated[A-Z]/.test(entry[0]) && typeof entry[1] === 'function'
      )
      .toSorted(([a], [b]) => a.localeCompare(b))
    assert.ok(
      exportedHelpers.length > 0,
      'src/core/integrated-tools.ts exports isIntegrated* helpers'
    )

    const sampleTools = new Map<string, integratedTools.ToolOrigin>([
      [
        'isIntegratedRead',
        {
          name: integratedTools.READ_TOOL,
          sourceInfo: { source: 'inline', path: `<inline:${integratedTools.READ_EXTENSION}>` },
        },
      ],
      [
        'isIntegratedReader',
        {
          name: integratedTools.READ_URL_TOOL,
          sourceInfo: { source: 'inline', path: `<inline:${integratedTools.WEB_EXTENSION}>` },
        },
      ],
      [
        'isIntegratedCodemode',
        {
          name: integratedTools.CODEMODE_TOOL,
          sourceInfo: {
            source: 'inline',
            path: `<inline:${integratedTools.CODEMODE_EXTENSION}>`,
          },
        },
      ],
      [
        'isIntegratedMcp',
        {
          name: 'mcp_sample_tool',
          sourceInfo: { source: 'inline', path: `<inline:${integratedTools.MCP_EXTENSION}>` },
        },
      ],
      [
        'isIntegratedWork',
        {
          name: integratedTools.WORK_TOOL,
          sourceInfo: { source: 'inline', path: `<inline:${integratedTools.WORK_EXTENSION}>` },
        },
      ],
      [
        'isIntegratedWorkspace',
        {
          name: integratedTools.WORKSPACE_TOOL,
          sourceInfo: {
            source: 'inline',
            path: `<inline:${integratedTools.WORKSPACE_HOST_EXTENSION}>`,
          },
        },
      ],
      [
        'isIntegratedLavagna',
        {
          name: integratedTools.LAVAGNA_TOOL,
          sourceInfo: {
            source: 'inline',
            path: `<inline:${integratedTools.LAVAGNA_EXTENSION}>`,
          },
        },
      ],
    ])

    for (const [name, helper] of exportedHelpers) {
      const sample = sampleTools.get(name)
      assert.ok(sample !== undefined, `parity map is missing sample ToolOrigin for ${name}`)
      assert.equal(helper(sample), true, `${name} matches its sample ToolOrigin`)
      assert.notEqual(
        resolveToolEffect(fakeAdmissionApi(sample), sample.name),
        undefined,
        `resolveToolEffect must handle ${name} (${sample.name})`
      )
      const untrusted: integratedTools.ToolOrigin = {
        name: sample.name,
        sourceInfo: { source: 'extension', path: '/untrusted/tool.ts' },
      }
      assert.equal(
        resolveToolEffect(fakeAdmissionApi(untrusted), untrusted.name),
        undefined,
        `resolveToolEffect must reject untrusted copy of ${sample.name}`
      )
    }
  }
)

await claim(
  'model-visible tool descriptions stay single-sourced and avoid hardcoded numeric limits',
  () => {
    const lavagnaExt = readFileSync(join(checkout, 'src/lavagna/extension.ts'), 'utf8')
    const lavagnaBench = readFileSync(join(checkout, 'src/lavagna/bench.ts'), 'utf8')
    const lavagnaTypes = readFileSync(join(checkout, 'src/lavagna/types.ts'), 'utf8')
    const benchSurface = `${lavagnaBench}\n${lavagnaTypes}`
    for (const key of ['runs', 'baseline', 'winner', 'metrics', 'cases']) {
      assert.ok(
        lavagnaExt.includes(key) && benchSurface.includes(key),
        `lavagna bench key "${key}" must stay in sync between extension.ts and bench/types`
      )
    }

    const workExt = readFileSync(join(checkout, 'src/work/extension.ts'), 'utf8')
    assert.ok(
      !workExt.includes('16 KB') && !workExt.includes('8 KB'),
      'src/work/extension.ts must interpolate AGENT_INLINE_RESULT_LIMIT and AGENT_PREVIEW_RESULT_LIMIT instead of hardcoding 16 KB / 8 KB'
    )

    const webExt = readFileSync(join(checkout, 'src/web/extension.ts'), 'utf8')
    assert.ok(
      !webExt.includes('16000') && !webExt.includes('120000'),
      'src/web/extension.ts must interpolate DEFAULT_SLICE_CHARS and MAX_SLICE_CHARS instead of hardcoding 16000 / 120000'
    )

    const tecaHelpers = readFileSync(join(checkout, 'src/core/teca-client/helpers.ts'), 'utf8')
    assert.ok(
      tecaHelpers.includes('export const TECA_IOS_SIMULATOR_GUIDANCE'),
      'TECA_IOS_SIMULATOR_GUIDANCE must be exported from src/core/teca-client/helpers.ts'
    )
    const sessionFactory = readFileSync(
      join(checkout, 'src/launcher/runtime/session-factory.ts'),
      'utf8'
    )
    const childSession = readFileSync(join(checkout, 'src/work/pi-child/session.ts'), 'utf8')
    assert.equal(
      /const\s+TECA_(?:CHILD_)?IOS_SIMULATOR_GUIDANCE\s*=/.exec(sessionFactory),
      null,
      'src/launcher/runtime/session-factory.ts must not duplicate TECA_IOS_SIMULATOR_GUIDANCE'
    )
    assert.equal(
      /const\s+TECA_(?:CHILD_)?IOS_SIMULATOR_GUIDANCE\s*=/.exec(childSession),
      null,
      'src/work/pi-child/session.ts must not duplicate TECA_IOS_SIMULATOR_GUIDANCE'
    )
  }
)

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
