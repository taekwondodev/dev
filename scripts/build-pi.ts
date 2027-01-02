import { spawn } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { BuildOptions, Metafile, Plugin } from 'esbuild'
import { INSTALLATION_ROOT } from '../src/core/installation-root.ts'
import { isEntrypoint } from './entrypoint.ts'

export const PI_SUBMODULE_RELATIVE = join('vendor', 'dev-foundation')

export const piRepoRoot = (root: string = INSTALLATION_ROOT): string =>
  join(root, PI_SUBMODULE_RELATIVE)

export const piCodingAgentRoot = (root: string = INSTALLATION_ROOT): string =>
  join(piRepoRoot(root), 'packages', 'coding-agent')

export const piDevBundleDir = (root: string = INSTALLATION_ROOT): string =>
  join(piCodingAgentRoot(root), 'dist', 'dev-bundle')

const BUILD_WAVES: readonly (readonly string[])[] = [
  ['telemetry', 'schema', 'tui', 'codemode'],
  ['mcp', 'ai'],
  ['agent'],
  ['coding-agent'],
]

const ALLOWED_EXTERNALS = new Set([
  '@silvia-odwyer/photon-node',
  'jiti',
  'undici',
  'bufferutil',
  'utf-8-validate',
  'kerberos',
  'supports-color',
])

const BANNER = {
  js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);',
} as const

const runTsc = (tscBin: string, pkgDir: string, buildInfoFile: string): Promise<void> =>
  new Promise((resolveRun, rejectRun) => {
    const chunks: Buffer[] = []
    const child = spawn(
      process.execPath,
      [tscBin, '-p', 'tsconfig.build.json', '--incremental', '--tsBuildInfoFile', buildInfoFile],
      {
        cwd: pkgDir,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    )
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.once('error', rejectRun)
    child.once('close', code => {
      if (code === 0) resolveRun()
      else
        rejectRun(
          new Error(
            `tsc failed in ${pkgDir} (exit ${String(code)}):\n${Buffer.concat(chunks).toString('utf8')}`
          )
        )
    })
  })

const copyMatchingFiles = (
  sourceDir: string,
  targetDir: string,
  predicate: (name: string) => boolean
): void => {
  mkdirSync(targetDir, { recursive: true })
  const sourceNames = new Set<string>()
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.isFile() && predicate(entry.name)) {
      sourceNames.add(entry.name)
      cpSync(join(sourceDir, entry.name), join(targetDir, entry.name))
    }
  }
  for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
    if (entry.isFile() && predicate(entry.name) && !sourceNames.has(entry.name)) {
      rmSync(join(targetDir, entry.name), { force: true })
    }
  }
}

const isProviderCatalogFile = (name: string): boolean =>
  name.endsWith('.json') && !name.startsWith('.')

const availableProviderIds = (aiDataSrc: string): readonly string[] =>
  existsSync(aiDataSrc)
    ? readdirSync(aiDataSrc)
        .filter(isProviderCatalogFile)
        .map(name => name.slice(0, -'.json'.length))
        .toSorted()
    : []

const assertHydratedModelData = (piRoot: string): readonly string[] => {
  const aiDataSrc = join(piRoot, 'packages', 'ai', 'src', 'providers', 'data')
  const providers = availableProviderIds(aiDataSrc)
  if (providers.length === 0) {
    throw new Error(
      `Model data is missing at ${aiDataSrc}. Hydrate it with: npm --prefix vendor/dev-foundation run hydrate:model-data`
    )
  }
  return providers
}

