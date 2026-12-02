import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lintJobs } from '../scripts/lint.ts'
import {
  checkNativeSource,
  nativeLintCacheKey,
  runWithNativeLintCache,
} from '../scripts/lint-native.ts'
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
    "export const named = 'Run dev workspace release 1, /workspace resume or [dev workspace]'",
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
  'src/gh-token.ts': [
    'declare const execFile: (cmd: string, args: readonly string[]) => void',
    "execFile('gh', ['auth', 'token'])",
    "execFile('gh', ['auth', 'token', '--hostname', 'github.com'])",
    '',
  ].join('\n'),
  'src/json-eq.ts': [
    'export const bad = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)',
    'export const ok = (a: unknown) => JSON.stringify(a) === "{}"',
    '',
  ].join('\n'),
  'scripts/argv-realpath.ts': [
    "import { realpathSync } from 'node:fs'",
    'export const bad = process.argv[1] !== undefined && realpathSync(process.argv[1]) === "/x"',
    'export const ok = () => {',
    '  try {',
    '    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === "/x"',
    '  } catch {',
    '    return false',
    '  }',
    '}',
    '',
  ].join('\n'),
  'src/heavy-imports.ts': [
    "import { request } from 'node:http'",
    "import type { IncomingMessage } from 'node:http'",
    "import { parseHTML } from 'linkedom'",
    'export const keep = [request, parseHTML]',
    'export type Ok = IncomingMessage',
    '',
  ].join('\n'),
  'src/void-terminate.ts': [
    'declare const Effect: { sync: (f: () => void) => void; promise: (f: () => Promise<number>) => void }',
    'declare const worker: { terminate: () => Promise<number> }',
    'export const bad = () => Effect.sync(() => { void worker.terminate() })',
    'export const ok = () => Effect.promise(() => worker.terminate())',
    '',
  ].join('\n'),
  'src/import-meta-url.ts': [
    "import { fileURLToPath } from 'node:url'",
    'export const bad = fileURLToPath(import.meta.url)',
    '',
  ].join('\n'),
  'src/installation-root.ts': [
    "import { fileURLToPath } from 'node:url'",
    'export const ok = fileURLToPath(import.meta.url)',
    '',
  ].join('\n'),
  'src/acquire-interrupt.ts': [
    'declare const Effect: Record<string, (...args: unknown[]) => unknown>',
    'declare const wait: { pipe: (...args: unknown[]) => unknown }',
    'export const badDirect = Effect.acquireUseRelease(Effect.onInterrupt(Effect.void, () => Effect.void), () => Effect.void, () => Effect.void)',
    'export const badNested = Effect.acquireRelease(Effect.suspend(() => wait.pipe(Effect.onInterrupt(() => Effect.void))), () => Effect.void)',
    'export const okInterruptible = Effect.acquireUseRelease(Effect.interruptible(Effect.onInterrupt(Effect.void, () => Effect.void)), () => Effect.void, () => Effect.void)',
    'export const okMask = Effect.acquireUseRelease(Effect.uninterruptibleMask((restore: (x: unknown) => unknown) => restore(wait).pipe(Effect.onInterrupt(() => Effect.void))), () => Effect.void, () => Effect.void)',
    '',
  ].join('\n'),
  'src/git-env-partial.ts': ["export const badList = ['GIT_DIR', 'GIT_WORK_TREE']", ''].join('\n'),
  'src/git-env-direct.ts': ['export const badDirect = process.env.GIT_COMMON_DIR', ''].join('\n'),
  'src/git-env-child.ts': ["export const childEnv = { 'GIT_DIR': '/tmp/repo.git' }", ''].join('\n'),
  'src/git-env-complete.ts': [
    "export const complete = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT']",
    '',
  ].join('\n'),
  'src/gitdir-multiline.ts': [
    String.raw`export const bad = /^gitdir:\s*(.+)$/m`,
    String.raw`export const ok = /^gitdir:\s*([^\r\n]+)(?:\r?\n)?$/`,
    '',
  ].join('\n'),
  'src/system-error-name.ts': [
    "import { getSystemErrorName } from 'node:util'",
    'export const bad = (code: number) => getSystemErrorName(-code)',
    'export const ok = (code: number) => {',
    '  try {',
    '    return getSystemErrorName(-code)',
    '  } catch {',
    "    return 'unknown'",
    '  }',
    '}',
    '',
  ].join('\n'),
}

