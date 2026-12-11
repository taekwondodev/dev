import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGitObservationCache, readPreExistingResidue } from '../../src/workspace/evidence.ts'
import {
  assertManagedCheckoutSupported,
  assertUnfilteredIndex,
  canonicalGitWorkspace,
  checkoutHead,
  gitExecutable,
  indexPaths,
  isShallowRepository,
  readDirectHead,
  readDirectHeadCommit,
  remoteUrl,
  resolveIdentityGit,
  resolveIsolatePlan,
  symbolicBranch,
  workspaceHeadsFor,
  worktreeStatus,
} from '../../src/workspace/git.ts'
import { makeClaims } from './workspace-check-support.ts'
import { openLifecycle } from './workspace-test-lifecycle.ts'
import { holdsFor, waitUntil } from '../wait.ts'

const { claim, passed } = makeClaims()
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dev-workspace-git-')))
const originalPath = process.env.PATH ?? ''
const systemGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()

const runSystemGit = (cwd: string, ...args: string[]): string =>
  execFileSync(systemGit, args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'check',
      GIT_AUTHOR_EMAIL: 'check@example.invalid',
      GIT_COMMITTER_NAME: 'check',
      GIT_COMMITTER_EMAIL: 'check@example.invalid',
    },
  }).trim()

const repository = (name: string, commit: boolean): string => {
  const path = join(sandbox, name)
  mkdirSync(path)
  const git = (...args: string[]) => execFileSync(systemGit, args, { cwd: path, stdio: 'ignore' })
  git('init', '--quiet')
  if (commit)
    git(
      '-c',
      'user.name=check',
      '-c',
      'user.email=check@example.invalid',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'initial'
    )
  return path
}

const recordingGit = (path: string, log: string, record = `printf '%s\\n' "$*"`): void => {
  writeFileSync(
    path,
    `#!/bin/sh\n${record} >> ${JSON.stringify(log)}\nexec ${JSON.stringify(systemGit)} "$@"\n`
  )
  chmodSync(path, 0o755)
}
const runs = (log: string): number =>
  existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0