const syncPiAssets = (piRoot: string): void => {
  const aiRoot = join(piRoot, 'packages', 'ai')
  const aiDataSrc = join(aiRoot, 'src', 'providers', 'data')
  assertHydratedModelData(piRoot)
  const aiDataDist = join(aiRoot, 'dist', 'providers', 'data')
  rmSync(aiDataDist, { recursive: true, force: true })
  cpSync(aiDataSrc, aiDataDist, { recursive: true })

  const codingAgent = join(piRoot, 'packages', 'coding-agent')
  copyMatchingFiles(
    join(codingAgent, 'src', 'modes', 'interactive', 'theme'),
    join(codingAgent, 'dist', 'modes', 'interactive', 'theme'),
    name => name.endsWith('.json')
  )
  copyMatchingFiles(
    join(codingAgent, 'src', 'modes', 'interactive', 'assets'),
    join(codingAgent, 'dist', 'modes', 'interactive', 'assets'),
    name => name.endsWith('.png')
  )
  const exportHtmlSrc = join(codingAgent, 'src', 'core', 'export-html')
  const exportHtmlDist = join(codingAgent, 'dist', 'core', 'export-html')
  copyMatchingFiles(
    exportHtmlSrc,
    exportHtmlDist,
    name => name === 'template.html' || name === 'template.css' || name === 'template.js'
  )
  copyMatchingFiles(join(exportHtmlSrc, 'vendor'), join(exportHtmlDist, 'vendor'), name =>
    name.endsWith('.js')
  )
}

const makeLazyJitiPlugin = (): Plugin => ({
  name: 'lazy-jiti-transform',
  setup(build) {
    build.onResolve({ filter: /^jiti\/static$/ }, () => ({
      namespace: 'lazy-jiti',
      path: 'jiti/static',
    }))
    build.onLoad({ filter: /.*/, namespace: 'lazy-jiti' }, () => ({
      contents: [
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'let createJitiImpl;',
        'export function createJiti(...args) {',
        '  createJitiImpl ??= require("jiti").createJiti;',
        '  return createJitiImpl(...args);',
        '}',
      ].join('\n'),
      loader: 'js',
    }))
  },
})

const makeLazyUndiciPlugin = (): Plugin => ({
  name: 'lazy-undici',
  setup(build) {
    build.onResolve({ filter: /^undici$/ }, args => {
      if (!/[\\/]core[\\/]http-dispatcher\.[cm]?js$/.test(args.importer)) return undefined
      return {
        namespace: 'lazy-undici',
        path: 'undici',
      }
    })
    build.onLoad({ filter: /.*/, namespace: 'lazy-undici' }, () => ({
      contents: [
        'import { createRequire } from "node:module";',
        'const require = createRequire(import.meta.url);',
        'let mod;',
        'const load = () => (mod ??= require("undici"));',
        'const lazyCtor = name => new Proxy(function () {}, {',
        '  construct(_t, args, newTarget) { return Reflect.construct(load()[name], args, newTarget); },',
        '  get(_t, prop) { return Reflect.get(load()[name], prop); },',
        '});',
        'export const Client = lazyCtor("Client");',
        'export const Pool = lazyCtor("Pool");',
        'export const EnvHttpProxyAgent = lazyCtor("EnvHttpProxyAgent");',
        'export const setGlobalDispatcher = (...args) => load().setGlobalDispatcher(...args);',
        'export const install = (...args) => load().install?.(...args);',
      ].join('\n'),
      loader: 'js',
    }))
  },
})

