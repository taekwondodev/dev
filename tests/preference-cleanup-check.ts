import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  existsSync,
  symlinkSync,
  linkSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as Effect from 'effect/Effect'
import { gitRoot, initRepository } from '../src/core/git-discovery.ts'
import {
  cleanPreferenceTemporaries,
  resolveSelection,
  saveSelection,
} from '../src/launcher/preferences.ts'
import { acquireExclusiveLock } from '../src/core/lock-file.ts'
import { acquireRuntime } from '../src/workspace/runtime-coordination.ts'

const git = (cwd: string, args: readonly string[]) =>
  execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

const expectedGitRoot = (cwd: string): string | undefined => {
  try {
    return git(cwd, ['rev-parse', '--show-toplevel'])
  } catch {
    return undefined
  }
}

const expectedIdentity = (cwd: string): string => {
  try {
    return resolve(cwd, git(cwd, ['rev-parse', '--git-common-dir']))
  } catch {
    return resolve(cwd)
  }
}

const root = mkdtempSync(join(tmpdir(), 'dev-preference-cleanup-'))
const directory = join(root, 'preferences')
const run = () =>
  Effect.runPromise(cleanPreferenceTemporaries(root).pipe(Effect.provide(NodeFileSystem.layer)))
try {
  assert.equal(await run(), 0)
  mkdirSync(directory)
  const final = join(directory, `${'a'.repeat(32)}.json`)
  const uuid = '11111111-1111-4111-8111-111111111111'
  const temporary = `${final}.123.${uuid}.tmp`
  writeFileSync(final, '{"profile":"fixture"}')
  writeFileSync(temporary, '{"profile":"fixture"}')
  const malformed = join(directory, `${'b'.repeat(32)}.json.123.${uuid}.tmp`)
  writeFileSync(malformed, '{')
  const outside = join(root, 'outside')
  writeFileSync(outside, '{"profile":"outside"}')
  const symbolic = join(directory, `${'c'.repeat(32)}.json.123.${uuid}.tmp`)
  const hard = join(directory, `${'d'.repeat(32)}.json.123.${uuid}.tmp`)
  symlinkSync(outside, symbolic)
  linkSync(outside, hard)
  writeFileSync(join(directory, 'unknown.tmp'), '{}')
  const release = acquireExclusiveLock(join(directory, '.publication.lock'), 'busy')
  try {
    await assert.rejects(run(), /Preference publication is in progress/)
    await assert.rejects(
      Effect.runPromise(
        saveSelection({ cwd: root, dataHome: root, profile: 'published' }).pipe(
          Effect.provide(NodeFileSystem.layer)
        )
      ),
      /Preference publication is in progress/
    )
    assert.ok(existsSync(temporary))
  } finally {
    release()
  }
  assert.equal(await run(), 2)
  assert.equal(existsSync(temporary), false)
  assert.equal(existsSync(hard), false)
  for (const path of [final, malformed, outside, symbolic, join(directory, 'unknown.tmp')])
    assert.ok(existsSync(path))
  const published = await Effect.runPromise(
    saveSelection({ cwd: root, dataHome: root, profile: 'published' }).pipe(
      Effect.provide(NodeFileSystem.layer)
    )
  )
  assert.deepEqual(JSON.parse(readFileSync(published, 'utf8')), {
    profile: 'published',
    project: root,
  })
  assert.equal(await run(), 0)
  assert.ok(existsSync(published))

  const gitSandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dev-preference-git-')))
  try {
    const assertMatchesGit = async (label: string, cwd: string) => {
      const actualRoot = await Effect.runPromise(gitRoot(cwd))
      assert.equal(actualRoot, expectedGitRoot(cwd), `${label}: gitRoot`)
      const selection = await Effect.runPromise(
        resolveSelection({ cwd, dataHome: root, defaultProfile: 'base' }).pipe(
          Effect.provide(NodeFileSystem.layer)
        )
      )
      assert.equal(selection.identity, expectedIdentity(cwd), `${label}: projectIdentity`)
    }

    const standardRepo = join(gitSandbox, 'standard')
    mkdirSync(standardRepo)
    git(standardRepo, ['init', '--quiet', '-b', 'main'])
    writeFileSync(join(standardRepo, 'file.txt'), 'ok\n')
    git(standardRepo, ['add', 'file.txt'])
    git(standardRepo, [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--quiet',
      '-m',
      'init',
    ])
    const nestedDir = join(standardRepo, 'nested', 'deep')
    mkdirSync(nestedDir, { recursive: true })
    const linkedWorktree = join(gitSandbox, 'worktree')
    git(standardRepo, ['worktree', 'add', '--quiet', '-b', 'wt', linkedWorktree])
    const bareRepo = join(gitSandbox, 'bare.git')
    mkdirSync(bareRepo)
    git(bareRepo, ['init', '--quiet', '--bare'])
    const nonRepo = join(gitSandbox, 'not-a-repo')
    mkdirSync(nonRepo)
    const malformedGitFile = join(gitSandbox, 'malformed-git-file')
    mkdirSync(malformedGitFile)
    writeFileSync(join(malformedGitFile, '.git'), `noise\ngitdir: ${join(standardRepo, '.git')}\n`)
    const symlinkedRepo = join(gitSandbox, 'repo-symlink')
    symlinkSync(standardRepo, symlinkedRepo)

    for (const [label, cwd] of [
      ['standard repo', standardRepo],
      ['nested subdirectory', nestedDir],
      ['linked worktree', linkedWorktree],
      ['inside .git directory', join(standardRepo, '.git', 'refs')],
      ['bare repo subdirectory', join(bareRepo, 'refs')],
      ['non-repo', nonRepo],
      ['malformed multi-line .git file', malformedGitFile],
      ['symlinked repo', symlinkedRepo],
    ] as const)
      await assertMatchesGit(label, cwd)

    const previousCommon = process.env.GIT_COMMON_DIR
    process.env.GIT_COMMON_DIR = nonRepo
    try {
      await assertMatchesGit('GIT_COMMON_DIR override', standardRepo)
    } finally {
      if (previousCommon === undefined) delete process.env.GIT_COMMON_DIR
      else process.env.GIT_COMMON_DIR = previousCommon
    }

    const isolatedInit = join(gitSandbox, 'isolated-init')
    const decoyDir = join(gitSandbox, 'decoy-git-dir')
    mkdirSync(isolatedInit)
    const previousGitDir = process.env.GIT_DIR
    process.env.GIT_DIR = decoyDir
    try {
      await Effect.runPromise(initRepository(isolatedInit))
      assert.equal(existsSync(join(isolatedInit, '.git', 'HEAD')), true)
      assert.equal(existsSync(decoyDir), false)
    } finally {
      if (previousGitDir === undefined) delete process.env.GIT_DIR
      else process.env.GIT_DIR = previousGitDir
    }
  } finally {
    rmSync(gitSandbox, { recursive: true, force: true })
  }

  const runtimeRoot = join(root, 'runtime-symlinks')
  const runtimeInstallation = join(runtimeRoot, 'installation')
  mkdirSync(runtimeInstallation, { recursive: true, mode: 0o700 })
  const realConv = join(runtimeRoot, 'real.jsonl')
  writeFileSync(realConv, '', { mode: 0o600 })
  const liveLink = join(runtimeRoot, 'live.jsonl')
  const danglingLink = join(runtimeRoot, 'dangling.jsonl')
  symlinkSync(realConv, liveLink)
  symlinkSync(join(runtimeRoot, 'absent.jsonl'), danglingLink)
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runtimeLease = yield* acquireRuntime(runtimeRoot, {
          installationPath: runtimeInstallation,
          namespacePath: join(runtimeRoot, 'authority'),
        })
        const liveError = yield* Effect.flip(runtimeLease.protect({ path: liveLink }))
        assert.match(liveError.message, /not a regular file/)
        const danglingError = yield* Effect.flip(runtimeLease.protect({ path: danglingLink }))
        assert.match(danglingError.message, /not a regular file/)
      })
    )
  )

  console.log(
    'preference cleanup: real publisher exclusion, abandoned files, links, git discovery and retry passed'
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}
