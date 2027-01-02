import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lintJobs } from '../scripts/lint.ts'
import { nativeLintCacheKey, runWithNativeLintCache } from '../scripts/lint-native.ts'
import { TERM_GROUPS } from '../scripts/model-text-terms.ts'

const checkout = fileURLToPath(new URL('..', import.meta.url))
const { scripts } = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>
}
const config = JSON.parse(readFileSync(join(checkout, '.oxlintrc.json'), 'utf8')) as {
  jsPlugins: { name: string; specifier: string }[]
}

const absolutePlugins = () =>
  config.jsPlugins.map(({ name, specifier }) => ({ name, specifier: resolve(checkout, specifier) }))

const lintFlags = (script: string): readonly string[] => {
  assert.equal(
    script.trim(),
    'node scripts/lint.ts',
    `npm run lint invokes scripts/lint.ts: ${script}`
  )
  const jobs = lintJobs()
  const oxlint = jobs.find(job => job.label === 'oxlint')
  const oxlintTypes = jobs.find(job => job.label === 'oxlint:types')
  assert.ok(oxlint !== undefined, 'scripts/lint.ts runs oxlint')
  assert.ok(oxlintTypes !== undefined, 'scripts/lint.ts runs oxlint:types')
  for (const job of [oxlint, oxlintTypes]) {
    assert.ok(
      job.args.includes('--disable-nested-config'),
      `${job.label} ignores nested lint configurations`
    )
    assert.ok(job.args.includes('--max-warnings=0'), `${job.label} rejects warnings`)
  }
  return oxlint.args.filter(flag => flag !== '.')
}

const sampleTerms = [
  'lead',
  'coordinator',
  'attempt',
  'outcome',
  'workspace reservation',
  'admission',
  'workspace handoff',
  'sweep',
  'gate',
  'lease',
  'workspace authority',
  'dispatch rule',
  'integration target',
  'residue',
  'dev-cycle',
  'workspace',
]

const termSamples = TERM_GROUPS.map(({ pattern, replacement }) => {
  const term = sampleTerms.find(sample => new RegExp(`^(?:${pattern})$`, 'i').test(sample))
  assert.ok(term !== undefined, `the terms ${pattern} have a sample sentence`)
  if (replacement.kind === 'leave-out') return { term, wording: 'Leave it out.' }
  assert.ok(replacement.wording.trim().length > 0, `the terms ${pattern} have a wording`)
  return { term, wording: replacement.wording }
})