const makeLazyMarkdownDepsPlugin = (): Plugin => ({
  name: 'lazy-markdown-deps',
  setup(build) {
    build.onResolve({ filter: /^(?:marked|marked-cjk-friendly)$/ }, args => {
      if (
        !/packages[\\/]tui[\\/]dist[\\/](?:components[\\/]markdown|index)\.[cm]?js$/.test(
          args.importer
        )
      )
        return undefined
      return {
        namespace: 'lazy-markdown-deps',
        path: args.path,
      }
    })
    build.onLoad({ filter: /^marked$/, namespace: 'lazy-markdown-deps' }, () => ({
      contents: [
        'import { createRequire } from "node:module";',
        'import { basename, dirname, join } from "node:path";',
        'import { fileURLToPath } from "node:url";',
        'const require = createRequire(import.meta.url);',
        'let mod;',
        'const load = () => {',
        '  if (mod !== undefined) return mod;',
        '  const dir = dirname(fileURLToPath(import.meta.url));',
        '  const target = basename(dir) === "chunks" ? join(dir, "markdown-deps.cjs") : join(dir, "chunks", "markdown-deps.cjs");',
        '  mod = require(target);',
        '  return mod;',
        '};',
        'const makeLazyCtor = name => {',
        '  let proxy;',
        '  proxy = new Proxy(function () {}, {',
        '    construct(_t, args, newTarget) {',
        '      const target = load()[name];',
        '      return Reflect.construct(target, args, newTarget === proxy ? target : newTarget);',
        '    },',
        '    get(_t, prop, receiver) {',
        '      const target = load()[name];',
        '      return Reflect.get(target, prop, receiver === proxy ? target : receiver);',
        '    },',
        '    getPrototypeOf() { return Reflect.getPrototypeOf(load()[name]); },',
        '  });',
        '  return proxy;',
        '};',
        'export const Marked = makeLazyCtor("Marked");',
        'export const Lexer = makeLazyCtor("Lexer");',
        'export const Tokenizer = makeLazyCtor("Tokenizer");',
      ].join('\n'),
      loader: 'js',
    }))
    build.onLoad({ filter: /^marked-cjk-friendly$/, namespace: 'lazy-markdown-deps' }, () => ({
      contents: [
        'import { createRequire } from "node:module";',
        'import { basename, dirname, join } from "node:path";',
        'import { fileURLToPath } from "node:url";',
        'const require = createRequire(import.meta.url);',
        'let mod;',
        'const load = () => {',
        '  if (mod !== undefined) return mod;',
        '  const dir = dirname(fileURLToPath(import.meta.url));',
        '  const target = basename(dir) === "chunks" ? join(dir, "markdown-deps.cjs") : join(dir, "chunks", "markdown-deps.cjs");',
        '  mod = require(target);',
        '  return mod;',
        '};',
        'export default function markedCjkFriendly(...args) { return load().markedCjkFriendly(...args); }',
      ].join('\n'),
      loader: 'js',
    }))
  },
})

const makeProviderDataPlugin = (allowedProviders: ReadonlySet<string> | undefined): Plugin => ({
  name: 'provider-data-json-parse',
  setup(build) {
    build.onLoad(
      { filter: /packages[\\/]ai[\\/]dist[\\/]providers[\\/]data[\\/][^\\/]+\.json$/ },
      args => {
        const file = args.path.split(/[\\/]/).at(-1) ?? ''
        const isMetadata = file.startsWith('.')
        const providerId = file.endsWith('.json') ? file.slice(0, -'.json'.length) : file
        if (!isMetadata && allowedProviders !== undefined && !allowedProviders.has(providerId)) {
          return {
            contents: 'export default {};',
            loader: 'js',
          }
        }
        const raw = readFileSync(args.path, 'utf8')
        const compact = JSON.stringify(JSON.parse(raw))
        return {
          contents: `export default JSON.parse(${JSON.stringify(compact)});`,
          loader: 'js',
        }
      }
    )
  },
})

const makeHttpsProxyAgentPlugin = (piRoot: string): Plugin => ({
  name: 'https-proxy-agent-named-export',
  setup(build) {
    build.onResolve({ filter: /^https-proxy-agent$/ }, args => {
      if (args.kind !== 'dynamic-import') return undefined
      return { namespace: 'https-proxy-agent-named-export', path: args.path }
    })
    build.onLoad(
      { filter: /^https-proxy-agent$/, namespace: 'https-proxy-agent-named-export' },
      () => ({
        contents: 'export { HttpsProxyAgent } from "https-proxy-agent";',
        loader: 'js',
        resolveDir: piRoot,
      })
    )
  },
})

const findContainingOutput = (metafile: Metafile, piRoot: string, inputSuffix: string): string => {
  const normalizedSuffix = inputSuffix.replaceAll('\\', '/')
  for (const [outputPath, output] of Object.entries(metafile.outputs)) {
    if (
      Object.keys(output.inputs).some(inputPath =>
        inputPath.replaceAll('\\', '/').endsWith(normalizedSuffix)
      )
    ) {
      return resolve(piRoot, outputPath)
    }
  }
  throw new Error(`Could not locate bundled output containing ${inputSuffix}`)
}

