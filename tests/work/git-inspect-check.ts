import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as Effect from 'effect/Effect'
import { native, type DevNative } from '../../src/core/native.ts'
import { createReviewGitTool, makeChildProcessTracker } from '../../src/work/pi-child.ts'
import { makeClaims } from '../workspace/workspace-check-support.ts'

const { claim, passed } = makeClaims()

for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name]

const root = realpathSync(mkdtempSync(join(tmpdir(), 'dev-git-inspect-')))
const git = (...args: readonly string[]): string =>
  execFileSync('git', ['-c', 'user.name=dev', '-c', 'user.email=dev@example.invalid', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
const lines = (label: string, count: number): string =>
  `${Array.from({ length: count }, (_, index) => `${label} line ${index} ${'x'.repeat(60)}`).join('\n')}\n`
const commit = (subject: string, files: Readonly<Record<string, string | Buffer>>): string => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text)
  git('add', '--all')
  git('commit', '--quiet', '-m', subject)
  return git('rev-parse', 'HEAD')
}

let echoed = 0
const tool = createReviewGitTool(root, {
  writeStdout: chunk => {
    echoed += Buffer.byteLength(chunk)
  },
  writeStderr: () => {},
})
const inspect = async (
  input: Readonly<Record<string, unknown>>
): Promise<{ readonly text: string; readonly echoed: number }> => {
  const write = process.stdout.write.bind(process.stdout)
  let processWrites = 0
  echoed = 0
  process.stdout.write = chunk => {
    processWrites += Buffer.byteLength(chunk)
    return true
  }
  try {
    const result = await tool.execute('check', input, undefined, undefined, undefined as never)
    assert.equal(processWrites, 0, 'in-process git_inspect must not write to process.stdout')
    return {
      text: result.content.map(block => (block.type === 'text' ? block.text : '')).join(''),
      echoed,
    }
  } finally {
    process.stdout.write = write
  }
}