const timers = "import { setTimeout as sleep } from 'node:timers/promises'"
const files: Record<string, string> = {
  'tests/flagged.ts': [
    timers,
    "import * as timers from 'node:timers/promises'",
    "import { scheduler } from 'node:timers/promises'",
    "import * as Effect from 'effect/Effect'",
    'export const awaited = async () => {',
    '  await sleep(20)',
    '  await new Promise(resolve => setTimeout(resolve, 100))',
    '  await new Promise<void>(resolve => { setTimeout(() => resolve(), 100) })',
    '  while (Date.now() < 0) await timers.setTimeout(5)',
    '  await scheduler.wait(5)',
    '}',
    'export const pause = () => sleep(100)',
    'export const raced = Promise.race([Promise.resolve(1), sleep(5000)])',
    'export const slept = Effect.gen(function* () { yield* Effect.sleep(80) })',
    '',
  ].join('\n'),
  'tests/allowed.ts': [
    "import * as Effect from 'effect/Effect'",
    'export const later = (action: () => void) => setTimeout(action, 1500)',
    'export const slow = Effect.succeed(1).pipe(Effect.delay(300))',
    '',
  ].join('\n'),
  'tests/wait.ts': [timers, 'export const pause = () => sleep(100)', ''].join('\n'),
  'src/runtime.ts': [timers, 'export const backoff = () => sleep(100)', ''].join('\n'),
  'src/worded.ts': [
    "export const refusal = 'The lead must wait for the sweep'",
    ['export const counted = (runs: number) => `$', '{runs} attempts`'].join(''),
    "export const role = 'lead'",
    "export const query = 'SELECT id FROM reservations WHERE id = ?'",
    "export const plain = 'Dev must switch checkouts first'",
    "export const refused = 'Cannot UPDATE during the sweep'",
    'declare const count: (value: number, noun: string) => string',
    ['export const freed = (n: number) => `✓ $', "{count(n, 'reservation')} released`"].join(''),
    ['export const scope = (parent?: string) => `$', "{parent ?? 'lead'}:`"].join(''),
    "export const first = 'DELETE cannot run during the sweep.'",
    "export const state = (name: string) => name + ' is ' + 'parked'",
    "export const file = (directory: string) => directory + '/' + 'attempts'",
    "export const noun = 'The task keeps this workspace'",
    "export const named = 'Run dev workspace release 1, `workspace` or [dev workspace]'",
    "const ROLE = 'lead'",
    ['export const waits = (runs: number) => `The $', '{ROLE} has $', '{runs} runs`'].join(''),
    "const STATES = { held: 'parked', free: 'open' } as const",
    "export const seen = (state: 'held' | 'free') => 'Now ' + STATES[state]",
    "const KIND = 'child'",
    'export const same = (kind: string) => kind === KIND',
    "export const shown = 'dev/work-outcome'",
    "export const label = 'dev/workspace-switch'",
    'const SHIFT = `lead`',
    ['export const turns = (runs: number) => `The $', '{SHIFT} took $', '{runs} runs`'].join(''),
    "export const versioned = 'dev/work-outcome-2'",
    "const MODES = { held: 'parked', free: 'open' } as const",
    "export const open = 'Now ' + MODES.free",
    'export const backticked = `dev/work-outcome`',
    "export const quit = 'A workspace release that started did not finish'",
    "export const usage = 'Usage: workspace release <task-id>'",
    "export const wait = 'Wait for the workspace release.'",
    "export const listed = 'Run `dev workspace` to list tasks'",
    "const SPREAD = [...['open', 'idle'], 'parked'] as const",
    "export const shifted = 'Now ' + SPREAD[2]",
    "const { labels } = { labels: { held: 'parked' } }",
    "export const kept = 'Now ' + labels.held",
    "export const ours = 'This is the dev workspace'",
    "export const page = '(() => { const stub = { controller: null }; return stub })()'",
    [
      'export const pageAt = (n: number) => `(() => { const stub = { controller: $',
      '{n} }; return stub })()`',
    ].join(''),
    "export const notPage = '(() => { the controller waits })'",
    "export const inside = 'See (() => { controller })() here'",
    '',
  ].join('\n'),
  'src/term-groups.ts': [
    ...termSamples.map(({ term }, index) => `export const s${index} = 'Wait for the ${term} now'`),
    '',
  ].join('\n'),
  'tests/worded.ts': ["export const name = 'the lead waits for the sweep'", ''].join('\n'),
  'tests/disabled-line.ts': [
    timers,
    'export const f = async () => {',
    '  // oxlint-disable-next-line dev/no-fixed-sleep',
    '  await sleep(20)',
    '}',
    '',
  ].join('\n'),
  'tests/disabled-file.ts': [
    '/* oxlint-disable */',
    timers,
    'export const f = async () => { await sleep(20) }',
    '',
  ].join('\n'),
  'tests/disabled-later.ts': [
    timers,
    '/* eslint-disable dev/no-fixed-sleep, dev/no-source-comments */',
    'export const f = async () => { await sleep(20) }',
    '',
  ].join('\n'),
  'tests/nested/.oxlintrc.json': JSON.stringify({
    jsPlugins: absolutePlugins(),
    rules: { 'dev/no-fixed-sleep': 'off', 'dev/no-source-comments': 'off' },
  }),
  'tests/nested/sleeps.ts': [timers, 'export const f = async () => { await sleep(20) }', ''].join(
    '\n'
  ),
  'src/fs-blind.ts': [
    "import { mkdirSync, readFileSync, statSync } from 'node:fs'",
    "import { readdir } from 'node:fs/promises'",
    "import * as fs from 'node:fs'",
    'export const blindRethrow = (path: string) => {',
    '  try {',
    '    mkdirSync(path)',
    '  } catch {',
    "    throw new Error('unsafe-path')",
    '  }',
    '}',
    'export const unusedParamRethrow = async (path: string) => {',
    '  try {',
    '    return await readdir(path)',
    '  } catch (cause) {',
    "    throw new Error('unsafe-path')",
    '  }',
    '}',
    'export const blindReadBool = (path: string): boolean => {',
    '  try {',
    "    return readFileSync(path, 'utf8').trim().length > 0",
    '  } catch {',
    '    return false',
    '  }',
    '}',
    'export const namespaceReadBool = (path: string): boolean => {',
    '  try {',
    "    return fs.readFileSync(path, 'utf8').length > 0",
    '  } catch {',
    '    return true',
    '  }',
    '}',
    'export const inspectedRethrow = (path: string) => {',
    '  try {',
    '    mkdirSync(path)',
    '  } catch (cause) {',
    '    throw new Error(String(cause))',
    '  }',
    '}',
    'export const inspectedReadBool = (path: string): boolean | undefined => {',
    '  try {',
    "    return readFileSync(path, 'utf8').length > 0",
    '  } catch (cause) {',
    "    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return false",
    '    return undefined',
    '  }',
    '}',
    'export const statProbe = (path: string): boolean => {',
    '  try {',
    '    return statSync(path).isFile()',
    '  } catch {',
    '    return false',
    '  }',
    '}',
    'export const optionalRead = (path: string): string | undefined => {',
    '  try {',
    "    return readFileSync(path, 'utf8')",
    '  } catch {',
    '    return undefined',
    '  }',
    '}',
    'export const vacuousGuardReadBool = (path: string): boolean => {',
    '  try {',
    "    return readFileSync(path, 'utf8').length > 0",
    '  } catch (cause) {',
    '    if (cause instanceof Error) return false',
    '    return false',
    '  }',
    '}',
    'export const vacuousChainedGuardReadBool = (path: string): boolean => {',
    '  try {',
    "    return readFileSync(path, 'utf8').length > 0",
    '  } catch (cause) {',
    '    if (cause instanceof Error) return false',
    "    if (typeof cause === 'string') return false",
    '    return false',
    '  }',
    '}',
    'export const vacuousTernaryReadBool = (path: string): boolean => {',
    '  try {',
    "    return readFileSync(path, 'utf8').length > 0",
    '  } catch (cause) {',
    '    return cause instanceof Error ? false : false',
    '  }',
    '}',
    'export const vacuousGuardRethrow = (path: string) => {',
    '  try {',
    '    mkdirSync(path)',
    '  } catch (cause) {',
    "    if (cause instanceof Error) throw new Error('unsafe-path')",
    "    throw new Error('unsafe-path')",
    '  }',
    '}',
    'export const loggedReadBool = (path: string): boolean => {',
    '  try {',
    "    return readFileSync(path, 'utf8').length > 0",
    '  } catch (cause) {',
    "    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return false",
    '    console.error(cause)',
    '    return false',
    '  }',
    '}',
    '',
  ].join('\n'),
  'src/identical-branches.ts': [
    'export const deadTernary = (cause: unknown) => (cause instanceof Error ? undefined : undefined)',
    "export const deadObjTernary = (cause: unknown) => (cause instanceof Error ? { state: 'missing' } : { state: 'missing' })",
    'export const deadIfElse = (flag: boolean) => {',
    '  if (flag) return 1',
    '  else { return 1 }',
    '}',
    'export const okTernary = (flag: boolean) => (flag ? 1 : 2)',
    'export const okIfElse = (flag: boolean) => {',
    '  if (flag) return 1',
    '  return 2',
    '}',
    '',
  ].join('\n'),
  'src/sqlite-changes.ts': [
    "export const badLiteral = 'SELECT changes() AS count'",
    'export const badTemplate = `SELECT  changes ()`',
    "export const okQuery = 'UPDATE items SET value=? WHERE id=?'",
    '',
  ].join('\n'),
  'src/enotdir-missing.ts': [
    "export const bad = (code: string) => code === 'ENOENT' || code === 'ENOTDIR'",
    "export const ok = (code: string) => code === 'ENOENT'",
    '',
  ].join('\n'),
  'src/realpath-bad.ts': [
    "import { realpathSync } from 'node:fs'",
    "import * as fs from 'node:fs'",
    'export const jsDirect = (path: string) => realpathSync(path)',
    'export const jsNamespace = (path: string) => fs.realpathSync(path)',
    'export const nativeDirect = (path: string) => realpathSync.native(path)',
    'export const nativeNamespace = (path: string) => fs.realpathSync.native(path)',
    '',
  ].join('\n'),
  'src/import-meta-url.ts': [
    "import { fileURLToPath } from 'node:url'",
    'export const bad = fileURLToPath(import.meta.url)',
    '',
  ].join('\n'),
  'src/core/installation-root.ts': [
    "import { fileURLToPath } from 'node:url'",
    'export const ok = fileURLToPath(import.meta.url)',
    '',
  ].join('\n'),
  'src/migration-bad.ts': [
    "export const pragma = 'PRAGMA user_version = 2'",
    'export const schemaVersion = 2',
    'export const migrateSchema = () => undefined',
    'export interface State { readonly schema_version: number }',
    '',
  ].join('\n'),
  'src/core/pi-runtime.ts': [
    'export const marker = { schemaVersion: 1 }',
    "export const ok = () => import('@earendil-works/pi-coding-agent/dist/core/keys.js')",
    '',
  ].join('\n'),
  'src/core/pi-internals.ts': [
    "import type * as Theme from '../../.dev/pi-release/packages/coding-agent/dist/modes/interactive/theme/theme.js'",
    "import { importPiModule } from './pi-runtime.ts'",
    'export const load = (path: string) => importPiModule<typeof Theme>(path)',
    '',
  ].join('\n'),
  'src/boundary-bad.ts': [
    "import http from 'node:http'",
    "import { execFile } from 'node:child_process'",
    "import { DatabaseSync } from 'node:sqlite'",
    "import { Worker } from 'node:worker_threads'",
    'export const refs = [http, execFile, DatabaseSync, Worker]',
    '',
  ].join('\n'),
  'src/boundary-type-ok.ts': [
    "import type * as Http from 'node:http'",
    'export type Req = Http.IncomingMessage',
    '',
  ].join('\n'),
  'src/core/git-discovery.ts': [
    "import { execFile } from 'node:child_process'",
    'export const run = execFile',
    '',
  ].join('\n'),
  'src/workspace/bad.ts': [
    "import { linkSync, unlinkSync } from 'node:fs'",
    "export const publish = () => linkSync('a', 'b')",
    "export const prune = ['worktree', 'prune']",
    "export const doubleForce = ['worktree', 'remove', '--force', '--force', '--', 'p']",
    "export const graphqlOk = ['api', '-f', 'a=1', '-f', 'b=2']",
    "export const badLock = () => unlinkSync('/tmp/foo.lock')",
    '',
  ].join('\n'),
  'src/workspace/runtime-coordination.ts': [
    "import { unlinkSync } from 'node:fs'",
    "export const okLock = () => unlinkSync('/tmp/foo.lock')",
    '',
  ].join('\n'),
  'src/work/wait-guard.ts': [
    "import { join } from 'node:path'",
    "export const x = join('a', 'b')",
    "export const bypass = process.env.DEV_DISABLE_WAIT_GUARD === '1'",
    '',
  ].join('\n'),
  'src/work/ui-bad.ts': [
    "import { createVisualExtensions } from '../ui/index.ts'",
    'export const used = createVisualExtensions',
    '',
  ].join('\n'),
  'src/ui/boundary-ok.ts': [
    "import { errorText } from '../core/error-text.ts'",
    'export const ok = [errorText]',
    '',
  ].join('\n'),
  'src/pi-subpath-bad.ts': [
    "import { importPiModule } from './pi-runtime.ts'",
    "import { keys } from '@earendil-works/pi-coding-agent/dist/core/keys.js'",
    "import type { importPiModule as OkType } from './pi-runtime.ts'",
    "import type * as OkTui from '@earendil-works/pi-tui'",
    "import type * as OkCodemode from '@earendil-works/pi-codemode/source'",
    "import type * as BadNodeModules from '../../node_modules/@earendil-works/pi-tui/dist/index.js'",
    "import type * as BadDist from '@earendil-works/pi-coding-agent/dist/core/project-trust.js'",
    "export const a = () => importPiModule('/tmp/pi.js')",
    "export const b = () => import('@earendil-works/pi-coding-agent/dist/core/keys.js')",
    "export const c = (ns: { importPiModule: (p: string) => unknown }) => ns.importPiModule('/tmp/pi.js')",
    "export type BadInline = import('@earendil-works/pi-coding-agent/dist/core/project-trust.js').ResolveProjectTrustedOptions",
    "export { importPiModule } from './pi-runtime.ts'",
    "export type { Theme } from '../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js'",
    "export * from '@earendil-works/pi-coding-agent/dist/core/project-trust.js'",
    "import type * as BadVendorPi from '../../vendor/dev-foundation/packages/coding-agent/dist/index.js'",
    "export const d = () => import('../../.dev/pi-release/packages/coding-agent/dist/dev-bundle/index.js')",
    "export type { ParsedCodemodeSource } from '@earendil-works/pi-codemode/source'",
    'export type T = [typeof OkType, typeof OkTui, typeof OkCodemode, typeof BadNodeModules, typeof BadDist, typeof BadVendorPi]',
    'export const used = keys',
    '',
  ].join('\n'),
  'src/web/boundary-bad.ts': [
    "import { WorkspaceId } from '../workspace/domain.ts'",
    "export { createWorkExtension } from '../work/index.ts'",
    "export const dyn = () => import('../launcher/preferences.ts')",
    "export type BadType = import('../workspace/runtime-coordination.ts').CoordinationOptions",
    'export const used = WorkspaceId',
    '',
  ].join('\n'),
  'src/web/boundary-ok.ts': [
    "import { acquireExclusiveLock } from '../core/lock-file.ts'",
    'export const ok = [acquireExclusiveLock]',
    '',
  ].join('\n'),
  'src/work/internal-bad.ts': [
    "import { read } from '../web/network.ts'",
    "export { run } from '../workspace/host.ts'",
    "export * from '../compaction/engine.ts'",
    "export const dyn = () => import('../launcher/session-modules.ts')",
    "export type BadInternal = typeof import('../workspace/host.ts')",
    'export const used = read',
    '',
  ].join('\n'),
  'src/core/process-family.ts': [
    "import type { WorkspaceProcess } from '../workspace/domain.ts'",
    "import { WorkspaceId } from '../workspace/domain.ts'",
    "export type Q = import('../workspace/domain.ts').WorkspaceProcess",
    'export type P = WorkspaceProcess',
    'export const id = WorkspaceId',
    '',
  ].join('\n'),
  'src/unregistered/bad.ts': [
    "import { errorText } from '../core/error-text.ts'",
    'export const used = errorText',
    '',
  ].join('\n'),
  'src/launcher/unregistered-bad.ts': [
    "import { value } from '../unregistered/mod.ts'",
    'export const used = value',
    '',
  ].join('\n'),
  'src/launcher/boundary-ok.ts': [
    "import { createWebExtension } from '../web/index.ts'",
    "import { createWorkExtension } from '../work/index.ts'",
    "import { makeWorkspaceHost } from '../workspace/index.ts'",
    "import { createBackgroundCompaction } from '../compaction/index.ts'",
    "import { errorText } from '../core/error-text.ts'",
    "import { internal } from './runtime.ts'",
    "export const dyn = () => import('../web/session-renderer.ts')",
    'export const ok = [createWebExtension, createWorkExtension, makeWorkspaceHost, createBackgroundCompaction, errorText, internal]',
    '',
  ].join('\n'),
  'tests/bad-profiles.ts': [
    "import { join } from 'node:path'",
    "const devRoot = '/repo'",
    "const sandbox = '/tmp'",
    "export const badRel = '../profiles/manifest.json'",
    "export const badJoin = join(devRoot, 'profiles')",
    "export const okFixture = join(sandbox, 'profiles')",
    '',
  ].join('\n'),
  'src/module-too-long.ts': `${Array.from({ length: 1001 }, (_, index) => `export const v${index} = ${index}`).join('\n')}\n`,
  'src/module-at-limit.ts': `${Array.from({ length: 1000 }, (_, index) => `export const v${index} = ${index}`).join('\n')}\n`,
  'tests/module-too-long.ts': `${Array.from({ length: 1001 }, (_, index) => `export const v${index} = ${index}`).join('\n')}\n`,
  'src/http-handler-bad.ts': [
    "import { createServer } from 'node:http'",
    "import * as https from 'node:https'",
    'declare const handleRequest: (req: unknown, res: unknown) => Promise<void>',
    'export const asyncNamed = createServer(async (_req, _res) => {',
    '  await handleRequest(_req, _res)',
    '})',
    'export const asyncWithOptions = https.createServer({}, async (_req, _res) => {',
    '  await handleRequest(_req, _res)',
    '})',
    'export const voidWithoutCatch = createServer((req, res) => {',
    '  void handleRequest(req, res)',
    '})',
    '',
  ].join('\n'),
  'src/http-handler-ok.ts': [
    "import { createServer } from 'node:http'",
    'declare const handleRequest: (req: unknown, res: unknown) => Promise<void>',
    'export const syncCaught = createServer((req, res) => {',
    '  handleRequest(req, res).catch(() => {',
    '    res.end()',
    '  })',
    '})',
    'export const voidCaught = createServer((req, res) => {',
    '  void handleRequest(req, res).catch(() => {',
    '    res.end()',
    '  })',
    '})',
    'export const plainSync = createServer((_req, res) => {',
    '  res.end()',
    '})',
    '',
  ].join('\n'),
  'src/git-spawn-bad.ts': [
    "import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'",
    "import * as cp from 'node:child_process'",
    "export const a = () => spawnSync('git', ['status'])",
    "export const b = () => execFileSync('/usr/bin/git', ['status'])",
    "export const c = () => spawn(`git`, ['status'])",
    "export const d = () => execFile('git', ['status'], () => undefined)",
    "export const e = () => cp.spawnSync('git', ['status'])",
    '',
  ].join('\n'),
  'src/git-spawn-ok.ts': [
    "import { spawnSync } from 'node:child_process'",
    'declare const gitExecutable: () => string',
    "export const wrapped = () => spawnSync(gitExecutable(), ['status'])",
    "export const other = () => spawnSync('ls', ['-la'])",
    '',
  ].join('\n'),
  'tests/throws-bad.ts': [
    "import assert from 'node:assert/strict'",
    "import { rejects, throws } from 'node:assert/strict'",
    'export const a = (fn: () => void) => assert.throws(fn)',
    "export const b = (fn: () => void) => assert.throws(fn, 'should fail')",
    'export const c = (fn: () => void) => assert.throws(fn, `should fail`)',
    'export const d = (fn: () => void) => assert.throws(fn, null)',
    'export const e = (fn: () => void) => assert.throws(fn, undefined)',
    'export const f = (fn: () => void) => throws(fn)',
    'export const g = (fn: () => Promise<void>) => assert.rejects(fn)',
    "export const h = (fn: () => Promise<void>) => assert.rejects(fn, 'should fail')",
    'export const i = (fn: () => Promise<void>) => assert.rejects(fn, `should fail`)',
    'export const j = (fn: () => Promise<void>) => assert.rejects(fn, null)',
    'export const k = (fn: () => Promise<void>) => assert.rejects(fn, undefined)',
    'export const l = (fn: () => Promise<void>) => rejects(fn)',
    '',
  ].join('\n'),
  'tests/throws-ok.ts': [
    "import assert from 'node:assert/strict'",
    "import { rejects, throws } from 'node:assert/strict'",
    'export const a = (fn: () => void) => assert.throws(fn, /boom/)',
    'export const b = (fn: () => void) => assert.throws(fn, TypeError)',
    "export const c = (fn: () => void) => assert.throws(fn, { code: 'ENOENT' })",
    'export const d = (fn: () => void) => assert.throws(fn, err => err instanceof Error)',
    'export const e = (fn: () => void, expected: RegExp) => throws(fn, expected)',
    'export const f = (fn: () => Promise<void>) => assert.rejects(fn, /boom/)',
    'export const g = (fn: () => Promise<void>) => assert.rejects(fn, TypeError)',
    "export const h = (fn: () => Promise<void>) => assert.rejects(fn, { code: 'ENOENT' })",
    'export const i = (fn: () => Promise<void>) => assert.rejects(fn, err => err instanceof Error)',
    'export const j = (fn: () => Promise<void>, expected: RegExp) => rejects(fn, expected)',
    '',
  ].join('\n'),
}