const validateExternalImports = (metafiles: readonly Metafile[]): void => {
  const unexpected = new Set<string>()
  for (const metafile of metafiles) {
    for (const input of Object.values(metafile.inputs)) {
      for (const imported of input.imports) {
        if (!imported.external || isBuiltin(imported.path) || ALLOWED_EXTERNALS.has(imported.path))
          continue
        unexpected.add(imported.path)
      }
    }
  }
  if (unexpected.size > 0) {
    throw new Error(
      `Runtime bundle left unexpected external imports: ${[...unexpected].toSorted().join(', ')}`
    )
  }
}

const totalBytes = (metafiles: readonly Metafile[]): number =>
  metafiles.reduce(
    (sum, metafile) =>
      sum + Object.values(metafile.outputs).reduce((inner, output) => inner + output.bytes, 0),
    0
  )

export interface BuildPiResult {
  readonly bundleDir: string
  readonly entry: string
  readonly files: number
  readonly bytes: number
  readonly metafilePath: string
}

export const DEFAULT_PI_PROVIDERS = ['anthropic', 'github-copilot', 'openai'] as const

const parseAllowedProviders = (
  raw: string | undefined,
  knownProviders: readonly string[]
): ReadonlySet<string> | undefined => {
  const known = new Set(knownProviders)
  if (raw === undefined) {
    const missing = DEFAULT_PI_PROVIDERS.filter(name => !known.has(name))
    if (missing.length > 0) {
      throw new Error(
        `DEFAULT_PI_PROVIDERS contains unknown provider(s): ${missing.join(', ')}. Available: ${knownProviders.join(', ')}`
      )
    }
    return new Set(DEFAULT_PI_PROVIDERS)
  }
  const trimmed = raw.trim()
  if (trimmed === 'all' || trimmed === '*') return undefined
  const requested = trimmed
    .split(',')
    .map(name => name.trim())
    .filter(Boolean)
  if (requested.length === 0) {
    throw new Error('DEV_PI_PROVIDERS did not contain any valid provider names.')
  }
  const unknown = requested.filter(name => !known.has(name))
  if (unknown.length > 0) {
    throw new Error(
      `DEV_PI_PROVIDERS contains unknown provider(s): ${unknown.join(', ')}. Available: ${knownProviders.join(', ')}`
    )
  }
  return new Set(requested)
}