const expected: Record<string, string[]> = {
  'tests/flagged.ts': [6, 7, 8, 9, 10, 12, 13, 14].map(line => `no-fixed-sleep:${line}`),
  'src/worded.ts': [1, 2, 6, 8, 10, 11, 13, 15, 17, 21, 23, 25, 28, 29, 31, 33, 35, 37].map(
    line => `no-internal-terms:${line}`
  ),
  'src/term-groups.ts': termSamples.map((_, index) => `no-internal-terms:${index + 1}`),
  'src/fs-blind.ts': [7, 14, 21, 28].map(line => `no-blind-fs-catch:${line}`),
  'src/sqlite-changes.ts': ['no-select-changes:1', 'no-select-changes:2'],
  'src/enotdir-missing.ts': ['no-enotdir-as-missing:1'],
  'src/gh-token.ts': ['no-unpinned-gh-auth-token:2'],
  'src/json-eq.ts': ['no-json-stringify-equality:1'],
  'scripts/argv-realpath.ts': ['no-unguarded-argv-realpath:2'],
  'src/heavy-imports.ts': ['no-eager-heavy-import:1', 'no-eager-heavy-import:3'],
  'src/void-terminate.ts': ['no-void-worker-terminate:3'],
  'src/import-meta-url.ts': ['no-import-meta-file-url:2'],
  'src/acquire-interrupt.ts': [
    'no-uninterruptible-acquire-interrupt:3',
    'no-uninterruptible-acquire-interrupt:4',
  ],
  'src/git-env-partial.ts': ['no-partial-git-env-check:1'],
  'src/git-env-direct.ts': ['no-partial-git-env-check:1'],
  'src/gitdir-multiline.ts': ['no-multiline-gitdir-regex:1'],
  'src/system-error-name.ts': ['no-unguarded-system-error-name:2'],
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

  const unprobedStringErrors = checkNativeSource(
    `
static napi_value bad_str(napi_env env, napi_callback_info info) {
  char buf[32];
  size_t len = 0;
  if (napi_get_value_string_utf8(env, argv[0], buf, sizeof buf, &len) != napi_ok) return NULL;
  if (strcmp(buf, "x") == 0) return NULL;
  return NULL;
}
`,
    'fixture.c'
  )
  assert.ok(
    unprobedStringErrors.some(msg => msg.includes('length probe')),
    `missing length probe is flagged: ${unprobedStringErrors.join('; ')}`
  )
  assert.ok(
    unprobedStringErrors.some(msg => msg.includes('memchr')),
    `missing NUL byte check is flagged: ${unprobedStringErrors.join('; ')}`
  )

  const safeStringErrors = checkNativeSource(
    `
static bool good_str(napi_env env, napi_value val, char *buf, size_t cap) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, val, NULL, 0, &len) != napi_ok || len >= cap) return false;
  size_t written = 0;
  if (napi_get_value_string_utf8(env, val, buf, len + 1, &written) != napi_ok || memchr(buf, '\\0', written) != NULL) return false;
  return strcmp(buf, "ok") == 0;
}
`,
    'fixture.c'
  )
  assert.deepEqual(safeStringErrors, [])

  const leakRequireErrors = checkNativeSource(
    `
static napi_value leaky(napi_env env, napi_callback_info info) {
  int dirfd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (dirfd < 0) return NULL;
  SessionBulkList list = {0};
  read_session_dir_bulk(dirfd, buf, &list);
  REQUIRE(napi_create_array(env, &results));
  session_bulk_list_free(&list);
  close(dirfd);
  return results;
}
`,
    'fixture.c'
  )
  assert.ok(
    leakRequireErrors.some(msg => msg.includes('dirfd') && msg.includes('list')),
    `REQUIRE while holding fd/list is flagged: ${leakRequireErrors.join('; ')}`
  )

  const cleanRequireErrors = checkNativeSource(
    `
static napi_value clean(napi_env env, napi_callback_info info) {
  int dirfd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (dirfd < 0) {
    REQUIRE(napi_get_null(env, &out));
    return out;
  }
  SessionBulkList list = {0};
  read_session_dir_bulk(dirfd, buf, &list);
  session_bulk_list_free(&list);
  close(dirfd);
  REQUIRE(napi_create_array(env, &results));
  return results;
}
`,
    'fixture.c'
  )
  assert.deepEqual(cleanRequireErrors, [])

  const boundaryErrors = checkNativeSource(
    `
static int remove_path_recursive(const char *path, void *bulk_buf, const char **err_call) {
  return 0;
}
static napi_value bad_remove(napi_env env, napi_callback_info info) {
  char path[PATH_MAX];
  if (!read_string(env, argv[0], path, &failure)) return failure;
  remove_path_recursive(path, NULL, &err);
  return NULL;
}
static napi_value bad_canon(napi_env env, napi_callback_info info) {
  char path[PATH_MAX];
  if (!read_string(env, argv[0], path, &failure)) return failure;
  canonicalize_allowing_missing(path, out, anc, &m, NULL, &err);
  return NULL;
}
`,
    'fixture.c'
  )
  assert.ok(boundaryErrors.some(msg => msg.includes('path_ends_with_dot_segment')))
  assert.ok(boundaryErrors.some(msg => msg.includes('read_nonroot_path')))
  assert.ok(boundaryErrors.some(msg => msg.includes('read_absolute_normalized_path')))

  const flockErrors = checkNativeSource(
    `
static void bad_unlock(int fd) {
  flock(fd, LOCK_UN);
}
static void bad_finalize(NativeState *state) {
  for (size_t i = 0; i < state->flock_count; i += 1) {
    if (state->flock_fds[i] >= 0) close(state->flock_fds[i]);
  }
}
static napi_value flock_release(napi_env env, napi_callback_info info) {
  int fd = 3;
  if (!state_untrack_flock_fd(state, fd)) return NULL;
  close(fd);
  return NULL;
}
static napi_value bad_probe(napi_env env, napi_callback_info info) {
  int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
  if (flock(fd, LOCK_SH | LOCK_NB) == 0) {
    close(fd);
    return NULL;
  }
  close(fd);
  return NULL;
}
static napi_value bad_acquire(napi_env env, napi_callback_info info) {
  for (int race = 0; race < 2; race += 1) {
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    for (;;) {
      if (flock(fd, LOCK_EX | LOCK_NB) == 0) break;
      close(fd);
      return NULL;
    }
    if (fstat(fd, &st) != 0) {
      close(fd);
      return NULL;
    }
  }
  return NULL;
}
`,
    'fixture.c'
  )
  assert.ok(flockErrors.some(msg => msg.includes('EINTR') && msg.includes('bad_unlock')))
  assert.ok(flockErrors.some(msg => msg.includes('bad_finalize')))
  assert.ok(flockErrors.some(msg => msg.includes('flock_release')))
  assert.ok(flockErrors.some(msg => msg.includes('bad_probe')))
  assert.ok(flockErrors.some(msg => msg.includes('bad_acquire')))

  const cleanFlockErrors = checkNativeSource(
    `
static void unlock_flock_fd(int fd) {
  while (flock(fd, LOCK_UN) != 0 && errno == EINTR) {}
}
static void good_finalize(NativeState *state) {
  for (size_t i = 0; i < state->flock_count; i += 1) {
    if (state->flock_fds[i] >= 0) {
      unlock_flock_fd(state->flock_fds[i]);
      close(state->flock_fds[i]);
    }
  }
}
static napi_value flock_release(napi_env env, napi_callback_info info) {
  int fd = 3;
  if (!state_untrack_flock_fd(state, fd)) return NULL;
  unlock_flock_fd(fd);
  close(fd);
  return NULL;
}
static napi_value good_probe(napi_env env, napi_callback_info info) {
  int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
  if (flock(fd, LOCK_SH | LOCK_NB) == 0) {
    unlock_flock_fd(fd);
    close(fd);
    return NULL;
  }
  close(fd);
  return NULL;
}
`,
    'fixture.c'
  )
  assert.deepEqual(cleanFlockErrors, [])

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
    'code policy: fixed delays in tests, blind filesystem catches in src, internal terms in src text with their wording, line, file and later disable directives, partial Git environment checks, multi-line gitdir regexes, unguarded getSystemErrorName, native C invariants, unused runtime schemas and nested lint configurations passed'
  )
} finally {
  rmSync(fixture, { recursive: true, force: true })
}