try {
  const committed = repository('committed', true)
  const unborn = repository('unborn', false)
  const launcherDirectory = join(sandbox, 'launcher')
  const directDirectory = join(sandbox, 'direct')
  const launcherLog = join(sandbox, 'launcher.log')
  const directLog = join(sandbox, 'direct.log')
  const finder = join(sandbox, 'finder')
  for (const directory of [launcherDirectory, directDirectory]) mkdirSync(directory)
  recordingGit(join(launcherDirectory, 'git'), launcherLog)
  recordingGit(join(directDirectory, 'git'), directLog)
  writeFileSync(
    finder,
    `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(join(directDirectory, 'git'))}\n`
  )
  chmodSync(finder, 0o755)
  const launcher = { git: join(launcherDirectory, 'git'), finder }
  const described = [canonicalGitWorkspace(committed), canonicalGitWorkspace(unborn)]
  const describe = () => [canonicalGitWorkspace(committed), canonicalGitWorkspace(unborn)]
  const readsBypassingNothing = async (): Promise<number> => {
    let reads = 0
    await holdsFor(
      'identity reads never move to the binary the launcher resolves to',
      500,
      () => {
        canonicalGitWorkspace(unborn)
        reads += 1
        return runs(directLog) === 0
      },
      50
    )
    return reads
  }

  await claim(
    'a committed checkout resolves via the direct filesystem fast path without spawning git and falls back on non-standard inputs',
    () => {
      const log = join(sandbox, 'direct-fs.log')
      const dir = join(sandbox, 'direct-fs-bin')
      mkdirSync(dir, { recursive: true })
      recordingGit(join(dir, 'git'), log)
      const regularFile = join(committed, 'regular-probe.txt')
      writeFileSync(regularFile, 'probe\n')
      process.env.PATH = `${dir}:${originalPath}`
      try {
        assert.deepEqual(canonicalGitWorkspace(committed), described[0])
        assert.equal(runs(log), 0, 'committed checkout spawned no git process')
        assert.throws(
          () => canonicalGitWorkspace(regularFile),
          error => error instanceof Error,
          'file cwd falls back to git rev-parse and is rejected'
        )
        assert.throws(
          () => canonicalGitWorkspace(join(committed, '.git')),
          error => error instanceof Error,
          '.git directory cwd falls back to git rev-parse and is rejected'
        )
      } finally {
        process.env.PATH = originalPath
        rmSync(regularFile, { force: true })
      }
    }
  )

  await claim(
    'a git that PATH selects before the launcher keeps every identity read, whether its directory is absolute, relative to the checkout or the empty entry',
    async () => {
      const cases = [
        { name: 'absolute', entry: join(sandbox, 'selected'), wrapper: join(sandbox, 'selected') },
        { name: 'relative', entry: 'bin', wrapper: join(unborn, 'bin') },
        { name: 'empty', entry: '', wrapper: unborn },
      ]
      for (const { name, entry, wrapper } of cases) {
        const log = join(sandbox, `${name}.log`)
        mkdirSync(wrapper, { recursive: true })
        recordingGit(join(wrapper, 'git'), log)
        process.env.PATH = `${entry}:${launcherDirectory}:${originalPath}`
        try {
          resolveIdentityGit(launcher)
          const reads = await readsBypassingNothing()
          assert.ok(runs(log) >= reads, `the ${name} entry ran every read: ${runs(log)}/${reads}`)
          assert.equal(runs(directLog), 0, `the ${name} entry was not bypassed`)
        } finally {
          process.env.PATH = originalPath
          rmSync(join(wrapper, 'git'))
        }
      }
    }
  )

  await claim(
    'with the launcher first on PATH, identity reads move to the binary it resolves to, describe checkouts with and without commits identically, and return to the launcher once that binary disappears',
    async () => {
      process.env.PATH = `${launcherDirectory}:${originalPath}`
      try {
        resolveIdentityGit(launcher)
        await waitUntil(
          'the resolved binary to run an identity read',
          () => {
            canonicalGitWorkspace(unborn)
            return runs(directLog)
          },
          directRuns => directRuns > 0,
          { attempts: 100, intervalMs: 20 }
        )
        const [launcherBefore, directBefore] = [runs(launcherLog), runs(directLog)]
        assert.deepEqual(describe(), described)
        assert.equal(runs(launcherLog), launcherBefore, 'the launcher ran no further identity read')
        assert.equal(
          runs(directLog),
          directBefore + 2,
          'zero git spawns for committed fast path, two for no commit'
        )
        rmSync(join(directDirectory, 'git'))
        assert.deepEqual(describe(), described)
        assert.deepEqual(describe(), described)
        assert.equal(runs(launcherLog), launcherBefore + 4, 'the launcher took the reads back')
      } finally {
        process.env.PATH = originalPath
      }
    }
  )

  await claim(
    'the commands the authority worker runs do not see the compile cache dev enabled, and see a cache the user chose',
    async () => {
      const seen = join(sandbox, 'seen')
      mkdirSync(seen)
      const driver = `
        import { enableCompileCache } from 'node:module'
        import { randomUUID } from 'node:crypto'
        import { mkdirSync, writeFileSync } from 'node:fs'
        import { join } from 'node:path'
        enableCompileCache()
        const { openLifecycle } = await import('./tests/workspace/workspace-test-lifecycle.ts')
        const [root, repo] = process.argv.slice(1)
        const dataHome = join(root, 'data')
        mkdirSync(join(dataHome, 'sessions'), { recursive: true })
        const sessionFile = join(dataHome, 'sessions', 'session.jsonl')
        writeFileSync(sessionFile, '')
        const lifecycle = await openLifecycle({ root: join(root, 'authority') })
        const attachment = await lifecycle.attach({
          conversation: { sessionId: randomUUID(), sessionFile, dataHome },
          cwd: repo,
        })
        await attachment.close()
        await lifecycle.close()`
      const observe = (name: string, env: NodeJS.ProcessEnv): string[] => {
        const directory = join(seen, name)
        const log = join(directory, 'environment.log')
        mkdirSync(join(directory, 'bin'), { recursive: true })
        recordingGit(
          join(directory, 'bin', 'git'),
          log,
          `{ echo ran; env | grep -E '^(NODE_COMPILE_CACHE|DEV_COMPILE_CACHE_INHERITED)=' || true; }`
        )
        const result = spawnSync(
          process.execPath,
          ['--input-type=module', '--eval', driver, '--', join(directory, 'root'), unborn],
          {
            cwd: fileURLToPath(new URL('../..', import.meta.url)),
            encoding: 'utf8',
            env: {
              ...process.env,
              ...env,
              TMPDIR: `${join(directory, 'tmp')}/`,
              PATH: `${join(directory, 'bin')}:${originalPath}`,
            },
            timeout: 60_000,
          }
        )
        assert.equal(result.status, 0, result.stderr)
        const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean)
        assert.ok(lines.includes('ran'), 'the worker ran Git')
        return [...new Set(lines.filter(line => line !== 'ran'))]
      }
      mkdirSync(join(seen, 'enabled', 'tmp'), { recursive: true })
      mkdirSync(join(seen, 'chosen', 'tmp'), { recursive: true })
      assert.deepEqual(observe('enabled', { NODE_COMPILE_CACHE: undefined }), [])
      const chosen = join(seen, 'chosen', 'cache')
      assert.deepEqual(observe('chosen', { NODE_COMPILE_CACHE: chosen }), [
        `NODE_COMPILE_CACHE=${chosen}`,
      ])
    }
  )

  await claim(
    'hot-path write and scoped admissions verify checkout identity directly without spawning git until non-standard git config requires fallback',
    async () => {
      const counted = join(sandbox, 'counted')
      const log = join(sandbox, 'counted.log')
      mkdirSync(counted)
      recordingGit(join(counted, 'git'), log)
      const dataHome = join(sandbox, 'counted-data')
      mkdirSync(join(dataHome, 'sessions'), { recursive: true })
      const sessionFile = join(dataHome, 'sessions', 'session.jsonl')
      writeFileSync(sessionFile, '')
      process.env.PATH = `${counted}:${originalPath}`
      const lifecycle = await openLifecycle({ root: join(sandbox, 'counted-authority') })
      process.env.PATH = originalPath
      try {
        const attachment = await lifecycle.attach({
          conversation: { sessionId: randomUUID(), sessionFile, dataHome },
          cwd: committed,
        })
        const writer = await attachment.authorize({ kind: 'write' })
        assert.equal(writer.kind, 'ready')
        if (writer.kind !== 'ready') return
        const reads = async (work: () => Promise<unknown>): Promise<number> => {
          const before = runs(log)
          await work()
          return runs(log) - before
        }
        const scoped = { kind: 'native-file-write', path: 'file.txt' } as const
        assert.equal(await reads(() => attachment.authorize({ kind: 'write', scoped })), 0)
        assert.equal(
          await reads(async () => {
            await attachment.authorize({ kind: 'write' })
            await attachment.authorize({ ...scoped, within: writer.grant })
          }),
          0
        )
        const configPath = join(committed, '.git', 'config')
        const originalConfig = readFileSync(configPath, 'utf8')
        try {
          writeFileSync(configPath, `${originalConfig}\n[include]\n\tpath = /dev/null\n`)
          assert.equal(await reads(() => attachment.authorize({ kind: 'write', scoped })), 1)
        } finally {
          writeFileSync(configPath, originalConfig)
        }
        assert.equal(await reads(() => attachment.authorize({ kind: 'write', scoped })), 0)
        await attachment.close()
      } finally {
        await lifecycle.close()
      }
    }
  )

  await claim(
    'direct HEAD readers handle branch, packed-refs, detached, unborn, deleted checkouts and reftable sentinels while filter checks still refuse nested .gitattributes, info/attributes and core.attributesFile',
    async () => {
      const featureRepo = join(sandbox, 'direct-head-repo')
      mkdirSync(featureRepo)
      runSystemGit(featureRepo, 'init', '--quiet', '-b', 'main')
      mkdirSync(join(featureRepo, 'nested', 'dir'), { recursive: true })
      writeFileSync(join(featureRepo, 'nested', 'dir', 'a.txt'), 'a\n')
      writeFileSync(join(featureRepo, '.gitignore'), 'ignored/\n')
      runSystemGit(featureRepo, 'add', '.')
      runSystemGit(featureRepo, 'commit', '--quiet', '-m', 'Initial direct commit')
      const headSha = runSystemGit(featureRepo, 'rev-parse', 'HEAD')
      const ws = canonicalGitWorkspace(featureRepo)

      assert.deepEqual(readDirectHead(ws.gitAdminPath), {
        kind: 'branch',
        ref: 'refs/heads/main',
        name: 'main',
      })
      assert.equal(readDirectHeadCommit(featureRepo, ws.gitAdminPath, ws.commonPath), headSha)
      assert.equal(symbolicBranch(featureRepo, ws.gitAdminPath), 'refs/heads/main')
      assert.deepEqual(checkoutHead(featureRepo, ws.gitAdminPath), { kind: 'branch', name: 'main' })

      runSystemGit(featureRepo, 'pack-refs', '--all')
      assert.equal(
        existsSync(join(ws.commonPath, 'refs', 'heads', 'main')),
        false,
        'pack-refs removed the loose branch ref'
      )
      assert.equal(readDirectHeadCommit(featureRepo, ws.gitAdminPath, ws.commonPath), headSha)

      runSystemGit(featureRepo, 'checkout', '--quiet', '--detach', 'HEAD')
      assert.deepEqual(readDirectHead(ws.gitAdminPath), { kind: 'detached', commit: headSha })
      assert.equal(symbolicBranch(featureRepo, ws.gitAdminPath), undefined)
      assert.deepEqual(checkoutHead(featureRepo, ws.gitAdminPath), {
        kind: 'detached',
        commit: headSha,
        subject: 'Initial direct commit',
      })
      const heads = workspaceHeadsFor(ws.commonPath, [
        { path: featureRepo, gitAdminPath: ws.gitAdminPath },
        { path: join(sandbox, 'deleted-checkout'), gitAdminPath: ws.gitAdminPath },
      ])
      assert.deepEqual(heads.get(featureRepo), {
        kind: 'detached',
        commit: headSha,
        subject: 'Initial direct commit',
      })
      assert.equal(heads.has(join(sandbox, 'deleted-checkout')), false)

      const fakeAdmin = join(sandbox, 'reftable-admin')
      mkdirSync(fakeAdmin)
      writeFileSync(join(fakeAdmin, 'HEAD'), 'ref: refs/heads/.invalid\n')
      assert.equal(readDirectHead(fakeAdmin), undefined)
      writeFileSync(join(fakeAdmin, 'HEAD'), 'ref: refs/heads/bad\rname\n')
      assert.equal(readDirectHead(fakeAdmin), undefined)
      writeFileSync(join(fakeAdmin, 'HEAD'), 'ref: refs/heads/bad\0name\n')
      assert.equal(readDirectHead(fakeAdmin), undefined)
      assert.equal(readDirectHeadCommit(unborn), undefined)

      runSystemGit(featureRepo, 'checkout', '--quiet', 'main')
      const branchWs = canonicalGitWorkspace(featureRepo)
      assert.equal(
        resolveIsolatePlan(branchWs, { newBranch: 'feat/perf-440_ok.1' }).mode,
        'new-branch'
      )
      assert.equal(resolveIsolatePlan(branchWs, { newBranch: 'feat/plus+ok' }).mode, 'new-branch')
      for (const bad of ['-bad', 'a..b', 'a//b', 'a/.b', 'a.lock', 'a/b.lock', 'HEAD', 'a@{1}']) {
        assert.throws(() => resolveIsolatePlan(branchWs, { newBranch: bad }), /Invalid newBranch/)
      }

      writeFileSync(join(featureRepo, '.gitignore'), 'ignored/\npartial/*\n!partial/keep.txt\n')
      runSystemGit(featureRepo, 'add', '.gitignore')
      runSystemGit(featureRepo, 'commit', '--quiet', '-m', 'ignore-rules')
      writeFileSync(join(featureRepo, 'nested', 'dir', 'a.txt'), 'edited\n')
      writeFileSync(join(featureRepo, 'untracked.txt'), 'u\n')
      mkdirSync(join(featureRepo, 'ignored'), { recursive: true })
      writeFileSync(join(featureRepo, 'ignored', 'cache.bin'), 'i\n')
      mkdirSync(join(featureRepo, 'partial'), { recursive: true })
      writeFileSync(join(featureRepo, 'partial', 'drop.txt'), 'd\n')
      writeFileSync(join(featureRepo, 'partial', 'keep.txt'), 'k\n')
      mkdirSync(join(featureRepo, 'subrepo'), { recursive: true })
      runSystemGit(join(featureRepo, 'subrepo'), 'init', '--quiet', '-b', 'main')
      const status = worktreeStatus(featureRepo)
      assert.deepEqual(status.tracked, [{ path: 'nested/dir/a.txt', kind: 'changed' }])
      assert.deepEqual([...status.untracked].toSorted(), [
        'partial/keep.txt',
        'subrepo/',
        'untracked.txt',
      ])
      assert.deepEqual([...status.ignored].toSorted(), ['ignored/cache.bin', 'partial/drop.txt'])
      const withoutIgnored = worktreeStatus(featureRepo, { includeIgnored: false })
      assert.deepEqual(withoutIgnored.tracked, status.tracked)
      assert.deepEqual(withoutIgnored.untracked, status.untracked)
      assert.deepEqual(withoutIgnored.ignored, [])

      const fastGitDir = join(sandbox, 'fast-git')
      const fastGitLog = join(sandbox, 'fast-git.log')
      const cleanHome = join(sandbox, 'clean-home')
      const cleanXdg = join(sandbox, 'clean-xdg')
      mkdirSync(fastGitDir)
      mkdirSync(cleanHome)
      mkdirSync(cleanXdg)
      recordingGit(join(fastGitDir, 'git'), fastGitLog)
      const checkAttrRuns = (): number =>
        existsSync(fastGitLog)
          ? readFileSync(fastGitLog, 'utf8')
              .split('\n')
              .filter(line => line.includes('check-attr')).length
          : 0
      const savedEnv = {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
        GIT_CONFIG: process.env.GIT_CONFIG,
        GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
        GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
      }
      process.env.PATH = `${fastGitDir}:${originalPath}`
      process.env.HOME = cleanHome
      process.env.XDG_CONFIG_HOME = cleanXdg
      delete process.env.GIT_CONFIG
      delete process.env.GIT_CONFIG_GLOBAL
      delete process.env.GIT_CONFIG_SYSTEM
      try {
        const idx = indexPaths(featureRepo)
        assertUnfilteredIndex(featureRepo, idx, branchWs.commonPath)
        assertManagedCheckoutSupported(branchWs, branchWs.head)
        assert.equal(
          checkAttrRuns(),
          0,
          'clean checkout must take the attribute fast path without spawning git check-attr'
        )

        const nestedAttr = join(featureRepo, 'nested', '.gitattributes')
        writeFileSync(nestedAttr, '*.txt filter=tripwire\n')
        assert.throws(() => assertUnfilteredIndex(featureRepo, idx, branchWs.commonPath), /filter/)
        assert.ok(checkAttrRuns() > 0, 'working-tree .gitattributes triggers git check-attr')

        runSystemGit(featureRepo, 'add', 'nested/.gitattributes')
        rmSync(nestedAttr)
        const idxWithTrackedAttr = indexPaths(featureRepo)
        assert.throws(
          () => assertUnfilteredIndex(featureRepo, idxWithTrackedAttr, branchWs.commonPath),
          /filter/
        )
        runSystemGit(featureRepo, 'reset', '--quiet', '--', 'nested/.gitattributes')

        const infoAttr = join(branchWs.commonPath, 'info', 'attributes')
        writeFileSync(infoAttr, '*.txt filter=tripwire\n')
        assert.throws(() => assertUnfilteredIndex(featureRepo, idx, branchWs.commonPath), /filter/)
        assert.throws(() => assertManagedCheckoutSupported(branchWs, branchWs.head), /filter/)
        rmSync(infoAttr)

        const externalAttr = join(sandbox, 'ext.gitattributes')
        writeFileSync(externalAttr, '*.txt filter=tripwire\n')
        runSystemGit(featureRepo, 'config', 'core.attributesFile', externalAttr)
        assert.throws(() => assertUnfilteredIndex(featureRepo, idx, branchWs.commonPath), /filter/)
        assert.throws(() => assertManagedCheckoutSupported(branchWs, branchWs.head), /filter/)
        runSystemGit(featureRepo, 'config', '--unset', 'core.attributesFile')

        runSystemGit(featureRepo, 'config', 'extensions.worktreeConfig', 'true')
        runSystemGit(featureRepo, 'config', '--worktree', 'core.attributesFile', externalAttr)
        assert.throws(() => assertUnfilteredIndex(featureRepo, idx, branchWs.commonPath), /filter/)
        assert.throws(() => assertManagedCheckoutSupported(branchWs, branchWs.head), /filter/)
        runSystemGit(featureRepo, 'config', '--worktree', '--unset', 'core.attributesFile')
        runSystemGit(featureRepo, 'config', '--unset', 'extensions.worktreeConfig')

        const beforeCleanRecheck = checkAttrRuns()
        assertUnfilteredIndex(featureRepo, idx, branchWs.commonPath)
        assertManagedCheckoutSupported(branchWs, branchWs.head)
        assert.equal(
          checkAttrRuns(),
          beforeCleanRecheck,
          'removing external attribute sources restores the fast path'
        )

        const statusLinesBefore = existsSync(fastGitLog)
          ? readFileSync(fastGitLog, 'utf8')
              .split('\n')
              .filter(line => line.includes(' status '))
          : []
        const residue = readPreExistingResidue(featureRepo, branchWs.commonPath)
        assert.deepEqual(residue.tracked, [{ path: 'nested/dir/a.txt', kind: 'changed' }])
        assert.deepEqual([...residue.untracked].toSorted(), [
          'partial/keep.txt',
          'subrepo/',
          'untracked.txt',
        ])
        const statusLinesAfter = readFileSync(fastGitLog, 'utf8')
          .split('\n')
          .filter(line => line.includes(' status '))
        const addedStatusLines = statusLinesAfter.slice(statusLinesBefore.length)
        assert.equal(addedStatusLines.length, 1, JSON.stringify(addedStatusLines))
        assert.ok(
          addedStatusLines[0]?.includes('--ignored=no') === true &&
            addedStatusLines[0]?.includes('--ignored=traditional') === false,
          addedStatusLines[0]
        )

        writeFileSync(nestedAttr, '*.txt filter=tripwire\n')
        assert.throws(() => readPreExistingResidue(featureRepo, branchWs.commonPath), /filter/)
        rmSync(nestedAttr)

        const submoduleHead = runSystemGit(featureRepo, 'rev-parse', 'HEAD')
        runSystemGit(
          featureRepo,
          'update-index',
          '--add',
          '--cacheinfo',
          `160000,${submoduleHead},tracked-sub`
        )
        assert.throws(
          () => readPreExistingResidue(featureRepo, branchWs.commonPath),
          /Cannot inspect tracked entry tracked-sub: nested-repository/
        )
        runSystemGit(featureRepo, 'reset', '--quiet', 'HEAD', '--', 'tracked-sub')

        const lockedIgnoredDir = join(featureRepo, 'ignored', 'unreadable-dir')
        mkdirSync(lockedIgnoredDir)
        writeFileSync(join(lockedIgnoredDir, 'secret.bin'), 'x\n')
        chmodSync(lockedIgnoredDir, 0o000)
        try {
          const withLockedIgnored = readPreExistingResidue(featureRepo, branchWs.commonPath)
          assert.deepEqual(withLockedIgnored.tracked, [
            { path: 'nested/dir/a.txt', kind: 'changed' },
          ])
        } finally {
          chmodSync(lockedIgnoredDir, 0o700)
          rmSync(lockedIgnoredDir, { recursive: true, force: true })
        }

        const outsideDir = join(sandbox, 'outside-tracked')
        mkdirSync(outsideDir)
        writeFileSync(join(outsideDir, 'a.txt'), 'external\n')
        rmSync(join(featureRepo, 'nested', 'dir'), { recursive: true })
        symlinkSync(outsideDir, join(featureRepo, 'nested', 'dir'))
        assert.throws(
          () => readPreExistingResidue(featureRepo, branchWs.commonPath),
          /Cannot inspect tracked entry/
        )
        rmSync(join(featureRepo, 'nested', 'dir'))
        mkdirSync(join(featureRepo, 'nested', 'dir'), { recursive: true })
        writeFileSync(join(featureRepo, 'nested', 'dir', 'a.txt'), 'edited\n')
      } finally {
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    }
  )

  await claim(
    'on macOS, gitExecutable resolves directly to Xcode/CLT git synchronously without waiting on xcrun, isShallowRepository skips git on non-shallow repos, and remoteUrl handles unusual config headers and worktreeConfig',
    () => {
      if (process.platform === 'darwin' && existsSync('/usr/bin/git')) {
        const savedPath = process.env.PATH
        const savedDevDir = process.env.DEVELOPER_DIR
        process.env.PATH = '/usr/bin:/bin'
        delete process.env.DEVELOPER_DIR
        try {
          const resolved = gitExecutable()
          assert.notEqual(resolved, 'git', 'resolved directly off /usr/bin/git')
          assert.notEqual(resolved, '/usr/bin/git', 'does not stay on the xcrun shim')
          assert.ok(resolved.endsWith('/usr/bin/git'), `unexpected resolved git: ${resolved}`)
        } finally {
          process.env.PATH = savedPath
          if (savedDevDir === undefined) delete process.env.DEVELOPER_DIR
          else process.env.DEVELOPER_DIR = savedDevDir
        }
      }

      const shallowRepo = join(sandbox, 'shallow-check')
      mkdirSync(shallowRepo, { recursive: true })
      runSystemGit(shallowRepo, 'init', '-b', 'main')
      writeFileSync(join(shallowRepo, 'a.txt'), 'one\n')
      runSystemGit(shallowRepo, 'add', 'a.txt')
      runSystemGit(shallowRepo, 'commit', '-m', 'first')
      const headSha = runSystemGit(shallowRepo, 'rev-parse', 'HEAD')
      const common = join(shallowRepo, '.git')

      const shallowBin = join(sandbox, 'shallow-git-bin')
      const shallowLog = join(sandbox, 'shallow-git.log')
      mkdirSync(shallowBin, { recursive: true })
      recordingGit(join(shallowBin, 'git'), shallowLog)
      const savedPath = process.env.PATH
      process.env.PATH = `${shallowBin}:${originalPath}`
      try {
        assert.equal(isShallowRepository(shallowRepo, common), false)
        assert.equal(runs(shallowLog), 0, 'non-shallow repository spawns no git process')
        writeFileSync(join(common, 'shallow'), `${headSha}\n`)
        assert.equal(isShallowRepository(shallowRepo, common), true)
        assert.equal(runs(shallowLog), 1, 'shallow file falls back to git')
        rmSync(join(common, 'shallow'))
        assert.equal(isShallowRepository(shallowRepo, common), false)
        assert.equal(runs(shallowLog), 1, 'removing shallow file returns to zero-spawn fast path')
      } finally {
        process.env.PATH = savedPath
      }

      const configPath = join(common, 'config')
      const baseConfig = readFileSync(configPath, 'utf8')
      writeFileSync(
        configPath,
        `${baseConfig}\n[remote "origin"] # primary\n\turl = https://github.com/acme/one.git\n`
      )
      assert.equal(remoteUrl(shallowRepo, 'origin', common), 'https://github.com/acme/one.git')

      writeFileSync(
        configPath,
        `${baseConfig}\n[remote "origin"]\n[submodule "app/[id]"]\n\turl = https://github.com/acme/wrong.git\n`
      )
      assert.equal(remoteUrl(shallowRepo, 'origin', common), undefined)

      writeFileSync(
        configPath,
        `${baseConfig}\n[remote.origin]\n\turl = https://github.com/acme/dot.git\n`
      )
      assert.equal(remoteUrl(shallowRepo, 'origin', common), 'https://github.com/acme/dot.git')

      writeFileSync(configPath, baseConfig)
      runSystemGit(shallowRepo, 'remote', 'add', 'origin', 'https://github.com/acme/base.git')
      const wtPath = join(sandbox, 'shallow-wt')
      runSystemGit(shallowRepo, 'worktree', 'add', '--detach', wtPath, 'HEAD')
      runSystemGit(shallowRepo, 'config', 'extensions.worktreeConfig', 'true')
      runSystemGit(
        wtPath,
        'config',
        '--worktree',
        'remote.origin.url',
        'https://github.com/acme/wt.git'
      )
      const cache = createGitObservationCache()
      assert.equal(
        cache.remoteUrl(common, shallowRepo, 'origin'),
        'https://github.com/acme/base.git'
      )
      assert.equal(cache.remoteUrl(common, wtPath, 'origin'), 'https://github.com/acme/wt.git')
    }
  )

  console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
} finally {
  process.env.PATH = originalPath
  rmSync(sandbox, { recursive: true, force: true })
}