export const buildPiBundle = async (
  root: string = INSTALLATION_ROOT,
  options: { readonly skipTsc?: boolean; readonly piRoot?: string } = {}
): Promise<BuildPiResult> => {
  const piRoot = options.piRoot ?? piRepoRoot(root)
  const tscBin = join(piRoot, 'node_modules', 'typescript', 'bin', 'tsc')
  if (!existsSync(tscBin)) {
    throw new Error(
      `dev-foundation dependencies are not installed in ${piRoot}. Run: npm --prefix vendor/dev-foundation ci --ignore-scripts`
    )
  }
  const knownProviders = assertHydratedModelData(piRoot)
  const allowedProviders = parseAllowedProviders(process.env.DEV_PI_PROVIDERS, knownProviders)
  const cacheDir = join(piRoot, 'node_modules', '.cache', 'dev-build')
  mkdirSync(cacheDir, { recursive: true })

  if (options.skipTsc !== true) {
    for (const wave of BUILD_WAVES) {
      await Promise.all(
        wave.map(pkg =>
          runTsc(tscBin, join(piRoot, 'packages', pkg), join(cacheDir, `${pkg}.tsbuildinfo`))
        )
      )
    }
  }
  syncPiAssets(piRoot)

  const codingAgentDir = join(piRoot, 'packages', 'coding-agent')
  const codingAgentDistDir = join(codingAgentDir, 'dist')
  const aiDistDir = join(piRoot, 'packages', 'ai', 'dist')
  const bundleDir = join(codingAgentDistDir, 'dev-bundle')
  const staging = join(codingAgentDistDir, `.dev-bundle-${randomUUID()}`)
  const esbuild = await import('esbuild')

  const commonOptions: BuildOptions = {
    absWorkingDir: piRoot,
    banner: BANNER,
    bundle: true,
    define: { PI_BUNDLED_NODE: 'true' },
    external: ['@silvia-odwyer/photon-node'],
    format: 'esm',
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
    minifySyntax: true,
    minifyWhitespace: true,
    platform: 'node',
    plugins: [
      makeLazyJitiPlugin(),
      makeLazyUndiciPlugin(),
      makeLazyMarkdownDepsPlugin(),
      makeProviderDataPlugin(allowedProviders),
      makeHttpsProxyAgentPlugin(piRoot),
    ],
    sourcemap: false,
    target: 'node26',
    tsconfigRaw: { compilerOptions: {} },
  }

  try {
    mkdirSync(staging, { recursive: true })
    const mainResult = await esbuild.build({
      ...commonOptions,
      entryNames: '[name]',
      entryPoints: {
        index: join(codingAgentDistDir, 'dev', 'core.js'),
        tui: join(codingAgentDistDir, 'dev', 'tui.js'),
        compaction: join(codingAgentDistDir, 'dev', 'compaction.js'),
        'mcp-internals': join(codingAgentDistDir, 'dev', 'mcp-internals.js'),
        'project-trust': join(codingAgentDistDir, 'dev', 'project-trust.js'),
        'package-manager': join(codingAgentDistDir, 'dev', 'package-manager.js'),
      },
      outdir: staging,
      chunkNames: 'chunks/[name]-[hash]',
      splitting: true,
    })

    if (mainResult.metafile === undefined)
      throw new Error('esbuild did not return a metafile for runtime bundle')

    const bedrockLoaderOutput = findContainingOutput(
      mainResult.metafile,
      piRoot,
      'packages/ai/dist/api/bedrock-converse-stream.lazy.js'
    )
    const oauthLoaderOutput = findContainingOutput(
      mainResult.metafile,
      piRoot,
      'packages/ai/dist/auth/oauth/load.js'
    )
    const imageResizeOutput = findContainingOutput(
      mainResult.metafile,
      piRoot,
      'packages/coding-agent/dist/utils/image-resize.js'
    )
    const configOutput = findContainingOutput(
      mainResult.metafile,
      piRoot,
      'packages/coding-agent/dist/config.js'
    )
    const chunkDir = dirname(bedrockLoaderOutput)
    if (chunkDir !== dirname(oauthLoaderOutput))
      throw new Error('Bedrock and OAuth lazy loaders were emitted into different directories')

    const lazyEntryPoints: Record<string, string> = {
      anthropic: join(aiDistDir, 'auth', 'oauth', 'anthropic.js'),
      'bedrock-converse-stream': join(aiDistDir, 'api', 'bedrock-converse-stream.js'),
      'github-copilot': join(aiDistDir, 'auth', 'oauth', 'github-copilot.js'),
      'google-ai-ultra': join(aiDistDir, 'auth', 'oauth', 'google-ai-ultra.js'),
      'image-resize-worker': join(codingAgentDistDir, 'utils', 'image-resize-worker.js'),
      'kimi-coding': join(aiDistDir, 'auth', 'oauth', 'kimi-coding.js'),
      meta: join(aiDistDir, 'auth', 'oauth', 'meta.js'),
      'openai-chatgpt': join(aiDistDir, 'auth', 'oauth', 'openai-chatgpt.js'),
      'openai-codex': join(aiDistDir, 'auth', 'oauth', 'openai-codex.js'),
      openrouter: join(aiDistDir, 'auth', 'oauth', 'openrouter.js'),
      radius: join(aiDistDir, 'auth', 'oauth', 'radius.js'),
      xai: join(aiDistDir, 'auth', 'oauth', 'xai.js'),
    }

    const oauthLoadSource = readFileSync(
      join(piRoot, 'packages', 'ai', 'src', 'auth', 'oauth', 'load.ts'),
      'utf8'
    )
    for (const match of oauthLoadSource.matchAll(/importOAuthModule\("\.\/([^"]+)\.ts"\)/g)) {
      const flow = match[1]
      if (flow !== undefined && !(flow in lazyEntryPoints)) {
        throw new Error(`OAuth flow "${flow}" is lazily imported but has no lazy bundle entry`)
      }
    }

    const [lazyResult, codemodeWorkerResult, markdownDepsResult] = await Promise.all([
      esbuild.build({
        ...commonOptions,
        entryNames: '[name]',
        entryPoints: lazyEntryPoints,
        outdir: chunkDir,
        splitting: false,
      }),
      esbuild.build({
        ...commonOptions,
        banner: undefined,
        entryNames: '[name]',
        entryPoints: {
          'codemode-worker': join(codingAgentDistDir, 'extensions', 'codemode', 'worker.js'),
        },
        outdir: chunkDir,
        splitting: false,
      }),
      esbuild.build({
        absWorkingDir: piRoot,
        bundle: true,
        format: 'cjs',
        legalComments: 'none',
        logLevel: 'warning',
        metafile: true,
        minifySyntax: true,
        minifyWhitespace: true,
        outfile: join(chunkDir, 'markdown-deps.cjs'),
        platform: 'node',
        sourcemap: false,
        stdin: {
          contents:
            'export { Lexer, Marked, Tokenizer } from "marked"; export { default as markedCjkFriendly } from "marked-cjk-friendly";',
          loader: 'js',
          resolveDir: piRoot,
        },
        target: 'node26',
        tsconfigRaw: { compilerOptions: {} },
      }),
    ])

    if (
      lazyResult.metafile === undefined ||
      codemodeWorkerResult.metafile === undefined ||
      markdownDepsResult.metafile === undefined
    )
      throw new Error('esbuild did not return lazy metafiles for runtime bundle')

    for (const [outputPath, output] of Object.entries(codemodeWorkerResult.metafile.outputs)) {
      const invalid = output.imports.filter(
        imported => imported.kind !== 'import-statement' || !isBuiltin(imported.path)
      )
      if (invalid.length > 0) {
        throw new Error(
          `Codemode worker must only import Node builtins: ${invalid.map(imported => imported.path).join(', ')}`
        )
      }
      if (readFileSync(resolve(piRoot, outputPath), 'utf8').includes('import.meta')) {
        throw new Error('Codemode worker must not use import.meta')
      }
    }

    const imageResizeWorkerOutput = resolve(chunkDir, 'image-resize-worker.js')
    if (dirname(imageResizeOutput) !== dirname(imageResizeWorkerOutput))
      throw new Error(
        'Image resize implementation and worker were emitted into different directories'
      )
    if (dirname(configOutput) !== chunkDir)
      throw new Error('config.ts and codemode-worker were emitted into different directories')

    const metafiles = [
      mainResult.metafile,
      lazyResult.metafile,
      codemodeWorkerResult.metafile,
      markdownDepsResult.metafile,
    ]
    validateExternalImports(metafiles)

    const metafilePath = join(cacheDir, 'metafile.json')
    writeFileSync(metafilePath, JSON.stringify(mainResult.metafile))
    rmSync(bundleDir, { recursive: true, force: true })
    renameSync(staging, bundleDir)
    for (const entry of readdirSync(codingAgentDistDir)) {
      if (entry.startsWith('.dev-bundle-')) {
        rmSync(join(codingAgentDistDir, entry), { recursive: true, force: true })
      }
    }

    const files = new Set(metafiles.flatMap(metafile => Object.keys(metafile.outputs))).size
    const bytes = totalBytes(metafiles)
    return {
      bundleDir,
      entry: join(bundleDir, 'index.js'),
      files,
      bytes,
      metafilePath,
    }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

if (isEntrypoint(import.meta.url)) {
  const result = await buildPiBundle()
  const mib = (result.bytes / (1024 * 1024)).toFixed(2)
  process.stdout.write(
    `runtime bundle ready at ${relative(INSTALLATION_ROOT, result.bundleDir)} (${result.files} files, ${mib} MiB)\n`
  )
}
