import { installProfileFixture } from '../profile-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { awaitCleanupExits, makeClaims } from './workspace-check-support.ts'
import { openLifecycle } from './workspace-test-lifecycle.ts'

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dev-workspace-picker-')))
const cleanupMarkers = join(sandbox, 'cleanup-markers')
mkdirSync(cleanupMarkers)
const claims = {
  pick: 'the repository picker opens dev in the filtered choice, which then quits normally',
  cancel: 'Esc at the repository picker exits 0 without starting a conversation',
  init: 'in an empty directory, choosing Initialize a repository here creates a repository and opens dev there, which then quits normally',
  'non-git-empty':
    'in an empty directory, confirming the default Open here without Git starts dev outside Git without creating a repository, runs ! on the host, refuses resuming a Git session, and quits normally',
  'init-cancel':
    'Esc at the empty-directory prompt exits 0 without creating a repository or starting a conversation',
  'init-home':
    'the home directory with no repository inside never offers initialization, opens dev in non-Git mode on Enter, and quits normally',
  'home-recent':
    'the home directory picker puts Open here without Git first, lists recent repositories from session history with their paths, and opens the filtered repository in Git mode',
  ask: 'a new conversation in a checkout a paused task holds is asked at its first write, and continuing runs that write there for the paused task without a worktree',
  'ask-separate':
    'choosing Work separately at the paused-task prompt isolates into a managed worktree without touching the paused checkout',
  'ask-dismiss':
    'dismissing the paused-task prompt with Esc refuses the write without changing files and re-asks on the next write',
}
const scenario = (process.env.LAUNCHER_PICKER ?? 'pick') as keyof typeof claims
const empty = scenario.startsWith('init') || scenario === 'non-git-empty'
const homeScenario = scenario === 'init-home' || scenario === 'home-recent'
const started =
  scenario === 'pick' ||
  scenario === 'init' ||
  scenario === 'non-git-empty' ||
  scenario === 'init-home' ||
  scenario === 'home-recent'
const resumes = scenario === 'ask' || scenario === 'ask-separate' || scenario === 'ask-dismiss'
const git = (args: readonly string[], cwd: string) =>
  execFileSync('git', [...args], { cwd, encoding: 'utf8' })
const { claim, passed } = makeClaims()
let child: ReturnType<typeof spawn> | undefined

