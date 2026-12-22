import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import {
  UPDATE_CHECK_FILE,
  UPDATE_CHECK_INTERVAL_MS,
  formatUpdateNoticeText,
  isUpdateCheckDue,
  readMainHead,
  readPendingUpdate,
  recordUpToDateUpdateCheck,
  refreshUpdateCheck,
  renderUpdateNoticeLines,
} from '../src/launcher/update-check.ts'
import {
  gitArguments,
  gitDiscoveryOverridden,
  gitdirPointer,
  gitEnvironment,
} from '../src/core/git-env.ts'

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dev-update-check-')))
const git = (args: readonly string[], cwd: string): string => {
  const result = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

try {
  const checkout = join(sandbox, 'checkout')
  const remote = join(sandbox, 'origin.git')
  const dataHome = join(sandbox, 'data')
  mkdirSync(checkout)
  mkdirSync(dataHome, { mode: 0o700 })

  git(['init', '--quiet', '-b', 'main'], checkout)
  git(['config', 'user.name', 'Update Check'], checkout)
  git(['config', 'user.email', 'update@example.invalid'], checkout)
  writeFileSync(join(checkout, 'file.txt'), 'v1\n')
  git(['add', 'file.txt'], checkout)
  git(['commit', '--quiet', '-m', 'initial'], checkout)
  const firstSha = git(['rev-parse', 'HEAD'], checkout)
  git(['clone', '--quiet', '--bare', checkout, remote], sandbox)
  git(['remote', 'add', 'origin', remote], checkout)

  assert.equal(readMainHead(checkout), firstSha)
  assert.equal(readPendingUpdate(dataHome, checkout), undefined)
  assert.equal(isUpdateCheckDue(dataHome, Date.now(), checkout), true)

  git(['pack-refs', '--all'], checkout)
  assert.equal(readMainHead(checkout), firstSha, 'readMainHead resolves packed refs')

  const worktree = join(sandbox, 'linked')
  git(['worktree', 'add', '--quiet', '-b', 'feature', worktree], checkout)
  assert.equal(readMainHead(worktree), undefined, 'non-main branch returns undefined')
  assert.equal(isUpdateCheckDue(dataHome, Date.now(), worktree), false)

  await Effect.runPromise(refreshUpdateCheck({ dataHome, installationRoot: checkout }))
  assert.equal(readPendingUpdate(dataHome, checkout), undefined)
  const now = Date.now()
  assert.equal(isUpdateCheckDue(dataHome, now + UPDATE_CHECK_INTERVAL_MS - 60_000, checkout), false)
  assert.equal(isUpdateCheckDue(dataHome, now + UPDATE_CHECK_INTERVAL_MS + 60_000, checkout), true)

  const pusher = join(sandbox, 'pusher')
  git(['clone', '--quiet', remote, pusher], sandbox)
  git(['config', 'user.name', 'Update Check'], pusher)
  git(['config', 'user.email', 'update@example.invalid'], pusher)
  writeFileSync(join(pusher, 'file.txt'), 'v2\n')
  git(['commit', '--quiet', '-am', 'remote commit'], pusher)
  git(['push', '--quiet', 'origin', 'main'], pusher)
  const remoteSha = git(['rev-parse', 'HEAD'], pusher)

  await Effect.runPromise(refreshUpdateCheck({ dataHome, installationRoot: checkout }))
  assert.deepEqual(readPendingUpdate(dataHome, checkout), {
    localSha: firstSha,
    remoteSha,
  })

  await Effect.runPromise(
    refreshUpdateCheck({ dataHome, installationRoot: checkout, remote: 'missing-remote' })
  )
  assert.deepEqual(
    readPendingUpdate(dataHome, checkout),
    { localSha: firstSha, remoteSha },
    'an offline refresh preserves a known pending update for the same local HEAD'
  )

  writeFileSync(join(checkout, 'local.txt'), 'local ahead\n')
  git(['add', 'local.txt'], checkout)
  git(['commit', '--quiet', '-m', 'local commit'], checkout)
  assert.equal(
    readPendingUpdate(dataHome, checkout),
    undefined,
    'moving local HEAD clears a pending update immediately'
  )

  git(['reset', '--quiet', '--hard', firstSha], checkout)
  git(['pull', '--quiet', '--ff-only', 'origin', 'main'], checkout)
  assert.equal(readMainHead(checkout), remoteSha)
  writeFileSync(join(checkout, 'ahead.txt'), 'ahead of origin\n')
  git(['add', 'ahead.txt'], checkout)
  git(['commit', '--quiet', '-m', 'ahead'], checkout)
  const aheadSha = git(['rev-parse', 'HEAD'], checkout)

  await Effect.runPromise(refreshUpdateCheck({ dataHome, installationRoot: checkout }))
  assert.equal(
    readPendingUpdate(dataHome, checkout),
    undefined,
    'local commits ahead of origin/main do not report a false update'
  )
  const aheadRecord = JSON.parse(readFileSync(join(dataHome, UPDATE_CHECK_FILE), 'utf8')) as {
    readonly localHead: string
    readonly remoteSha: string
    readonly updateAvailable: boolean
  }
  assert.equal(aheadRecord.localHead, aheadSha)
  assert.equal(aheadRecord.remoteSha, remoteSha)
  assert.equal(aheadRecord.updateAvailable, false)

  git(['reset', '--quiet', '--hard', firstSha], checkout)
  await Effect.runPromise(refreshUpdateCheck({ dataHome, installationRoot: checkout }))
  assert.deepEqual(readPendingUpdate(dataHome, checkout), { localSha: firstSha, remoteSha })
  recordUpToDateUpdateCheck(dataHome, firstSha, now)
  assert.equal(readPendingUpdate(dataHome, checkout), undefined)
  assert.equal(isUpdateCheckDue(dataHome, now + 1000, checkout), false)

  git(['checkout', '--quiet', '--detach', firstSha], checkout)
  assert.equal(readMainHead(checkout), undefined, 'detached HEAD returns undefined')

  const styled = renderUpdateNoticeLines(
    { localSha: firstSha, remoteSha },
    {
      bold: text => `<b:${text}>`,
      fg: (color, text) => `<${color}:${text}>`,
    },
    80
  )
  assert.equal(styled.length, 2)
  assert.equal(styled[0], ' <b:<accent:dev>><syntaxNumber: update available>')
  assert.equal(
    styled[1],
    ` <muted:New commits on main ><dim:(${firstSha.slice(0, 7)} → ${remoteSha.slice(0, 7)})><muted:. Run ><accent:dev update>`
  )
  assert.equal(
    formatUpdateNoticeText({ localSha: firstSha, remoteSha }),
    `dev update available (${firstSha.slice(0, 7)} → ${remoteSha.slice(0, 7)}). Run dev update`
  )

  assert.equal(gitdirPointer('gitdir: /a/b\n'), '/a/b')
  assert.equal(gitdirPointer('gitdir: /a/b'), '/a/b')
  assert.equal(gitdirPointer('gitdir: /a/b\r\n'), '/a/b')
  assert.equal(gitdirPointer('gitdir:/a/b'), undefined)
  assert.equal(gitdirPointer('gitdir: /a\nmore'), undefined)
  assert.equal(gitdirPointer(''), undefined)
  assert.equal(gitDiscoveryOverridden({}), false)
  assert.equal(gitDiscoveryOverridden({ GIT_EDITOR: 'vi' }), false)
  assert.equal(gitDiscoveryOverridden({ GIT_DIR: '/x' }), true)
  assert.equal(gitDiscoveryOverridden({ GIT_CONFIG_COUNT: '1' }), true)
  const inheritedGitDir = process.env.GIT_DIR
  process.env.GIT_DIR = join(sandbox, 'elsewhere.git')
  try {
    const environment = gitEnvironment()
    assert.equal(environment.GIT_DIR, undefined)
    assert.equal(environment.GIT_OPTIONAL_LOCKS, '0')
    assert.equal(gitDiscoveryOverridden(), true)
  } finally {
    if (inheritedGitDir === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = inheritedGitDir
  }
  const isolated = gitArguments(['status'])
  assert.equal(isolated.at(-1), 'status')
  assert.ok(
    isolated.includes('core.hooksPath=/dev/null') &&
      isolated.indexOf('core.hooksPath=/dev/null') < isolated.indexOf('status'),
    'hooks are disabled before the Git subcommand'
  )

  for (const command of ['update', 'upgrade'] as const) {
    const misplaced = spawnSync(process.execPath, ['src/launcher.mjs', '--cwd', '.', command], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.notEqual(misplaced.status, 0)
    assert.match(misplaced.stderr, new RegExp(`${command} acts on the dev installation`))
  }

  const help = spawnSync(process.execPath, ['src/launcher.mjs', '--help'], {
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(help.status, 0, help.stderr)
  assert.match(help.stdout, /dev update \[--remote NAME\] \[--branch NAME\]/)
  assert.match(help.stdout, /update \(alias: upgrade\)/)

  console.log(
    'update check: head resolution, packed refs, 24h debounce, remote ahead vs local ahead, offline preservation, self-clearing, themed rendering and CLI routing passed'
  )
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}