const expected: Record<string, string[]> = {
  'tests/flagged.ts': [6, 7, 8, 9, 10, 12, 13, 14].map(line => `no-fixed-sleep:${line}`),
  'src/worded.ts': [1, 2, 6, 8, 10, 11, 13, 15, 17, 21, 23, 25, 28, 29, 31, 33, 35, 37, 40, 41].map(
    line => `no-internal-terms:${line}`
  ),
  'src/term-groups.ts': termSamples.map((_, index) => `no-internal-terms:${index + 1}`),
  'src/fs-blind.ts': [
    ...[7, 14, 21, 28, 64, 72, 81, 88].map(line => `no-blind-fs-catch:${line}`),
    'no-identical-branches:82',
  ],
  'src/identical-branches.ts': [
    'no-identical-branches:1',
    'no-identical-branches:2',
    'no-identical-branches:4',
  ],
  'src/sqlite-changes.ts': ['no-select-changes:1', 'no-select-changes:2'],
  'src/enotdir-missing.ts': ['no-enotdir-as-missing:1'],
  'src/realpath-bad.ts': ['no-js-realpath:3', 'no-js-realpath:4'],
  'src/import-meta-url.ts': ['no-import-meta-file-url:2'],
  'src/migration-bad.ts': [
    'no-schema-migrations:1',
    'no-schema-migrations:2',
    'no-schema-migrations:3',
    'no-schema-migrations:4',
  ],
  'src/boundary-bad.ts': [
    'effect-boundary:1',
    'effect-boundary:2',
    'effect-boundary:3',
    'effect-boundary:4',
  ],
  'src/workspace/bad.ts': [
    'no-unsafe-workspace-ops:1',
    'no-unsafe-workspace-ops:2',
    'no-unsafe-workspace-ops:3',
    'no-unsafe-workspace-ops:4',
    'no-unsafe-workspace-ops:6',
  ],
  'src/work/wait-guard.ts': ['pure-modules:1', 'pure-modules:3'],
  'src/work/ui-bad.ts': ['domain-boundaries:1'],
  'src/pi-subpath-bad.ts': [
    'pi-subpath-allowlist:1',
    'pi-subpath-allowlist:2',
    'pi-subpath-allowlist:6',
    'pi-subpath-allowlist:7',
    'pi-subpath-allowlist:8',
    'pi-subpath-allowlist:9',
    'pi-subpath-allowlist:10',
    'pi-subpath-allowlist:11',
    'pi-subpath-allowlist:12',
    'pi-subpath-allowlist:13',
    'pi-subpath-allowlist:14',
    'pi-subpath-allowlist:15',
    'pi-subpath-allowlist:16',
  ],
  'src/web/boundary-bad.ts': [
    'domain-boundaries:1',
    'domain-boundaries:2',
    'domain-boundaries:3',
    'domain-boundaries:4',
  ],
  'src/work/internal-bad.ts': [
    'domain-boundaries:1',
    'domain-boundaries:2',
    'domain-boundaries:3',
    'domain-boundaries:4',
    'domain-boundaries:5',
  ],
  'src/core/process-family.ts': [
    'domain-boundaries:1',
    'domain-boundaries:2',
    'domain-boundaries:3',
  ],
  'src/unregistered/bad.ts': ['domain-boundaries:1'],
  'src/launcher/unregistered-bad.ts': ['domain-boundaries:1'],
  'tests/bad-profiles.ts': ['no-real-profiles-in-tests:4', 'no-real-profiles-in-tests:5'],
  'src/module-too-long.ts': ['max-module-lines:1'],
  'src/http-handler-bad.ts': [
    'effect-boundary:1',
    'effect-boundary:2',
    'no-unhandled-http-handler:4',
    'no-unhandled-http-handler:7',
    'no-unhandled-http-handler:11',
  ],
  'src/http-handler-ok.ts': ['effect-boundary:1'],
  'src/git-spawn-bad.ts': [
    'effect-boundary:1',
    'effect-boundary:2',
    'no-raw-git-spawn:3',
    'no-raw-git-spawn:4',
    'no-raw-git-spawn:5',
    'no-raw-git-spawn:6',
    'no-raw-git-spawn:7',
  ],
  'src/git-spawn-ok.ts': ['effect-boundary:1'],
  'tests/throws-bad.ts': [
    'require-assert-throws-matcher:3',
    'require-assert-throws-matcher:4',
    'require-assert-throws-matcher:5',
    'require-assert-throws-matcher:6',
    'require-assert-throws-matcher:7',
    'require-assert-throws-matcher:8',
    'require-assert-throws-matcher:9',
    'require-assert-throws-matcher:10',
    'require-assert-throws-matcher:11',
    'require-assert-throws-matcher:12',
    'require-assert-throws-matcher:13',
    'require-assert-throws-matcher:14',
  ],
  'tests/disabled-line.ts': ['no-source-comments:1'],
  'tests/disabled-file.ts': ['no-source-comments:1'],
  'tests/disabled-later.ts': ['no-source-comments:1'],
  'tests/nested/sleeps.ts': ['no-fixed-sleep:2'],
}