try {
  git('init', '--quiet', '--initial-branch=main')
  const first = commit('first', {
    'small.txt': 'one\n',
    'wide-a.txt': 'seed\n',
    'wide-b.txt': 'seed\n',
    'moved-from.txt': 'kept\n',
  })
  renameSync(join(root, 'moved-from.txt'), join(root, 'moved to é.txt'))
  const second = commit('widen', {
    'image.bin': Buffer.from([0, 1, 2, 0, 255]),
    'small.txt': 'one\ntwo\n',
    'wide-a.txt': lines('a', 600),
    'wide-b.txt': lines('b', 600),
  })
  commit('tall', {
    'tall.txt': lines('t', 1200),
    'table.tsv': Array.from({ length: 6000 }, (_, index) => `${index}\t${index}\trow`).join('\n'),
  })

  await claim(
    'show and log return only the requested path, and log starts at the ref',
    async () => {
      const shown = await inspect({ operation: 'show', ref: second, path: 'small.txt' })
      assert.match(shown.text, /^\+two$/m)
      assert.doesNotMatch(shown.text, /wide-a\.txt/)
      const history = await inspect({ operation: 'log', path: 'tall.txt' })
      assert.deepEqual(
        history.text.split('\n').map(line => line.replace(/^\S+ (?:\([^)]*\) )?/, '')),
        ['tall']
      )
      const earlier = await inspect({ operation: 'log', ref: first })
      assert.deepEqual(
        earlier.text.split('\n').map(line => line.replace(/^\S+ (?:\([^)]*\) )?/, '')),
        ['first']
      )
      const status = await inspect({ operation: 'status', ref: 'not a ref' })
      assert.match(status.text, /^## main/, 'status takes no ref and ignores one')
      const trackedFiles = await inspect({ operation: 'files', path: 'small.txt' })
      assert.equal(trackedFiles.text, 'small.txt')
      writeFileSync(join(root, 'staged.txt'), 'staged-content\n')
      git('add', 'staged.txt')
      try {
        const stagedDiff = await inspect({ operation: 'staged-diff', path: 'staged.txt' })
        assert.match(stagedDiff.text, /^\+staged-content$/m)
      } finally {
        git('reset', '--quiet', '--', 'staged.txt')
        rmSync(join(root, 'staged.txt'), { force: true })
      }
    }
  )

  await claim(
    'a diff or commit over 64 KB across several files returns the changed files with line counts instead of a cut patch, and each file is then readable by path',
    async () => {
      const diff = await inspect({ operation: 'diff', ref: first })
      for (const row of [
        '1\t0\tsmall.txt',
        '1200\t0\ttall.txt',
        '600\t1\twide-a.txt',
        '0\t1\tmoved-from.txt',
        '1\t0\tmoved to é.txt',
        '-\t-\timage.bin',
      ])
        assert.ok(diff.text.split('\n').includes(row), `${row} in ${diff.text}`)
      assert.match(diff.text, /64 KB/)
      assert.match(diff.text, /\bpath\b/)
      assert.doesNotMatch(diff.text, /a line 0|truncated/)
      assert.ok(Buffer.byteLength(diff.text) < 1024, `${Buffer.byteLength(diff.text)} bytes`)
      const moved = await inspect({ operation: 'diff', ref: first, path: 'moved to é.txt' })
      assert.match(moved.text, /^\+kept$/m, 'a listed path reads back as written')
      assert.ok(diff.echoed > 64 * 1024, 'the whole patch still reaches the run output')

      const commitFiles = await inspect({ operation: 'show', ref: second })
      assert.match(commitFiles.text, /widen/)
      for (const row of ['1\t0\tsmall.txt', '600\t1\twide-a.txt', '600\t1\twide-b.txt'])
        assert.ok(commitFiles.text.split('\n').includes(row), `${row} in ${commitFiles.text}`)
      assert.doesNotMatch(commitFiles.text, /b line 0|truncated/)
    }
  )

  await claim('one file over 64 KB is still cut and says so', async () => {
    const tall = await inspect({ operation: 'diff', ref: second, path: 'tall.txt' })
    assert.match(tall.text, /^\+t line 0 /m)
    assert.match(tall.text, /\n\n\[git output truncated at 65536 bytes\]$/)
    const table = await inspect({ operation: 'show', ref: 'HEAD:table.tsv' })
    assert.match(
      table.text,
      /^0\t0\trow\n/,
      'a file read at a commit is not a list of changed files'
    )
    assert.match(table.text, /\n\n\[git output truncated at 65536 bytes\]$/)

    git('switch', '--quiet', '-c', 'twice', first)
    commit('once', { 'same.txt': lines('s', 600) })
    commit('again', { 'same.txt': lines('u', 600) })
    const range = await inspect({ operation: 'show', ref: `${first}..twice` })
    assert.match(range.text, /^diff --git a\/same\.txt /m, 'two commits on one file are one file')
    assert.match(range.text, /\n\n\[git output truncated at 65536 bytes\]$/)
  })

  await claim(
    'a list of changed files over 64 KB ends on a whole row and says it was cut',
    async () => {
      git('switch', '--quiet', '-c', 'many', first)
      mkdirSync(join(root, 'many'))
      const many = commit(
        'many',
        Object.fromEntries(
          Array.from({ length: 4000 }, (_, index) => [
            `many/f${String(index).padStart(4, '0')}.txt`,
            `${'y'.repeat(20)}\n`,
          ])
        )
      )
      const listed = await inspect({ operation: 'show', ref: many })
      const [rows, marker] = listed.text.split('\n\n')
      assert.equal(marker, '[git output truncated at 65536 bytes]')
      const shown = rows?.split('\n') ?? []
      assert.match(shown[0] ?? '', /^The patch is larger than 64 KB\. /)
      assert.match(shown[1] ?? '', / many$/)
      assert.ok(shown.length > 3000, `${shown.length} lines`)
      for (const row of shown.slice(2)) assert.match(row, /^1\t0\tmany\/f\d{4}\.txt$/)
      assert.ok(Buffer.byteLength(rows ?? '') <= 65_536)
    }
  )
  await claim(
    'parameters outside the declared schema are refused, naming every invalid field',
    async () => {
      for (const [input, named] of [
        [{ operation: 'push' }, /operation/],
        [{ operation: 'log', limit: 51 }, /limit/],
        [{ operation: 'status', force: true }, /force/],
        [{ operation: 'push', limit: 51 }, /operation[\s\S]*limit/],
      ] as const)
        await assert.rejects(
          inspect(input),
          (error: unknown) =>
            error instanceof Error &&
            error.message.startsWith('git_inspect parameters are invalid: ') &&
            named.test(error.message),
          JSON.stringify(input)
        )
    }
  )
  await claim(
    'show without ref says ref is missing, unsafe paths and refs are refused, non-zero git exits reject, and ref:path and ranges work',
    async () => {
      for (const [input, message] of [
        [{ operation: 'show' }, 'git_inspect show needs ref'],
        [{ operation: 'show', ref: 'not a ref' }, 'git_inspect ref is not a safe Git reference'],
        [{ operation: 'show', ref: '--exec=id' }, 'git_inspect ref is not a safe Git reference'],
        [{ operation: 'log', ref: '-n' }, 'git_inspect ref is not a safe Git reference'],
        [{ operation: 'show', ref: 'HEAD;id' }, 'git_inspect ref is not a safe Git reference'],
        [
          { operation: 'show', ref: String.raw`HEAD\x` },
          'git_inspect ref is not a safe Git reference',
        ],
        [{ operation: 'diff', path: '' }, 'git_inspect path must be a non-empty relative path'],
        [
          { operation: 'diff', path: '/etc/passwd' },
          'git_inspect path must be a non-empty relative path',
        ],
        [{ operation: 'diff', path: 'a\0b' }, 'git_inspect path must be a non-empty relative path'],
        [
          { operation: 'diff', path: '../secret' },
          'git_inspect path may not contain parent traversal',
        ],
        [
          { operation: 'diff', path: 'a/../b' },
          'git_inspect path may not contain parent traversal',
        ],
        [
          { operation: 'diff', path: String.raw`a\..\b` },
          'git_inspect path may not contain parent traversal',
        ],
      ] as const)
        await assert.rejects(
          inspect(input),
          (error: unknown) => error instanceof Error && error.message === message,
          message
        )
      await assert.rejects(
        inspect({ operation: 'show', ref: '0000000000000000000000000000000000000000' }),
        /Git exited with status|bad object|unknown revision/i
      )
      const { properties } = tool.parameters as {
        readonly properties: Readonly<Record<string, { readonly description: string }>>
      }
      assert.match(properties.operation?.description ?? '', /ref:path/)
      assert.match(properties.ref?.description ?? '', /main\.\.HEAD/)
      const file = await inspect({ operation: 'show', ref: 'main:small.txt' })
      assert.equal(file.text, 'one\ntwo')
      const range = await inspect({
        operation: 'diff',
        ref: `${first}..${second}`,
        path: 'small.txt',
      })
      assert.match(range.text, /^\+two$/m)
    }
  )
  await claim(
    'an already-aborted signal refuses to spawn git, and a mid-flight abort terminates git',
    async () => {
      const controller = new AbortController()
      controller.abort()
      echoed = 0
      await assert.rejects(
        tool.execute(
          'check',
          { operation: 'log' },
          controller.signal,
          undefined,
          undefined as never
        ),
        /aborted/i
      )
      assert.equal(echoed, 0, 'git ran and wrote its log to the run output')

      const midFlight = new AbortController()
      const abortingTool = createReviewGitTool(root, {
        writeStdout: () => {
          midFlight.abort()
        },
        writeStderr: () => {},
      })
      await assert.rejects(
        abortingTool.execute(
          'mid-flight-abort',
          { operation: 'show', ref: 'many' },
          midFlight.signal,
          undefined,
          undefined as never
        ),
        /abort|cancel/i
      )
    }
  )
  await claim(
    'git_inspect strips ambient GIT_* env vars and process tracker prunes completed commands',
    async () => {
      const decoyGitDir = join(root, 'not-a-git-dir')
      mkdirSync(decoyGitDir)
      process.env.GIT_DIR = decoyGitDir
      process.env.GIT_WORK_TREE = decoyGitDir
      process.env.GIT_CONFIG_COUNT = '1'
      process.env.GIT_CONFIG_KEY_0 = 'status.branch'
      process.env.GIT_CONFIG_VALUE_0 = 'false'
      try {
        const result = await tool.execute(
          'env-check',
          { operation: 'status' },
          undefined,
          undefined,
          undefined as never
        )
        const text = result.content.map(block => (block.type === 'text' ? block.text : '')).join('')
        assert.match(text, /^## many/)
      } finally {
        delete process.env.GIT_DIR
        delete process.env.GIT_WORK_TREE
        delete process.env.GIT_CONFIG_COUNT
        delete process.env.GIT_CONFIG_KEY_0
        delete process.env.GIT_CONFIG_VALUE_0
      }
      const tracker = makeChildProcessTracker()
      const outcome = await tracker.operations.exec('true', root, { onData: () => {} })
      assert.equal(outcome.exitCode, 0)
      const addon = native() as { ownedProcessFamily: DevNative['ownedProcessFamily'] }
      const originalOwned = addon.ownedProcessFamily
      let familyLookups = 0
      addon.ownedProcessFamily = (...args) => {
        familyLookups += 1
        return originalOwned(...args)
      }
      try {
        const snap = await Effect.runPromise(tracker.snapshot)
        assert.deepEqual(snap, { processes: [], identityReused: false })
        assert.equal(familyLookups, 0, 'completed command should already be pruned from families')
      } finally {
        addon.ownedProcessFamily = originalOwned
      }
    }
  )
  await claim(
    "the delegated agent's entry loads where node_modules holds no Pi package, as after a plain npm ci",
    async () => {
      const checkout = fileURLToPath(new URL('../..', import.meta.url))
      const copy = join(root, 'installation')
      cpSync(join(checkout, 'src'), join(copy, 'src'), { recursive: true })
      mkdirSync(join(copy, 'node_modules'))
      for (const name of readdirSync(join(checkout, 'node_modules')))
        if (name !== '@earendil-works' && !name.startsWith('.'))
          symlinkSync(join(checkout, 'node_modules', name), join(copy, 'node_modules', name))
      const entry = pathToFileURL(join(copy, 'src', 'work', 'pi-child.ts')).href
      const loaded = spawnSync(
        process.execPath,
        ['--input-type=module', '--eval', `await import(${JSON.stringify(entry)})`],
        { encoding: 'utf8' }
      )
      assert.equal(loaded.status, 0, loaded.stderr)
    }
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