try {
  const area = join(sandbox, 'area')
  const root = join(sandbox, 'authority')
  const dataHome = join(sandbox, 'data')
  const home = join(sandbox, 'home')
  const sessions = join(dataHome, 'sessions')
  for (const path of [area, sessions, join(home, '.agents', 'skills')])
    mkdirSync(path, { recursive: true })
  mkdirSync(root, { mode: 0o700 })
  const profiles = installProfileFixture(join(sandbox, 'profiles'))
  const repoParent = scenario === 'home-recent' ? join(area, 'Developer') : area
  mkdirSync(repoParent, { recursive: true })
  for (const name of empty ? [] : ['alpha', 'beta']) {
    const repo = join(repoParent, name)
    mkdirSync(repo)
    git(['init', '--quiet', '-b', 'main'], repo)
    writeFileSync(join(repo, 'AGENTS.md'), `${name}\n`)
    git(['add', 'AGENTS.md'], repo)
    git(
      [
        '-c',
        'user.name=Picker Probe',
        '-c',
        'user.email=picker@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'fixture',
      ],
      repo
    )
  }
  const outsideRepo = join(sandbox, 'outside-repo')
  if (scenario === 'non-git-empty') {
    mkdirSync(outsideRepo)
    git(['init', '--quiet', '-b', 'main'], outsideRepo)
    writeFileSync(join(outsideRepo, 'AGENTS.md'), 'outside repo\n')
    git(['add', 'AGENTS.md'], outsideRepo)
    git(
      [
        '-c',
        'user.name=Picker Probe',
        '-c',
        'user.email=picker@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'fixture',
      ],
      outsideRepo
    )
  }
  mkdirSync(join(area, 'notes'))
  if (scenario !== 'init-home') {
    const earlierCwd = scenario === 'non-git-empty' ? outsideRepo : join(repoParent, 'beta')
    const earlierLines = [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'earlier',
        timestamp: '2026-01-01T00:00:00Z',
        cwd: earlierCwd,
      }),
      ...(scenario === 'non-git-empty'
        ? [
            JSON.stringify({
              type: 'message',
              id: 'm1',
              parentId: null,
              timestamp: '2026-01-01T00:00:01Z',
              message: {
                role: 'user',
                content: 'earlier git conversation',
                timestamp: 1767225601000,
              },
            }),
          ]
        : []),
    ]
    writeFileSync(join(sessions, 'earlier.jsonl'), `${earlierLines.join('\n')}\n`, {
      mode: 0o600,
    })
  }
  const alpha = join(repoParent, 'alpha')
  const beta = join(repoParent, 'beta')
  const pausedWork = async () => {
    const lifecycle = await openLifecycle({ root })
    try {
      const conversation = (name: string) => ({
        sessionId: `picker-${name}`,
        sessionFile: join(sandbox, `${name}.jsonl`),
        dataHome,
      })
      git(['switch', '--quiet', '-c', 'feat/paused'], alpha)
      writeFileSync(join(alpha, 'draft.txt'), 'uncommitted work\n')
      const earlier = await lifecycle.attach({ conversation: conversation('earlier'), cwd: alpha })
      const checkout = await earlier.authorize({ kind: 'write' })
      await earlier.close()
      if (checkout.kind !== 'ready' || checkout.grant.taskId === undefined)
        throw new Error('The fixture could not reserve paused work')
      return { taskId: checkout.grant.taskId }
    } finally {
      await lifecycle.close()
    }
  }
  const paused = resumes ? await pausedWork() : undefined
  const cwdFile = join(sandbox, 'opened-cwd.txt')
  const sessionDump = join(sandbox, 'session-meta.json')
  process.stdout.write(
    `\nDEV_PICKER_INPUTS ${JSON.stringify({
      AREA: area,
      ALPHA: alpha,
      BETA: beta,
      CWD_FILE: cwdFile,
    })}\n`
  )

  child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('./workspace-launcher-tui-driver.ts', import.meta.url)),
      '--cwd',
      resumes ? alpha : area,
      '--data-home',
      dataHome,
      '--profile',
      profiles.defaultProfile,
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        HOME: homeScenario ? area : home,
        PI_CODING_AGENT_DIR: undefined,
        PI_OFFLINE: '1',
        PI_TELEMETRY_DISABLED: '1',
        LAUNCHER_TUI_ROOT: root,
        LAUNCHER_TUI_CLEANUP_MARKERS: cleanupMarkers,
        LAUNCHER_TUI_SESSION_DUMP: sessionDump,
      },
    }
  )
  const spawned = child
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    resolveExit => {
      spawned.once('exit', (code, exitSignal) => resolveExit({ code, signal: exitSignal }))
    }
  )
  await claim(claims[scenario], async () => {
    assert.equal(exit.signal, null)
    assert.equal(exit.code, 0)
    if (started) {
      assert.ok(existsSync(sessionDump), `expected session metadata dump for ${scenario}`)
      const dumped = JSON.parse(readFileSync(sessionDump, 'utf8')) as {
        readonly cwd?: unknown
        readonly header?: { readonly type?: unknown; readonly cwd?: unknown }
        readonly entries?: readonly Record<string, unknown>[]
      }
      assert.equal(dumped.header?.type, 'session')
      let expectedCwd = area
      if (scenario === 'pick') expectedCwd = alpha
      else if (scenario === 'home-recent') expectedCwd = beta
      assert.equal(dumped.header?.cwd, expectedCwd, `session header cwd mismatch for ${scenario}`)
      assert.equal(dumped.cwd, expectedCwd, `runtime cwd mismatch for ${scenario}`)
      const hasNonGitMode = (dumped.entries ?? []).some(
        entry =>
          entry.type === 'custom' &&
          entry.customType === 'dev/mode' &&
          (entry.data as { readonly mode?: unknown } | undefined)?.mode === 'non-git'
      )
      assert.equal(
        hasNonGitMode,
        scenario === 'non-git-empty' || scenario === 'init-home',
        `dev/mode non-git entry expectation failed for ${scenario}`
      )
      if (scenario !== 'non-git-empty') {
        assert.ok(existsSync(cwdFile), `expected !pwd output file for ${scenario}`)
        assert.equal(
          realpathSync(readFileSync(cwdFile, 'utf8').trim()),
          expectedCwd,
          `shell cwd mismatch for ${scenario}`
        )
      }
      if (scenario === 'non-git-empty') {
        assert.equal(readFileSync(join(area, 'nongit.txt'), 'utf8'), 'nongit-bash-ok')
        assert.equal(readFileSync(join(outsideRepo, 'AGENTS.md'), 'utf8'), 'outside repo\n')
      }
    }
    if (paused !== undefined) {
      const lifecycle = await openLifecycle({ root })
      try {
        const views = await lifecycle.inspect({ cwd: alpha })
        if (scenario === 'ask') {
          assert.equal(readFileSync(join(alpha, 'bound.txt'), 'utf8'), 'dev-task-written')
          assert.deepEqual(
            views.map(view => view.path),
            [alpha],
            'the conversation was not isolated into another worktree'
          )
          const writers = views
            .find(view => view.path === alpha)
            ?.uses.filter(use => use.access === 'write')
          assert.equal(views.find(view => view.path === alpha)?.taskId, paused.taskId)
          assert.ok((writers?.length ?? 0) > 1, 'the new conversation wrote for the paused task')
          const sessionFiles = readdirSync(sessions).filter(
            file => file.endsWith('.jsonl') && file !== 'earlier.jsonl'
          )
          for (const file of sessionFiles)
            assert.ok(
              !readFileSync(join(sessions, file), 'utf8').includes('"type":"custom_message"'),
              'continuing a paused task sends no custom message'
            )
        } else if (scenario === 'ask-separate') {
          assert.equal(existsSync(join(alpha, 'separate.txt')), false)
          assert.equal(readFileSync(join(alpha, 'draft.txt'), 'utf8'), 'uncommitted work\n')
          assert.equal(views.find(view => view.path === alpha)?.taskId, paused.taskId)
          const isolated = views.find(view => view.path !== alpha && view.origin === 'managed')
          assert.ok(isolated !== undefined, 'Work separately created an isolated managed worktree')
          assert.notEqual(isolated.taskId, paused.taskId)
          assert.equal(readFileSync(join(isolated.path, 'isolated.txt'), 'utf8'), 'isolated-ok')
        } else if (scenario === 'ask-dismiss') {
          assert.equal(existsSync(join(alpha, 'dismissed.txt')), false)
          assert.equal(readFileSync(join(alpha, 'retry.txt'), 'utf8'), 'dev-task-retried')
          assert.equal(views.find(view => view.path === alpha)?.taskId, paused.taskId)
        }
      } finally {
        await lifecycle.close()
      }
    }
    if (!started && !resumes) assert.deepEqual(readdirSync(sessions), ['earlier.jsonl'])
    if (empty) assert.equal(existsSync(join(area, '.git')), scenario === 'init')
    if (scenario === 'init') assert.equal(git(['rev-parse', '--show-toplevel'], area).trim(), area)
  })
  process.stdout.write(`\nDEV_PICKER_PROBE_PASSED ${JSON.stringify({ checks: passed })}\n`)
} finally {
  try {
    if (child?.exitCode === null && child.signalCode === null) {
      const running = child
      const exited = new Promise<void>(resolveExit => {
        running.once('exit', () => resolveExit())
      })
      try {
        running.kill('SIGKILL')
      } catch {}
      await exited
    }
    await awaitCleanupExits(cleanupMarkers)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}