interface Diagnostic {
  readonly code: string
  readonly filename: string
  readonly message: string
  readonly labels: readonly { readonly span: { readonly line: number } }[]
}

const fixture = mkdtempSync(join(tmpdir(), 'dev-code-policy-'))
try {
  writeFileSync(
    join(fixture, '.oxlintrc.json'),
    JSON.stringify({
      ...config,
      jsPlugins: absolutePlugins(),
    })
  )
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(fixture, path)), { recursive: true })
    writeFileSync(join(fixture, path), content)
  }
  const flags = lintFlags(scripts.lint ?? '')
  assert.ok(flags.includes('--disable-nested-config'), 'lint ignores nested lint configurations')
  const linted = spawnSync(
    join(checkout, 'node_modules', '.bin', 'oxlint'),
    [...flags.filter(flag => !flag.startsWith('--max-warnings')), '-f', 'json', '.'],
    { cwd: fixture, encoding: 'utf8' }
  )
  assert.equal(linted.error, undefined)
  const output = linted.stdout
  const reported: Record<string, string[]> = {}
  const termMessages = new Map<number, string>()
  for (const diagnostic of (JSON.parse(output) as { diagnostics: Diagnostic[] }).diagnostics) {
    const rule = /^dev\((.+)\)$/.exec(diagnostic.code)?.[1]
    if (rule === undefined) continue
    for (const label of diagnostic.labels) {
      ;(reported[diagnostic.filename] ??= []).push(`${rule}:${label.span.line}`)
      if (diagnostic.filename === 'src/term-groups.ts')
        termMessages.set(label.span.line, diagnostic.message)
    }
  }
  termSamples.forEach(({ term, wording }, index) => {
    const message = termMessages.get(index + 1) ?? ''
    assert.ok(message.includes(`"${term}"`), `the error names "${term}": ${message}`)
    assert.ok(message.includes(wording), `the error for "${term}" gives "${wording}": ${message}`)
  })
  for (const lines of Object.values(reported)) lines.sort((a, b) => a.localeCompare(b))
  for (const lines of Object.values(expected)) lines.sort((a, b) => a.localeCompare(b))
  assert.deepEqual(reported, expected)

  const baseCacheInput = {
    source: 'int ok(void) { return 0; }',
    script: 'script-v1',
    flags: ['-Wall', '-Werror'],
    clangVersion: 'Apple clang version 17.0.0',
    headers: [['node_api.h', '#define NAPI_VERSION 8']] as const,
  }
  const baseKey = nativeLintCacheKey(baseCacheInput)
  assert.notEqual(
    nativeLintCacheKey({ ...baseCacheInput, source: 'int ok(void) { return 1; }' }),
    baseKey,
    'changing C source invalidates native lint cache'
  )
  assert.notEqual(
    nativeLintCacheKey({ ...baseCacheInput, script: 'script-v2' }),
    baseKey,
    'changing lint script invalidates native lint cache'
  )
  assert.notEqual(
    nativeLintCacheKey({ ...baseCacheInput, flags: ['-Wall'] }),
    baseKey,
    'changing clang flags invalidates native lint cache'
  )
  assert.notEqual(
    nativeLintCacheKey({ ...baseCacheInput, clangVersion: 'Apple clang version 18.0.0' }),
    baseKey,
    'changing clang version invalidates native lint cache'
  )
  assert.notEqual(
    nativeLintCacheKey({
      ...baseCacheInput,
      headers: [['node_api.h', '#define NAPI_VERSION 9']] as const,
    }),
    baseKey,
    'changing Node headers invalidates native lint cache'
  )
  const stampPath = join(fixture, 'native-lint-cache', 'stamp.json')
  let clangCalls = 0
  const failing = await runWithNativeLintCache({
    stampPath,
    key: baseKey,
    bypass: false,
    run: async () => {
      clangCalls += 1
      return false
    },
  })
  assert.deepEqual(failing, { cached: false, passed: false })
  assert.equal(clangCalls, 1)
  const miss = await runWithNativeLintCache({
    stampPath,
    key: baseKey,
    bypass: false,
    run: async () => {
      clangCalls += 1
      return true
    },
  })
  assert.deepEqual(miss, { cached: false, passed: true })
  assert.equal(clangCalls, 2)
  const cacheHit = await runWithNativeLintCache({
    stampPath,
    key: baseKey,
    bypass: false,
    run: async () => {
      clangCalls += 1
      return true
    },
  })
  assert.deepEqual(cacheHit, { cached: true, passed: true })
  assert.equal(clangCalls, 2, 'cache hit skips clang')
  const bypassed = await runWithNativeLintCache({
    stampPath,
    key: baseKey,
    bypass: true,
    run: async () => {
      clangCalls += 1
      return true
    },
  })
  assert.deepEqual(bypassed, { cached: false, passed: true })
  assert.equal(clangCalls, 3, 'DEV_NO_LINT_CACHE bypasses cache')

  const walkTs = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) return walkTs(full)
      return entry.name.endsWith('.ts') ? [full] : []
    })
  const repoFiles = ['src', 'tests', 'scripts'].flatMap(dir => walkTs(join(checkout, dir)))
  const repoContents = new Map(repoFiles.map(file => [file, readFileSync(file, 'utf8')]))
  const unusedSchemas: string[] = []
  for (const [file, content] of repoContents) {
    if (!file.startsWith(join(checkout, 'src'))) continue
    for (const match of content.matchAll(/export const ([A-Za-z0-9_]*Schema)\b/g)) {
      const name = match[1]!
      const pattern = new RegExp(`\\b${name}\\b`, 'g')
      let runtimeUses = 0
      for (const [otherFile, otherContent] of repoContents) {
        for (const hit of otherContent.matchAll(pattern)) {
          const before = otherContent.slice(Math.max(0, hit.index - 32), hit.index)
          if (otherFile === file && before.endsWith('export const ')) continue
          if (/typeof\s+$/.test(before) || /import\s+type\b/.test(before)) continue
          runtimeUses += 1
        }
      }
      if (runtimeUses === 0) unusedSchemas.push(`${relative(checkout, file)}:${name}`)
    }
  }
  assert.deepEqual(
    unusedSchemas,
    [],
    `exported runtime schemas with no runtime consumers should be plain TypeScript types: ${unusedSchemas.join(', ')}`
  )

  console.log(
    'code policy: fixed delays in tests, blind filesystem catches in src, unhandled http handlers in src, internal terms in src text with their wording, line, file and later disable directives, native lint cache keys, unused runtime schemas and nested lint configurations passed'
  )
} finally {
  rmSync(fixture, { recursive: true, force: true })
}
