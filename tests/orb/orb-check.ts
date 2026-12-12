import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import {
  identityTokensUrl,
  makeOrbit,
  parseToken,
  type Keystone,
  type Orbit,
} from '../../src/orb/cloud.ts'
import {
  isSpare,
  orbFailure,
  type OrbError,
  type OrbRecord,
  type OrbView,
} from '../../src/orb/domain.ts'
import { errorText } from '../../src/core/error-text.ts'
import { readOrbConfig, readOrbCredentials } from '../../src/orb/config.ts'
import { deleteOrbById, isCidr, setupOrb, type Prompt } from '../../src/orb/command.ts'
import { deleteRecorded, printDeletion } from '../../src/orb/deletion.ts'
import { recoverOrbs, settlePresence, unregisteredOrbs } from '../../src/orb/recovery.ts'
import { claimRecord, createRecord, readRecord } from '../../src/orb/registry.ts'
import {
  branchingReturn,
  openOrbSession,
  returnAtQuit,
  withReturnAdmission,
} from '../../src/orb/session.ts'
import { makeOrbSsh, masterOptions, sshOptions } from '../../src/orb/ssh.ts'
import {
  createOrbExtension,
  createOrbReaderExtension,
  createOrbWriterExtension,
  macHomes,
  orbBashOperations,
} from '../../src/orb/tools.ts'
import { openOrbReader } from '../../src/orb/child.ts'
import { makeChildOrbs, saveChildWork, type ChildOrbsInput } from '../../src/orb/children.ts'
import { orbToolAccess } from '../../src/core/integrated-tools.ts'
import {
  childWorkspaceExtension,
  type CheckChildWorkspace,
  type ChildWorkspaceOperation,
} from '../../src/work/child-workspace.ts'
import { makeNativeWrites } from '../../src/workspace/native-write.ts'
import {
  refusals,
  returnWork,
  upload,
  inspectCheckout,
  inspectWorktree,
  mirrorWorktree,
  type OrbRepository,
} from '../../src/orb/transfer.ts'
import { repositoryRootLayer } from '../../src/launcher/preferences.ts'
import { makeWorkspaceHost, toolEffect } from '../../src/workspace/host.ts'
import { publicationDestinationsLayer } from '../../src/workspace/tool.ts'
import { orbQuit } from '../../src/launcher/quit-runtime.ts'
import { makeSessionEnd } from '../../src/launcher/session-end.ts'
import { loadInstalledPi, makeClaims } from '../workspace/workspace-check-support.ts'
import { openLifecycle } from '../workspace/workspace-test-lifecycle.ts'
import { writeProfileFixture } from '../profile-fixture.ts'
import type {
  BuildSystemPromptOptions,
  ExtensionAPI,
  NormalizedBuildSystemPromptOptions,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import type * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner'
import { asAttemptId, type AttemptOrb } from '../../src/work/domain.ts'
import type { PiApi } from '../../src/core/pi-runtime.ts'
import {
  WorkspaceError,
  type WorkspaceAttachment,
  type WorkspaceGrant,
} from '../../src/workspace/domain.ts'

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dev-orb-check-')))
process.on('exit', () => rmSync(sandbox, { recursive: true, force: true }))
const { claim, passed } = makeClaims()

const run = <A, E>(effect: Effect.Effect<A, E, NodeServices.NodeServices>): Promise<A> =>
  Effect.runPromise(Effect.provide(effect, NodeServices.layer))

const CREDENTIALS = {
  auth_url: 'http://192.0.2.1/identity',
  username: 'demo',
  password: 'secret',
  project_name: 'demo',
} as const

const orbDataHome = (name: string): string => {
  const dataHome = join(sandbox, name)
  mkdirSync(dataHome, { mode: 0o700 })
  writeFileSync(join(dataHome, 'orb.json'), JSON.stringify({ ssh_allowed_cidr: '192.0.2.1/32' }))
  writeFileSync(join(dataHome, 'openstack.json'), JSON.stringify(CREDENTIALS), { mode: 0o600 })
  return dataHome
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'check',
      GIT_AUTHOR_EMAIL: 'check@localhost',
      GIT_COMMITTER_NAME: 'check',
      GIT_COMMITTER_EMAIL: 'check@localhost',
    },
  }).trim()

const repository = (orbPath: string): OrbRepository => ({
  url: orbPath,
  protocol: 'file',
  transfer: operation => operation,
  run: script =>
    Effect.try({
      try: () => execFileSync('/bin/bash', ['-c', script], { encoding: 'utf8' }),
      catch: cause => orbFailure(String(cause), cause),
    }),
})

const tree = (root: string): Map<string, string> => {
  const files = new Map<string, string>()
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory)) {
      if (name === '.git') continue
      const path = join(directory, name)
      const info = lstatSync(path)
      if (info.isDirectory()) walk(path)
      else
        files.set(
          relative(root, path),
          `${(info.mode & 0o777).toString(8)}:${readFileSync(path).toString('base64')}`
        )
    }
  }
  walk(root)
  return files
}

const newCheckout = (name: string): { mac: string; orb: string } => {
  const mac = join(sandbox, name, 'mac')
  const orb = join(sandbox, name, 'orb')
  mkdirSync(mac, { recursive: true })
  mkdirSync(orb, { recursive: true })
  git(mac, 'init', '-q', '-b', 'main')
  writeFileSync(join(mac, 'calc.py'), 'print(1 + 1)\n')
  writeFileSync(join(mac, 'notes.md'), 'first\nsecond\nthird\n')
  writeFileSync(join(mac, 'blob.bin'), Buffer.from([0, 1, 2, 255, 254, 13, 10]))
  git(mac, 'add', '-A')
  git(mac, 'commit', '-q', '-m', 'initial')
  return { mac, orb }
}

const startOrb = async (mac: string, orb: string, record: string) => {
  const checkout = await run(inspectCheckout(mac))
  await run(
    upload({
      checkout,
      orbPath: orb,
      repository: repository(orb),
      baseRef: `refs/dev/orb/${record}/base`,
    })
  )
  return checkout
}

const change = (path: string, mode = '100644') => ({ mode, blob: path, path })
const tool = (name: string, source: string, path: string) => ({
  name,
  sourceInfo: { source, path },
})

const returnFrom = (mac: string, orb: string, record: string) =>
  run(
    returnWork({
      root: mac,
      branch: 'main',
      orbPath: orb,
      repository: repository(orb),
      baseRef: `refs/dev/orb/${record}/base`,
      endRef: `refs/dev/orb/${record}/end`,
      beforeWrite: Effect.void,
    })
  )

await claim(
  'the orb configuration lives in the data home, defaults size, and its absence names the file to create',
  async () => {
    const dataHome = orbDataHome('config-data')
    assert.deepEqual(await run(readOrbConfig(dataHome)), {
      path: join(dataHome, 'orb.json'),
      size: { vcpus: 2, memory_mb: 2048, disk_gb: 10 },
      sshAllowedCidr: '192.0.2.1/32',
    })
    const empty = join(sandbox, 'config-missing')
    mkdirSync(empty, { mode: 0o700 })
    await assert.rejects(
      run(readOrbConfig(empty)),
      (error: OrbError) =>
        error.message ===
        `No orb configuration at ${join(empty, 'orb.json')}. Create it with: dev --data-home '${empty}' orb setup`
    )
  }
)

await claim(
  'obsolete orb configuration and spare records are refused without rewriting or deleting them',
  async () => {
    const dataHome = orbDataHome('obsolete-config')
    const path = join(dataHome, 'orb.json')
    const contents = JSON.stringify({ ssh_allowed_cidr: '192.0.2.1/32', image: 'obsolete' })
    writeFileSync(path, contents)
    await assert.rejects(run(readOrbConfig(dataHome)), /image/)
    assert.equal(readFileSync(path, 'utf8'), contents)
    const record = await run(
      createRecord(dataHome, {
        keystone: { authUrl: CREDENTIALS.auth_url, projectId: 'project', projectName: 'demo' },
        spare: { size: { vcpus: 2, memory_mb: 2048, disk_gb: 10 }, sshAllowedCidr: '192.0.2.1/32' },
      })
    )
    const recordPath = join(record.directory, 'record.json')
    const stored = JSON.parse(readFileSync(recordPath, 'utf8')) as { spare: { image: string } }
    stored.spare.image = 'obsolete'
    const obsolete = JSON.stringify(stored)
    writeFileSync(recordPath, obsolete)
    await run(record.release)
    await assert.rejects(run(readRecord(record.directory)), /Invalid orb record/)
    await assert.rejects(run(claimRecord(record.directory)), /Invalid orb record/)
    assert.equal(readFileSync(recordPath, 'utf8'), obsolete)
  }
)

await claim(
  'orbit create, get, list and delete decode responses with no image, and creation sends only the current fields',
  async () => {
    const view = {
      id: 'orb-api',
      status: 'ACTIVE',
      ssh_host: '192.0.2.2',
      ssh_user: 'ubuntu',
      ssh_host_keys: ['ssh-ed25519 key'],
      fault: null,
      created_at: '2026-01-01T00:00:00Z',
    }
    const requests: { method: string | undefined; path: string | undefined; body: string }[] = []
    const server = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', chunk => {
        body += chunk
      })
      request.on('end', () => {
        requests.push({ method: request.method, path: request.url, body })
        response.writeHead(request.method === 'POST' || request.method === 'DELETE' ? 202 : 200, {
          'Content-Type': 'application/json',
        })
        response.end(
          JSON.stringify(
            request.method === 'GET' && request.url === '/v1/orbs' ? { orbs: [view] } : view
          )
        )
      })
    })
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', resolve)
    })
    try {
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      const orbit = makeOrbit(
        {
          authUrl: CREDENTIALS.auth_url,
          token: Effect.succeed({
            id: 'token',
            project: { id: 'project', name: 'demo' },
            expiresAt: Date.now() + 3600000,
            orbitUrl: `http://127.0.0.1:${address.port}`,
          }),
          invalidate: Effect.void,
        },
        undefined
      )
      const input = {
        size: { vcpus: 2, memory_mb: 2048, disk_gb: 10 },
        publicKey: 'ssh-ed25519 public',
        sshAllowedCidr: '192.0.2.1/32',
      }
      assert.deepEqual(await run(orbit.create(input)), view)
      assert.deepEqual(await run(orbit.get(view.id)), view)
      assert.deepEqual(await run(orbit.list), [view])
      assert.deepEqual(await run(orbit.remove(view.id)), view)
      assert.deepEqual(JSON.parse(requests[0]!.body), {
        size: input.size,
        public_key: input.publicKey,
        ssh_allowed_cidr: input.sshAllowedCidr,
      })
      assert.deepEqual(
        requests.map(({ method, path }) => [method, path]),
        [
          ['POST', '/v1/orbs'],
          ['GET', '/v1/orbs/orb-api'],
          ['GET', '/v1/orbs'],
          ['DELETE', '/v1/orbs/orb-api'],
        ]
      )
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()))
      })
    }
  }
)

await claim(
  'a clean return fast-forwards the branch with the orb SHAs, leaves a byte-identical tree including uncommitted, untracked, binary and executable files, and needs nothing on a second sync',
  async () => {
    const { mac, orb } = newCheckout('clean')
    writeFileSync(join(mac, 'notes.md'), 'first\nsecond\nthird\nuncommitted on the Mac\n')
    await startOrb(mac, orb, 'clean')
    assert.equal(git(orb, 'rev-parse', 'HEAD'), git(mac, 'rev-parse', 'HEAD'))
    assert.equal(
      readFileSync(join(orb, 'notes.md'), 'utf8'),
      'first\nsecond\nthird\nuncommitted on the Mac\n',
      'the upload carries uncommitted changes as uncommitted changes'
    )
    assert.match(git(orb, 'status', '--porcelain'), /M notes.md/)
    writeFileSync(join(orb, 'calc.py'), 'print(2 ** 10)\n')
    git(orb, 'add', 'calc.py')
    git(orb, 'commit', '-q', '-m', 'orb commit one')
    writeFileSync(join(orb, 'run.sh'), '#!/bin/sh\necho run\n')
    chmodSync(join(orb, 'run.sh'), 0o755)
    git(orb, 'add', 'run.sh')
    git(orb, 'commit', '-q', '-m', 'orb commit two')
    writeFileSync(join(orb, 'blob.bin'), Buffer.from([9, 0, 13, 10, 255]))
    writeFileSync(join(orb, 'untracked.txt'), 'new on the orb\n')
    const orbHead = git(orb, 'rev-parse', 'HEAD')
    const outcome = await returnFrom(mac, orb, 'clean')
    assert.deepEqual(outcome, { kind: 'returned', head: orbHead, commits: 2, files: 4 })
    assert.equal(git(mac, 'rev-parse', 'HEAD'), orbHead, 'the branch has the orb SHAs')
    assert.equal(git(mac, 'symbolic-ref', '--short', 'HEAD'), 'main')
    assert.deepEqual(tree(mac), tree(orb), 'the Mac tree is byte-identical to the orb tree')
    assert.match(git(mac, 'status', '--porcelain'), /\?\? untracked.txt/)
    assert.deepEqual(await returnFrom(mac, orb, 'clean'), { kind: 'unchanged' })
  }
)

await claim(
  'local edits that do not overlap survive the return beside the orb changes, and ignored local files stay untouched',
  async () => {
    const { mac, orb } = newCheckout('local-edits')
    writeFileSync(join(mac, '.gitignore'), 'build/\n')
    git(mac, 'add', '.gitignore')
    git(mac, 'commit', '-q', '-m', 'ignore build')
    await startOrb(mac, orb, 'edits')
    writeFileSync(join(orb, 'calc.py'), 'print(3 * 3)\n')
    git(orb, 'commit', '-q', '-am', 'orb edits calc')
    writeFileSync(join(mac, 'notes.md'), 'first\nsecond\nthird\nlocal line\n')
    writeFileSync(join(mac, 'local.txt'), 'local only\n')
    mkdirSync(join(mac, 'build'))
    writeFileSync(join(mac, 'build', 'out.o'), 'ignored')
    const outcome = await returnFrom(mac, orb, 'edits')
    assert.equal(outcome.kind, 'returned')
    assert.equal(readFileSync(join(mac, 'calc.py'), 'utf8'), 'print(3 * 3)\n')
    assert.equal(readFileSync(join(mac, 'notes.md'), 'utf8'), 'first\nsecond\nthird\nlocal line\n')
    assert.equal(readFileSync(join(mac, 'local.txt'), 'utf8'), 'local only\n')
    assert.equal(readFileSync(join(mac, 'build', 'out.o'), 'utf8'), 'ignored')
    assert.equal(git(mac, 'rev-parse', 'HEAD'), git(orb, 'rev-parse', 'HEAD'))
  }
)

const lifecycle = await openLifecycle({ root: join(sandbox, 'authority') })

const branchingFrom = (mac: string, orb: string, record: string) => {
  const attempt = branchingReturn(
    Effect.provide(
      returnWork({
        root: mac,
        branch: 'main',
        orbPath: orb,
        repository: repository(orb),
        baseRef: `refs/dev/orb/${record}/base`,
        endRef: `refs/dev/orb/${record}/end`,
        beforeWrite: Effect.void,
      }),
      NodeServices.layer
    ),
    lifecycle.effect,
    mac,
    `dev/orb-return/${record}`
  )
  return () => Effect.runPromise(attempt)
}

const checkoutState = (mac: string) => ({
  head: git(mac, 'rev-parse', 'HEAD'),
  branch: git(mac, 'symbolic-ref', 'HEAD'),
  index: git(mac, 'ls-files', '-s'),
  status: git(mac, 'status', '--porcelain', '--untracked-files=all'),
  files: tree(mac),
})

const RECORD = '0b9e2c1a-5d4f-4e6a-9c3b-7f8e1d2a3b4c'

await claim(
  'a moved branch or an overlap leaves the local branch, index and files untouched and writes dev/orb-return/<record-id> with the orb commits topped by a snapshot of its uncommitted changes',
  async () => {
    const { mac, orb } = newCheckout('diverged')
    await startOrb(mac, orb, RECORD)
    writeFileSync(join(orb, 'calc.py'), 'print(4 * 4)\n')
    git(orb, 'commit', '-q', '-am', 'orb commit')
    writeFileSync(join(orb, 'notes.md'), 'first\nchanged on the orb\nthird\n')
    writeFileSync(join(orb, 'untracked.txt'), 'new on the orb\n')
    writeFileSync(join(mac, 'notes.md'), 'first\nchanged on the Mac\nthird\n')
    git(mac, 'add', 'notes.md')
    writeFileSync(join(mac, 'local.txt'), 'local only\n')
    const sync = branchingFrom(mac, orb, RECORD)
    const branch = `dev/orb-return/${RECORD}`
    const before = checkoutState(mac)
    assert.deepEqual(await sync(), { kind: 'diverged', reason: 'overlap', branch })
    assert.deepEqual(checkoutState(mac), before, 'an overlap leaves the checkout untouched')
    assert.equal(git(mac, 'rev-parse', `${branch}^1`), git(orb, 'rev-parse', 'HEAD'))
    git(orb, 'add', '-A')
    assert.equal(
      git(mac, 'rev-parse', `${branch}^{tree}`),
      git(orb, 'write-tree'),
      "the snapshot on top holds the orb's uncommitted and untracked changes"
    )
    git(orb, 'reset', '-q')

    git(mac, 'commit', '-q', '-m', 'mac moves on')
    writeFileSync(join(orb, 'untracked.txt'), 'changed again on the orb\n')
    const moved = checkoutState(mac)
    assert.deepEqual(await sync(), { kind: 'diverged', reason: 'branch-moved', branch })
    assert.deepEqual(checkoutState(mac), moved, 'a moved branch leaves the checkout untouched')
    git(orb, 'add', '-A')
    assert.equal(
      git(mac, 'rev-parse', `${branch}^{tree}`),
      git(orb, 'write-tree'),
      "dev moved the branch it left to the orb's new state"
    )
    git(orb, 'reset', '-q')
  }
)

await claim(
  'an orb that rewrote the uploaded commit is reported as such, and a branch without uncommitted orb changes ends at the orb commit itself',
  async () => {
    const { mac, orb } = newCheckout('rewritten')
    await startOrb(mac, orb, 'aaaa0000-0000-4000-8000-000000000001')
    writeFileSync(join(orb, 'calc.py'), 'print(5 * 5)\n')
    git(orb, 'commit', '-q', '-a', '--amend', '-m', 'orb amends the upload')
    const outcome = await branchingFrom(mac, orb, 'aaaa0000-0000-4000-8000-000000000001')()
    assert.equal(outcome.kind === 'diverged' ? outcome.reason : outcome.kind, 'history-rewritten')
    assert.equal(
      git(mac, 'rev-parse', 'dev/orb-return/aaaa0000-0000-4000-8000-000000000001'),
      git(orb, 'rev-parse', 'HEAD')
    )
  }
)

await claim(
  "a writing child's detached worktree uploads to a detached orb checkout, returns the orb's commits and uncommitted changes onto its detached HEAD, and mirrors into the lead's repository as a worktree carrying them",
  async () => {
    const { mac, orb } = newCheckout('child-worktree')
    const worktree = join(sandbox, 'child-worktree', 'managed')
    git(mac, 'worktree', 'add', '-q', '--detach', worktree, 'main')
    const record = 'cccc0000-0000-4000-8000-000000000001'
    const checkout = await run(inspectWorktree(worktree))
    assert.equal(checkout.branch, undefined)
    await run(
      upload({
        checkout,
        orbPath: orb,
        repository: repository(orb),
        baseRef: `refs/dev/orb/${record}/base`,
      })
    )
    assert.equal(git(orb, 'rev-parse', 'HEAD'), checkout.head)
    assert.equal(
      spawnSync('git', ['-C', orb, 'symbolic-ref', '-q', 'HEAD']).status,
      1,
      'the orb checkout is detached like the managed worktree'
    )
    assert.equal(git(orb, 'status', '--porcelain'), '')
    assert.equal(git(orb, 'for-each-ref', 'refs/dev'), '', 'the upload ref is gone')
    writeFileSync(join(orb, 'calc.py'), 'print(6 * 7)\n')
    git(orb, 'commit', '-q', '-am', 'child commit')
    writeFileSync(join(orb, 'notes.md'), 'first\nchild edit\nthird\n')
    writeFileSync(join(orb, 'fresh.txt'), 'untracked on the orb\n')
    const orbHead = git(orb, 'rev-parse', 'HEAD')
    const returned = await run(
      returnWork({
        root: worktree,
        orbPath: orb,
        repository: repository(orb),
        baseRef: `refs/dev/orb/${record}/base`,
        endRef: `refs/dev/orb/${record}/end`,
        beforeWrite: Effect.void,
      })
    )
    assert.deepEqual(returned, { kind: 'returned', head: orbHead, commits: 1, files: 3 })
    assert.equal(git(worktree, 'rev-parse', 'HEAD'), orbHead)
    assert.equal(spawnSync('git', ['-C', worktree, 'symbolic-ref', '-q', 'HEAD']).status, 1)
    assert.equal(git(mac, 'rev-parse', 'main'), checkout.head, 'the source branch did not move')
    assert.deepEqual(tree(worktree), tree(orb))

    const lead = join(sandbox, 'child-worktree', 'lead-orb')
    git(mac, 'clone', '-q', mac, lead)
    const mirrored = join(sandbox, 'child-worktree', 'lead-orb-copy', 'managed')
    mkdirSync(join(sandbox, 'child-worktree', 'lead-orb-copy'))
    const branch = { name: `dev/orb-return/${record}`, commit: orbHead }
    const mirror = () =>
      run(
        mirrorWorktree({
          worktree,
          orbPath: mirrored,
          root: lead,
          repository: repository(lead),
          branches: [branch],
        })
      )
    await mirror()
    assert.equal(git(mirrored, 'rev-parse', 'HEAD'), orbHead)
    assert.deepEqual(tree(mirrored), tree(worktree), 'the copy carries the uncommitted changes')
    assert.equal(git(mirrored, 'status', '--porcelain'), git(worktree, 'status', '--porcelain'))
    assert.equal(git(lead, 'rev-parse', branch.name), orbHead)
    assert.equal(git(lead, 'for-each-ref', 'refs/dev'), '', 'the mirror ref is gone')
    writeFileSync(join(worktree, 'notes.md'), 'first\nsecond mirror\nthird\n')
    await mirror()
    assert.deepEqual(tree(mirrored), tree(worktree), 'a second mirror replaces the copy')

    git(orb, 'commit', '-q', '-a', '--amend', '-m', 'child rewrites its commit')
    const before = git(worktree, 'rev-parse', 'HEAD')
    const diverged = await run(
      returnWork({
        root: worktree,
        orbPath: orb,
        repository: repository(orb),
        baseRef: `refs/dev/orb/${record}/base`,
        endRef: `refs/dev/orb/${record}/end`,
        beforeWrite: Effect.void,
      })
    )
    assert.equal(
      diverged.kind === 'diverged' ? diverged.reason : diverged.kind,
      'history-rewritten'
    )
    assert.equal(git(worktree, 'rev-parse', 'HEAD'), before, 'a divergence leaves HEAD')
  }
)

const childOrb = async (name: string, record: string) => {
  const { mac, orb } = newCheckout(name)
  const worktree = join(sandbox, name, 'managed')
  git(mac, 'worktree', 'add', '-q', '--detach', worktree, 'main')
  const refs = { baseRef: `refs/dev/orb/${record}/base`, endRef: `refs/dev/orb/${record}/end` }
  await run(
    upload({
      checkout: await run(inspectWorktree(worktree)),
      orbPath: orb,
      repository: repository(orb),
      baseRef: refs.baseRef,
    })
  )
  return {
    mac,
    orb,
    worktree,
    childReturn: () =>
      run(
        returnWork({
          root: worktree,
          orbPath: orb,
          repository: repository(orb),
          ...refs,
          beforeWrite: Effect.void,
        })
      ),
    save: (
      returned: Parameters<typeof saveChildWork>[0]['returned'],
      branches: Parameters<typeof saveChildWork>[0]['lifecycle'] = lifecycle.effect
    ) =>
      run(
        saveChildWork({
          worktree,
          orbPath: orb,
          record,
          baseRef: refs.baseRef,
          repository: repository(orb),
          returned,
          lifecycle: branches,
        })
      ),
  }
}

await claim(
  'after a writing child ends, the lead writes no branch for a returned child, dev/orb-return/<record-id> for a divergent return, dev/orb-recovery/<record-id> for a child that never returned, and fails when the branch cannot be written',
  async () => {
    const devBranches = (mac: string) =>
      git(mac, 'for-each-ref', '--format=%(refname)', 'refs/heads/dev')

    const normal = await childOrb('child-normal', 'dddd0000-0000-4000-8000-000000000001')
    writeFileSync(join(normal.orb, 'calc.py'), 'print(7)\n')
    git(normal.orb, 'commit', '-q', '-am', 'child commit')
    writeFileSync(join(normal.orb, 'notes.md'), 'uncommitted\n')
    assert.equal((await normal.childReturn()).kind, 'returned')
    assert.equal(await normal.save({ kind: 'returned', commits: 1, files: 2 }), undefined)
    assert.equal(devBranches(normal.mac), '', 'a returned child leaves no branch')

    const rewritten = 'dddd0000-0000-4000-8000-000000000002'
    const diverged = await childOrb('child-diverged', rewritten)
    const start = git(diverged.worktree, 'rev-parse', 'HEAD')
    writeFileSync(join(diverged.orb, 'calc.py'), 'print(8)\n')
    git(diverged.orb, 'commit', '-q', '-a', '--amend', '-m', 'child rewrites the start')
    const outcome = await diverged.childReturn()
    assert.equal(outcome.kind === 'diverged' ? outcome.reason : outcome.kind, 'history-rewritten')
    assert.deepEqual(await diverged.save({ kind: 'diverged', reason: 'history-rewritten' }), {
      name: `dev/orb-return/${rewritten}`,
      commit: git(diverged.orb, 'rev-parse', 'HEAD'),
    })
    assert.equal(git(diverged.worktree, 'rev-parse', 'HEAD'), start, 'the worktree is untouched')

    const stopped = 'dddd0000-0000-4000-8000-000000000003'
    const crashed = await childOrb('child-stopped', stopped)
    writeFileSync(join(crashed.orb, 'calc.py'), 'print(9)\n')
    git(crashed.orb, 'commit', '-q', '-am', 'child commit before the stop')
    writeFileSync(join(crashed.orb, 'wip.txt'), 'unfinished\n')
    const saved = await crashed.save(undefined)
    assert.equal(saved?.name, `dev/orb-recovery/${stopped}`)
    assert.equal(
      git(crashed.mac, 'rev-parse', `dev/orb-recovery/${stopped}^1`),
      git(crashed.orb, 'rev-parse', 'HEAD')
    )
    assert.equal(git(crashed.mac, 'show', `dev/orb-recovery/${stopped}:wip.txt`), 'unfinished')
    assert.equal(
      git(crashed.worktree, 'rev-parse', 'HEAD'),
      git(crashed.mac, 'rev-parse', 'main'),
      'the worktree is untouched'
    )

    const refused = await childOrb('child-refused', 'dddd0000-0000-4000-8000-000000000004')
    writeFileSync(join(refused.orb, 'calc.py'), 'print(10)\n')
    await assert.rejects(
      refused.save(undefined, {
        writeBranch: () =>
          Effect.fail(new WorkspaceError({ outcome: 'blocked', message: 'structure gate busy' })),
      }),
      /the work could not be written to a branch: structure gate busy/
    )
  }
)

await claim(
  'a second divergence moves the branch only while it points where dev left it; a commit on it or a checkout of it makes dev write a suffixed branch',
  async () => {
    const record = 'bbbb0000-0000-4000-8000-000000000002'
    const branch = `dev/orb-return/${record}`
    const { mac, orb } = newCheckout('second')
    await startOrb(mac, orb, record)
    writeFileSync(join(orb, 'calc.py'), 'print(6 * 6)\n')
    git(orb, 'commit', '-q', '-am', 'orb one')
    writeFileSync(join(mac, 'notes.md'), 'mac\n')
    git(mac, 'commit', '-q', '-am', 'mac moves on')
    const sync = branchingFrom(mac, orb, record)
    assert.equal((await sync()).kind, 'diverged')
    writeFileSync(join(orb, 'calc.py'), 'print(7 * 7)\n')
    git(orb, 'commit', '-q', '-am', 'orb two')
    assert.deepEqual(await sync(), { kind: 'diverged', reason: 'branch-moved', branch })
    assert.equal(git(mac, 'rev-parse', branch), git(orb, 'rev-parse', 'HEAD'))

    const userCommit = git(
      mac,
      'commit-tree',
      '-p',
      branch,
      '-m',
      'user on the branch',
      `${branch}^{tree}`
    )
    git(mac, 'update-ref', `refs/heads/${branch}`, userCommit)
    writeFileSync(join(orb, 'calc.py'), 'print(8 * 8)\n')
    git(orb, 'commit', '-q', '-am', 'orb three')
    assert.deepEqual(await sync(), {
      kind: 'diverged',
      reason: 'branch-moved',
      branch: `${branch}-2`,
    })
    assert.equal(git(mac, 'rev-parse', branch), userCommit, "the user's commit stays")
    assert.equal(git(mac, 'rev-parse', `${branch}-2`), git(orb, 'rev-parse', 'HEAD'))

    const worktree = join(sandbox, 'second', 'worktree')
    git(mac, 'worktree', 'add', '-q', worktree, `${branch}-2`)
    writeFileSync(join(orb, 'calc.py'), 'print(9 * 9)\n')
    git(orb, 'commit', '-q', '-am', 'orb four')
    const checkedOut = git(mac, 'rev-parse', `${branch}-2`)
    assert.deepEqual(await sync(), {
      kind: 'diverged',
      reason: 'branch-moved',
      branch: `${branch}-3`,
    })
    assert.equal(
      git(mac, 'rev-parse', `${branch}-2`),
      checkedOut,
      'a checked-out branch never moves'
    )
  }
)

const writeBranch = (request: Parameters<typeof lifecycle.effect.writeBranch>[0]) =>
  Effect.runPromise(lifecycle.effect.writeBranch(request))

await claim(
  'the authority writes only dev/orb-return/ and dev/orb-recovery/ branches, moves only that branch or its suffixes, takes only full commit ids, and rewriting the same commit creates no duplicate',
  async () => {
    const { mac } = newCheckout('branch-rules')
    const head = git(mac, 'rev-parse', 'HEAD')
    const name = 'dev/orb-return/dddd0000-0000-4000-8000-000000000004'
    await assert.rejects(
      writeBranch({ cwd: mac, name: 'main', commit: head }),
      /Not a branch name dev creates/
    )
    await assert.rejects(
      writeBranch({ cwd: mac, name: 'dev/orb-recovery/dddd0000', commit: head }),
      /Not a branch name dev creates/
    )
    await assert.rejects(
      writeBranch({ cwd: mac, name, commit: head, replacing: { name: 'main', commit: head } }),
      /is not dev\/orb-return/
    )
    for (const replaced of [`${name}-0`, `${name}-02`, `${name}-1`, `${name}-101`, `${name}x`])
      await assert.rejects(
        writeBranch({ cwd: mac, name, commit: head, replacing: { name: replaced, commit: head } }),
        /is not dev\/orb-return/,
        replaced
      )
    await assert.rejects(
      writeBranch({
        cwd: mac,
        name,
        commit: head,
        replacing: { name: 'dev/orb-return/eeee0000-0000-4000-8000-000000000005', commit: head },
      }),
      /is not dev\/orb-return/,
      "another record's branch"
    )
    await assert.rejects(
      writeBranch({ cwd: mac, name: `${name}-2`, commit: head }),
      /Not a branch name dev creates/,
      'a suffix is not a request name'
    )
    await assert.rejects(writeBranch({ cwd: mac, name, commit: 'HEAD' }), /Not a full commit id/)
    await assert.rejects(
      writeBranch({ cwd: mac, name, commit: head, replacing: { name, commit: 'main' } }),
      /Not a full commit id/
    )
    assert.equal(git(mac, 'rev-parse', 'main'), head, 'main never moved')
    assert.deepEqual(await writeBranch({ cwd: mac, name, commit: head }), { name })
    assert.deepEqual(await writeBranch({ cwd: mac, name, commit: head }), { name })
    assert.equal(git(mac, 'branch', '--list', `${name}*`).split('\n').length, 1)
    const recovery = 'dev/orb-recovery/dddd0000-0000-4000-8000-000000000004'
    await assert.rejects(
      writeBranch({ cwd: mac, name: recovery, commit: head, replacing: { name, commit: head } }),
      /is not dev\/orb-recovery/,
      'a recovery never moves a return branch'
    )
    assert.deepEqual(await writeBranch({ cwd: mac, name: recovery, commit: head }), {
      name: recovery,
    })
    assert.equal(git(mac, 'rev-parse', recovery), head)
  }
)

await claim(
  'a later return that is no longer divergent completes normally and leaves the return branch alone',
  async () => {
    const record = 'cccc0000-0000-4000-8000-000000000003'
    const { mac, orb } = newCheckout('cleared')
    await startOrb(mac, orb, record)
    writeFileSync(join(orb, 'notes.md'), 'first\nchanged on the orb\nthird\n')
    writeFileSync(join(mac, 'notes.md'), 'first\nchanged on the Mac\nthird\n')
    const sync = branchingFrom(mac, orb, record)
    assert.equal((await sync()).kind, 'diverged')
    const left = git(mac, 'rev-parse', `dev/orb-return/${record}`)
    git(mac, 'checkout', '-q', '--', 'notes.md')
    const outcome = await sync()
    assert.equal(outcome.kind, 'returned')
    assert.equal(readFileSync(join(mac, 'notes.md'), 'utf8'), 'first\nchanged on the orb\nthird\n')
    assert.equal(git(mac, 'rev-parse', `dev/orb-return/${record}`), left)
    assert.deepEqual(await sync(), { kind: 'unchanged' })
  }
)

const quitScenario = async (input: {
  readonly failures: number
  readonly answers?: readonly boolean[]
  readonly interrupted?: boolean
}) => {
  let attempts = 0
  let asked = 0
  const attempt = Effect.suspend(() => {
    attempts += 1
    return attempts <= input.failures
      ? Effect.fail(orbFailure('orb unreachable'))
      : Effect.succeed('returned')
  })
  const { answers } = input
  const outcome = await Effect.runPromise(
    returnAtQuit(
      attempt,
      {
        proceed: () => input.interrupted !== true,
        ...(answers === undefined
          ? {}
          : { askRetry: Effect.sync(() => answers[asked++] ?? false) }),
      },
      () => Effect.void
    )
  )
  return { kind: outcome.kind, attempts, asked }
}

await claim(
  'a failed quit-time return asks Retry or Quit only with an interactive terminal; declining, Ctrl-C at the prompt (a false answer) or an interrupt during the return keeps the orb',
  async () => {
    assert.deepEqual(await quitScenario({ failures: 1 }), { kind: 'kept', attempts: 1, asked: 0 })
    assert.deepEqual(await quitScenario({ failures: 2, answers: [true, true] }), {
      kind: 'returned',
      attempts: 3,
      asked: 2,
    })
    assert.deepEqual(await quitScenario({ failures: 1, answers: [false] }), {
      kind: 'kept',
      attempts: 1,
      asked: 1,
    })
    assert.deepEqual(await quitScenario({ failures: 1, answers: [true], interrupted: true }), {
      kind: 'kept',
      attempts: 1,
      asked: 0,
    })
    assert.deepEqual(await quitScenario({ failures: 0, answers: [] }), {
      kind: 'returned',
      attempts: 1,
      asked: 0,
    })
  }
)

const offered = (stdin: boolean | undefined, stdout: boolean | undefined) =>
  orbQuit(
    { proceed: () => true, interrupted: Effect.never },
    { stdin: { isTTY: stdin }, stdout: { isTTY: stdout } }
  ).askRetry !== undefined

await claim(
  'the quit-time return offers Retry only when both stdin and stdout are terminals, only y retries, and a signal while the prompt waits quits',
  async () => {
    const answers: Record<string, 'confirmed' | 'declined' | 'interrupted'> = {
      y: 'confirmed',
      n: 'declined',
      ctrlC: 'interrupted',
    }
    assert.equal(offered(true, true), true)
    assert.equal(offered(true, false), false)
    assert.equal(offered(false, true), false)
    assert.equal(offered(undefined, undefined), false)
    for (const [answer, retries] of [
      ['y', true],
      ['n', false],
      ['ctrlC', false],
    ] as const) {
      const quit = orbQuit(
        { proceed: () => true, interrupted: Effect.never },
        { stdin: { isTTY: true }, stdout: { isTTY: true } },
        () => Effect.succeed(answers[answer] ?? 'declined')
      )
      assert.equal(await Effect.runPromise(quit.askRetry ?? Effect.void), retries)
    }
    const terminated = orbQuit(
      { proceed: () => false, interrupted: Effect.void },
      { stdin: { isTTY: true }, stdout: { isTTY: true } },
      () => Effect.never
    )
    assert.equal(
      await Effect.runPromise(terminated.askRetry ?? Effect.void),
      false,
      'a signal while the prompt waits quits and keeps the orb'
    )
  }
)

await claim(
  "a signal during a quit step of the session end prints the step's notice, after any strip holding the terminal, completes its interruption and keeps the sweep from starting; after the step a signal prints nothing",
  async () => {
    const ending = makeSessionEnd()
    const scope = await Effect.runPromise(Scope.make())
    await Effect.runPromise(Scope.provide(scope)(ending.watchSignals))
    const written: string[] = []
    const { write } = process.stderr
    process.stderr.write = ((chunk: string) => {
      written.push(chunk)
      return true
    }) as typeof process.stderr.write
    try {
      assert.equal(ending.beginQuitStep('step notice'), undefined, 'no step before a quit')
      const runtime = { dispose: () => Promise.resolve() }
      ending.parkPiDispose(runtime)
      void runtime.dispose()
      await Effect.runPromise(ending.requested)
      const step = ending.beginQuitStep('step notice')
      assert.ok(step !== undefined)
      assert.equal(step.proceed(), true)
      process.emit('SIGINT')
      assert.equal(step.proceed(), false)
      await Effect.runPromise(step.interrupted)
      step.end()
      process.emit('SIGTERM')
      assert.deepEqual(written, ['\nstep notice\n'])
      const held = ending.beginQuitStep('held notice')
      assert.ok(held !== undefined)
      held.hold.begin()
      process.emit('SIGINT')
      assert.deepEqual(written, ['\nstep notice\n'], 'a strip holds the notice back')
      held.hold.end()
      assert.deepEqual(written, ['\nstep notice\n', 'held notice\n'])
      held.end()
      assert.equal(ending.beginSweep('sweep notice'), undefined)
    } finally {
      process.stderr.write = write
      await Effect.runPromise(Scope.close(scope, Exit.void))
    }
  }
)

await claim(
  'the applier refuses .git paths, symlinks leaving the checkout, writes through symlinked directories, hard links and modes other than 0644 and 0755',
  async () => {
    const root = join(sandbox, 'applier')
    mkdirSync(join(root, 'inside'), { recursive: true })
    writeFileSync(join(root, 'linked.txt'), 'one')
    linkSync(join(root, 'linked.txt'), join(sandbox, 'elsewhere.txt'))
    symlinkSync(sandbox, join(root, 'escape'))
    const targets: Record<string, string> = {
      'out-link': '../../etc',
      'in-link': 'inside/file',
      'git-link': 'sub/../.Git/hooks',
    }
    const refused = refusals(
      root,
      [
        change('.git/config'),
        change('sub/.GIT/hooks/post-checkout'),
        change('module', '160000'),
        change('out-link', '120000'),
        change('in-link', '120000'),
        change('git-link', '120000'),
        change('escape/file.txt'),
        change('linked.txt'),
        change('inside/ok.txt'),
        change('run.sh', '100755'),
        change('gone.txt', '000000'),
      ],
      item => targets[item.path] ?? ''
    )
    assert.deepEqual(
      refused.map(reason => reason.split(':')[0]),
      [
        '.git/config',
        'sub/.GIT/hooks/post-checkout',
        'module',
        'out-link',
        'git-link',
        'escape/file.txt',
        'linked.txt',
      ]
    )
  }
)

await claim(
  'a return carrying a refused entry writes nothing: the branch, index and files keep their state',
  async () => {
    const { mac, orb } = newCheckout('refused')
    await startOrb(mac, orb, 'refused')
    symlinkSync('/etc/passwd', join(orb, 'passwd'))
    writeFileSync(join(orb, 'calc.py'), 'print(0)\n')
    git(orb, 'add', '-A')
    git(orb, 'commit', '-q', '-m', 'escaping link')
    const head = git(mac, 'rev-parse', 'HEAD')
    await assert.rejects(returnFrom(mac, orb, 'refused'), /a symlink leaving the checkout/)
    assert.equal(git(mac, 'rev-parse', 'HEAD'), head)
    assert.equal(readFileSync(join(mac, 'calc.py'), 'utf8'), 'print(1 + 1)\n')
    assert.ok(!existsSync(join(mac, 'passwd')))
  }
)

await claim(
  "the transfer's Git runs no hook, clean or smudge filter or merge driver configured on the Mac, even with a returned .gitattributes naming them",
  async () => {
    const { mac, orb } = newCheckout('inert')
    const marker = join(sandbox, 'inert-marker')
    const touch = `sh -c 'echo $0 >> ${marker}; cat'`
    git(mac, 'config', 'filter.marker.clean', touch)
    git(mac, 'config', 'filter.marker.smudge', touch)
    git(mac, 'config', 'filter.marker.required', 'true')
    git(mac, 'config', 'merge.marker.driver', `sh -c 'echo merge >> ${marker}; exit 1'`)
    writeFileSync(join(mac, '.git', 'info', 'attributes'), '*.md filter=marker merge=marker\n')
    for (const hook of ['reference-transaction', 'post-checkout', 'pre-push', 'post-merge']) {
      writeFileSync(join(mac, '.git', 'hooks', hook), `#!/bin/sh\necho ${hook} >> ${marker}\n`)
      chmodSync(join(mac, '.git', 'hooks', hook), 0o755)
    }
    writeFileSync(join(mac, 'notes.md'), 'first\nsecond\nthird\nlocal\n')
    await startOrb(mac, orb, 'inert')
    writeFileSync(join(orb, '.gitattributes'), '* filter=marker merge=marker\n')
    writeFileSync(join(orb, 'notes.md'), 'orb\nfirst\nsecond\nthird\nlocal\n')
    git(orb, 'add', '-A')
    git(orb, 'commit', '-q', '-m', 'orb attributes')
    writeFileSync(join(mac, 'notes.md'), 'first\nsecond\nthird\nlocal\nmore local\n')
    const outcome = await returnFrom(mac, orb, 'inert')
    assert.equal(
      outcome.kind,
      'returned',
      `${JSON.stringify(outcome)} ${existsSync(marker) ? readFileSync(marker, 'utf8') : 'no marker'}`
    )
    assert.equal(
      readFileSync(join(mac, 'notes.md'), 'utf8'),
      'orb\nfirst\nsecond\nthird\nlocal\nmore local\n',
      'the default three-way merge combined both edits'
    )
    assert.ok(!existsSync(marker), existsSync(marker) ? readFileSync(marker, 'utf8') : '')
  }
)

await claim(
  "Keystone's token is read from X-Subject-Token and orbit's URL is the public endpoint of catalog type orbit in the configured region",
  async () => {
    assert.equal(
      identityTokensUrl('http://192.0.2.1/identity/'),
      'http://192.0.2.1/identity/v3/auth/tokens'
    )
    assert.equal(
      identityTokensUrl('http://192.0.2.1:5000/v3'),
      'http://192.0.2.1:5000/v3/auth/tokens'
    )
    const body = JSON.stringify({
      token: {
        expires_at: '2026-10-27T22:00:00.000000Z',
        project: { id: 'p1', name: 'demo' },
        catalog: [
          {
            type: 'compute',
            endpoints: [{ interface: 'public', region: 'RegionOne', url: 'http://n' }],
          },
          {
            type: 'orbit',
            endpoints: [
              { interface: 'internal', region: 'RegionOne', url: 'http://internal/orbit' },
              { interface: 'public', region: 'RegionTwo', url: 'http://two/orbit' },
              { interface: 'public', region: 'RegionOne', url: 'http://one/orbit/' },
            ],
          },
        ],
      },
    })
    const token = await run(
      parseToken({ status: 201, headers: { 'x-subject-token': 'gAAAA-token' }, body }, 'RegionOne')
    )
    assert.equal(token.id, 'gAAAA-token')
    assert.equal(token.orbitUrl, 'http://one/orbit')
    assert.equal(token.expiresAt, Date.parse('2026-10-27T22:00:00Z'))
    await assert.rejects(
      run(parseToken({ status: 201, headers: {}, body }, 'RegionOne')),
      /X-Subject-Token/
    )
    await assert.rejects(
      run(parseToken({ status: 401, headers: {}, body: '{}' }, undefined)),
      /refused the token request \(401\)/
    )
  }
)

await claim(
  'the host classifies dev:orb tools as orb-remote and keeps refusing same-named tools from any other source',
  () => {
    for (const name of ['bash', 'read', 'write', 'edit', 'grep', 'find', 'ls'])
      assert.equal(toolEffect(tool(name, 'inline', '<inline:dev:orb>')), 'orb-remote', name)
    assert.equal(toolEffect(tool('read', 'inline', '<inline:dev:other>')), undefined)
    assert.equal(toolEffect(tool('bash', 'inline', '<inline:dev:orbit>')), undefined)
    assert.equal(toolEffect(tool('bash', 'npm', '<inline:dev:orb>')), undefined)
    assert.equal(toolEffect(tool('curl', 'inline', '<inline:dev:orb>')), undefined)
    assert.equal(toolEffect(tool('bash', 'sdk', '<sdk:bash>')), 'workspace-shell')
    assert.equal(toolEffect(tool('read', 'builtin', '<builtin:read>')), 'read')
  }
)

await claim(
  'the host and child gates share one orb predicate: read, grep, find and ls are reads, bash, write and edit are writes, and nothing else from dev:orb or another source is an orb tool',
  () => {
    const orb = (name: string) => tool(name, 'inline', '<inline:dev:orb>')
    for (const name of ['read', 'grep', 'find', 'ls'])
      assert.equal(orbToolAccess(orb(name)), 'read')
    for (const name of ['bash', 'write', 'edit']) assert.equal(orbToolAccess(orb(name)), 'write')
    assert.equal(orbToolAccess(orb('workspace')), undefined)
    assert.equal(orbToolAccess(tool('read', 'builtin', '<builtin:read>')), undefined)
    assert.equal(orbToolAccess(tool('bash', 'sdk', '<sdk:bash>')), undefined)
    assert.equal(orbToolAccess(undefined), undefined)
  }
)

await claim(
  'a read-only child gate admits dev:orb readers as reads through its controller and refuses dev:orb writers and same-named readers from any other source without asking it',
  async () => {
    const asked: ChildWorkspaceOperation[] = []
    const checkWorkspace: CheckChildWorkspace = operation =>
      Effect.sync(() => {
        asked.push(operation)
      })
    const checkout = join(sandbox, 'gate-checkout')
    const grant = {
      useId: randomUUID(),
      cwd: checkout,
      checkout,
      access: 'read',
    } as unknown as WorkspaceGrant
    const tools = [
      tool('read', 'inline', '<inline:dev:orb>'),
      tool('grep', 'inline', '<inline:dev:orb>'),
      tool('bash', 'inline', '<inline:dev:orb>'),
      tool('find', 'inline', '<inline:dev:orbit>'),
      tool('ls', 'npm', '<inline:dev:orb>'),
    ]
    const handlers = new Map<string, (event: unknown) => unknown>()
    await childWorkspaceExtension(
      grant,
      join(sandbox, 'gate-authority'),
      makeNativeWrites({ runPromise: Effect.runPromise, onError: () => undefined }),
      checkWorkspace
    )({
      on: (event: string, handler: (event: unknown) => unknown) => handlers.set(event, handler),
      getAllTools: () => tools,
    } as unknown as ExtensionAPI)
    const call = async (toolName: string) =>
      handlers.get('tool_call')?.({
        type: 'tool_call',
        toolCallId: toolName,
        toolName,
        input: { path: 'calc.py' },
      })
    assert.equal(await call('read'), undefined)
    assert.equal(await call('grep'), undefined)
    assert.deepEqual(asked, ['read', 'read'])
    for (const name of ['bash', 'find', 'ls'])
      assert.deepEqual(
        await call(name),
        { block: true, reason: 'This agent has read-only access' },
        name
      )
    assert.deepEqual(asked, ['read', 'read'], 'refused tools never reach the controller')
  }
)

await claim(
  'the lead, a read-only child and a writing child each learn from an orb section of the system prompt that their tools run on the orb',
  async () => {
    const { pi, importFromPi } = await loadInstalledPi()
    const prompts = await importFromPi<{
      normalizeBuildSystemPromptOptions: (
        input: BuildSystemPromptOptions
      ) => NormalizedBuildSystemPromptOptions
      buildSystemPrompt: (input: BuildSystemPromptOptions) => string
    }>('dist/core/system-prompt.js')
    const base = {
      pi,
      ssh: makeOrbSsh({
        user: 'ubuntu',
        host: '192.0.2.7',
        keyPath: '/k',
        knownHostsPath: '/kh',
        controlPath: '/mux',
      }),
      cwd: sandbox,
      homes: macHomes({ checkout: sandbox, skillPaths: [], artifacts: () => [] }),
      label: 'orb test (192.0.2.7)',
    }
    const promptOf = (extension: (api: ExtensionAPI) => void): string => {
      const handlers: ((event: unknown, context: unknown) => unknown)[] = []
      extension({
        on: (name: string, handler: (event: unknown, context: unknown) => unknown) => {
          if (name === 'before_agent_start') handlers.push(handler)
        },
        registerTool: () => undefined,
        registerCommand: () => undefined,
      } as unknown as ExtensionAPI)
      const options = prompts.normalizeBuildSystemPromptOptions({ cwd: sandbox })
      for (const handler of handlers) {
        const result = handler(
          {
            type: 'before_agent_start',
            get systemPrompt() {
              return prompts.buildSystemPrompt(options)
            },
            systemPromptOptions: options,
          },
          { cwd: sandbox }
        ) as { systemPrompt?: string } | undefined
        if (result?.systemPrompt !== undefined) options.forceSystemPrompt = result.systemPrompt
      }
      return prompts.buildSystemPrompt(options)
    }
    const lead = promptOf(
      createOrbExtension({
        ...base,
        status: () => '',
        describe: () => '',
        sync: () => Promise.resolve(''),
      })
    )
    assert.match(
      lead,
      /<orb>\nThe bash, read, write, edit, grep, find and ls tools run on orb test \(192\.0\.2\.7\) over SSH/
    )
    assert.match(lead, /Git state they show are the orb's/)
    assert.match(lead, /only when the user runs \/orb sync, which you cannot run/)
    const reader = promptOf(createOrbReaderExtension(base))
    assert.match(reader, /<orb>\nThe read, grep, find, ls and git_inspect tools read orb test/)
    assert.match(
      reader,
      /read_url is not available in orb mode; when a page must be read, report its URL to the agent that delegated you\./
    )
    assert.match(lead, /read_url is not available in orb mode, to you or to delegated agents/)
    const writer = promptOf(createOrbWriterExtension(base))
    assert.match(
      writer,
      /<orb>\nThe bash, read, write, edit, grep, find and ls tools run on orb test \(192\.0\.2\.7\), your own orb/
    )
    for (const prompt of [lead, writer]) {
      assert.match(
        prompt,
        /Network access depends on the deployment; dev does not enforce egress isolation\./
      )
      assert.match(prompt, /The orb has no interactive terminal\./)
      assert.match(prompt, /to read a public page, fetch it with bash on the orb\./)
      assert.doesNotMatch(prompt, /The orb has no Internet access/)
    }
  }
)

await claim(
  "a read-only child's remote git_inspect runs over the pinned SSH options, with Git's isolation variables and every argument quoted for the orb's shell",
  () => {
    const repo = join(sandbox, "it's a repo")
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'a $(touch pwned).txt'), 'x\n')
    const reader = openOrbReader({
      pi: {} as PiApi,
      reader: {
        label: 'orb test (192.0.2.7)',
        user: 'ubuntu',
        host: '192.0.2.7',
        keyPath: '/k',
        knownHostsPath: '/kh',
        controlPath: '/mux',
      },
      cwd: repo,
      checkout: repo,
      skillPaths: [],
      artifacts: [],
    })
    const command = reader.git(['--no-pager', '-C', repo, 'status', '--short'], {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    })
    assert.equal(command.file, 'ssh')
    assert.deepEqual(
      command.args.slice(0, -2),
      sshOptions({
        user: 'ubuntu',
        host: '192.0.2.7',
        keyPath: '/k',
        knownHostsPath: '/kh',
        controlPath: '/mux',
      })
    )
    assert.equal(command.args.at(-2), 'ubuntu@192.0.2.7')
    assert.equal(command.env.SSH_AUTH_SOCK, undefined)
    const script = command.args.at(-1) ?? ''
    assert.match(script, /^'env' 'GIT_CONFIG_GLOBAL=\/dev\/null' 'GIT_TERMINAL_PROMPT=0' 'git' /)
    const output = execFileSync('/bin/bash', ['-c', script], { cwd: sandbox, encoding: 'utf8' })
    assert.equal(output, '?? "a $(touch pwned).txt"\n')
    assert.ok(!existsSync(join(sandbox, 'pwned')) && !existsSync(join(repo, 'pwned')))
  }
)

await claim(
  "only Pi's spill files, skill files outside the checkout and the task artifact directory stay on the Mac; writes stay there only for the artifact directory",
  () => {
    const checkout = join(sandbox, 'homes-checkout')
    const skills = join(sandbox, 'homes-skills')
    const artifacts = join(sandbox, 'homes-artifacts')
    const homes = macHomes({
      checkout,
      skillPaths: [skills, join(checkout, '.agents', 'skills')],
      artifacts: () => [artifacts],
    })
    const temporary = tmpdir()
    assert.ok(homes.read(join(temporary, 'pi-bash-0123456789abcdef.log')))
    assert.ok(homes.read(join(realpathSync(temporary), 'pi-codemode-0123456789abcdef.txt')))
    assert.ok(!homes.read(join(temporary, 'notes.txt')), 'a plain temporary file goes to the orb')
    assert.ok(!homes.read(join(temporary, 'nested', 'pi-bash-0123456789abcdef.log')))
    assert.ok(homes.read(join(skills, 'tool', 'SKILL.md')))
    assert.ok(!homes.read(join(checkout, '.agents', 'skills', 'local', 'SKILL.md')))
    assert.ok(!homes.read(join(checkout, 'calc.py')))
    assert.ok(homes.read(join(artifacts, 'report.md')) && homes.write(join(artifacts, 'report.md')))
    assert.ok(!homes.write(join(skills, 'tool', 'SKILL.md')))
    assert.ok(!homes.write(join(temporary, 'pi-bash-0123456789abcdef.log')))
  }
)

await claim(
  'every SSH invocation pins host keys and forwards nothing; only the control master is a master',
  () => {
    const target = {
      user: 'ubuntu',
      host: '192.0.2.7',
      keyPath: '/k',
      knownHostsPath: '/kh',
      controlPath: '/mux',
    }
    for (const options of [sshOptions(target), masterOptions(target)]) {
      const settings = options.join(' ')
      for (const required of [
        '-F /dev/null',
        'StrictHostKeyChecking=yes',
        'UserKnownHostsFile=/kh',
        'GlobalKnownHostsFile=/dev/null',
        'IdentityAgent=none',
        'ForwardAgent=no',
        'ClearAllForwardings=yes',
      ])
        assert.ok(settings.includes(required), `${required} in ${settings}`)
    }
    assert.ok(sshOptions(target).includes('ControlMaster=no'))
    assert.ok(!sshOptions(target).includes('ControlMaster=yes'))
    assert.ok(masterOptions(target).includes('ControlMaster=yes'))
    assert.ok(!masterOptions(target).includes('ControlMaster=no'))
  }
)

await claim(
  'every admitted return reports its completion, also when the start report or the return itself fails, so no orb-return use stays open',
  async () => {
    const within = { useId: 'presence' } as unknown as WorkspaceGrant
    const scenario = async (startFails: boolean, writeFails: boolean) => {
      const facts: string[] = []
      const attachment = {
        authorize: () =>
          Effect.succeed({
            kind: 'ready',
            grant: { useId: 'return' } as unknown as WorkspaceGrant,
          }),
        reportExecution: (_grant: WorkspaceGrant, fact: { readonly kind: string }) =>
          Effect.suspend(() => {
            facts.push(fact.kind)
            return startFails && fact.kind === 'operation-started'
              ? Effect.fail(orbFailure('report refused'))
              : Effect.succeed({})
          }),
      } as unknown as WorkspaceAttachment
      const write = Effect.suspend(() => {
        facts.push('write')
        return writeFails ? Effect.fail(orbFailure('git failed')) : Effect.succeed('done')
      })
      const outcome = await Effect.runPromiseExit(
        withReturnAdmission(attachment, within, '/checkout', write, () => undefined)
      )
      return { facts, ok: outcome._tag === 'Success' }
    }
    assert.deepEqual(await scenario(false, false), {
      facts: ['operation-started', 'write', 'operation-completed'],
      ok: true,
    })
    assert.deepEqual(await scenario(true, false), {
      facts: ['operation-started', 'operation-completed'],
      ok: false,
    })
    assert.deepEqual(await scenario(false, true), {
      facts: ['operation-started', 'write', 'operation-completed'],
      ok: false,
    })
  }
)

await claim(
  'the orb record exists in phase requested, with its private key, before the orbit request is sent',
  async () => {
    const { mac } = newCheckout('record')
    const dataHome = orbDataHome('record-data')
    const grant = { useId: 'presence-use' } as unknown as WorkspaceGrant
    const attachment = {
      binding: { taskId: undefined },
      authorize: () => Effect.succeed({ kind: 'ready', grant }),
      withdrawOrbPresence: () => Effect.succeed({ outcome: 'settled', reason: 'withdrawn' }),
      sweeps: Stream.empty,
    } as unknown as WorkspaceAttachment
    let observed: unknown
    const keystone: Keystone = {
      authUrl: 'http://192.0.2.1/identity',
      token: Effect.succeed({
        id: 'token',
        expiresAt: undefined,
        orbitUrl: 'http://192.0.2.1/orbit',
        project: { id: 'p1', name: 'demo' },
      }),
      invalidate: Effect.void,
    }
    const unused = Effect.die('the check sends only the creation request')
    const orbit: Orbit = {
      url: Effect.succeed('http://192.0.2.1/orbit'),
      create: () =>
        Effect.suspend(() => {
          const [id] = readdirSync(join(dataHome, 'orbs'))
          const directory = join(dataHome, 'orbs', id ?? '')
          const record = JSON.parse(readFileSync(join(directory, 'record.json'), 'utf8')) as {
            phase: unknown
            orbId: unknown
            presenceUseId: unknown
          }
          observed = {
            phase: record.phase,
            orbId: record.orbId,
            presence: record.presenceUseId,
            key: lstatSync(join(directory, 'key')).mode & 0o777,
            pub: readFileSync(join(directory, 'key.pub'), 'utf8').startsWith('ssh-ed25519 '),
            lock: readFileSync(join(directory, 'owner.lock'), 'utf8'),
          }
          return Effect.fail(orbFailure('the check stops before orbit'))
        }),
      get: () => unused,
      remove: () => unused,
      list: unused,
    }
    const lines: string[] = []
    let authenticated: unknown
    const environment = process.env
    const touched: string[] = []
    const watch = (key: string | symbol): void => {
      if (typeof key === 'string' && key.startsWith('OS_')) touched.push(key)
    }
    process.env = new Proxy(
      Object.fromEntries(Object.entries(environment).filter(([name]) => !name.startsWith('OS_'))),
      {
        get: (target, key, receiver): unknown => {
          watch(key)
          return Reflect.get(target, key, receiver)
        },
        has: (target, key) => {
          watch(key)
          return Reflect.has(target, key)
        },
        getOwnPropertyDescriptor: (target, key) => {
          watch(key)
          return Reflect.getOwnPropertyDescriptor(target, key)
        },
      }
    )
    await assert.rejects(
      run(
        openOrbSession(
          {
            pi: {} as PiApi,
            dataHome,
            print: line => lines.push(line),
            cloud: credentials => {
              authenticated = credentials
              return { keystone, orbit }
            },
          },
          {
            attachment,
            lifecycle: lifecycle.effect,
            cwd: mac,
            skillPaths: [],
            conversation: join(dataHome, 'session.jsonl'),
          }
        )
      ),
      /the check stops before orbit/
    )
    assert.deepEqual(observed, {
      phase: 'requested',
      orbId: undefined,
      presence: 'presence-use',
      key: 0o600,
      pub: true,
      lock: 'dev-lock\n',
    })
    assert.deepEqual(
      readdirSync(join(dataHome, 'orbs')),
      [],
      'a launch that created no orb leaves no record'
    )
    process.env = environment
    assert.deepEqual(
      authenticated,
      CREDENTIALS,
      'the session authenticates with the data home file'
    )
    assert.deepEqual(touched, [], 'the session reads no OS_* variable')
  }
)

const KEYSTONE = {
  authUrl: 'http://192.0.2.1/identity',
  projectId: 'p1',
  projectName: 'demo',
} as const

const recordFields = (checkout: string, presenceUseId?: string) => ({
  keystone: KEYSTONE,
  checkout,
  branch: 'main',
  orbPath: checkout,
  ...(presenceUseId === undefined ? {} : { presenceUseId }),
  conversation: join(checkout, 'session.jsonl'),
})

const exited = (child: ChildProcess): Promise<NodeJS.Signals | null> =>
  new Promise(resolveExit => {
    child.once('exit', (_code, signal) => resolveExit(signal))
  })

await claim(
  "a record lock held by a live dev --orb process blocks recovery, and the lock of an owner that died is taken with the record's fields intact",
  async () => {
    const dataHome = join(sandbox, 'lock-data')
    mkdirSync(dataHome, { mode: 0o700 })
    const checkout = join(sandbox, 'lock-checkout')
    const owner = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          import * as NodeServices from '@effect/platform-node/NodeServices'
          import * as Effect from 'effect/Effect'
          import { createRecord } from ${JSON.stringify(new URL('../../src/orb/registry.ts', import.meta.url).href)}
          const record = await Effect.runPromise(Effect.provide(createRecord(${JSON.stringify(dataHome)}, ${JSON.stringify(recordFields(checkout, 'presence-use'))}), NodeServices.layer))
          process.stdout.write(record.directory + '\\n')
          setInterval(() => {}, 1000)
        `,
      ],
      { cwd: new URL('../..', import.meta.url), stdio: ['ignore', 'pipe', 'inherit'] }
    )
    const directory = await new Promise<string>((resolveLine, rejectLine) => {
      let text = ''
      owner.stdout.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8')
        if (text.includes('\n')) resolveLine(text.trim())
      })
      owner.once('exit', code => rejectLine(new Error(`the owner exited with ${code}`)))
    })
    try {
      assert.deepEqual(await run(claimRecord(directory)), { kind: 'owned' })
      assert.deepEqual(
        await run(claimRecord(directory)),
        { kind: 'owned' },
        'a refused claim leaves the lock to its owner'
      )
    } finally {
      owner.kill('SIGKILL')
    }
    assert.equal(await exited(owner), 'SIGKILL')
    const claimed = await run(claimRecord(directory))
    assert.equal(claimed.kind, 'claimed')
    if (claimed.kind !== 'claimed') return
    const current = claimed.record.current()
    assert.ok(!isSpare(current))
    assert.equal(current.presenceUseId, 'presence-use')
    assert.equal(current.phase, 'requested')
    assert.deepEqual(
      await run(claimRecord(directory)),
      { kind: 'owned' },
      'the recovering process is now the only writer of the record'
    )
    await run(claimed.record.release)
    assert.equal((await run(claimRecord(directory))).kind, 'claimed')
  }
)

await claim(
  "recovery settles a crashed dev --orb session's presence so the next writer keeps the same checkout, keeps it when the session was returning, and touches no live or already settled use",
  async () => {
    const root = join(sandbox, 'settle-authority')
    const settling = await openLifecycle({ root })
    let conversations = 0
    const conversation = () => {
      conversations += 1
      const dataHome = join(sandbox, `settle-data-${conversations}`)
      mkdirSync(dataHome, { recursive: true })
      const sessionFile = join(dataHome, 'session.jsonl')
      writeFileSync(sessionFile, '{}\n', { mode: 0o600 })
      return { sessionId: `settle-${conversations}`, sessionFile, dataHome }
    }
    const crashWriter = (
      session: ReturnType<typeof conversation>,
      checkout: string
    ): { readonly writer: WorkspaceGrant; readonly reader: WorkspaceGrant } => {
      const crashed = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
            import { openLifecycle } from ${JSON.stringify(new URL('../workspace/workspace-test-lifecycle.ts', import.meta.url).href)}
            const lifecycle = await openLifecycle({ root: ${JSON.stringify(root)} })
            const attachment = await lifecycle.attach({ conversation: ${JSON.stringify(session)}, cwd: ${JSON.stringify(checkout)} })
            const writer = await attachment.authorize({ kind: 'write', cwd: ${JSON.stringify(checkout)} })
            const reader = await attachment.authorize({ kind: 'read', cwd: ${JSON.stringify(checkout)} })
            process.stdout.write(JSON.stringify({ writer: writer.grant, reader: reader.grant }))
            process.kill(process.pid, 'SIGKILL')
          `,
        ],
        { cwd: new URL('../..', import.meta.url), encoding: 'utf8' }
      )
      assert.equal(crashed.signal, 'SIGKILL', crashed.stderr)
      return JSON.parse(crashed.stdout) as { writer: WorkspaceGrant; reader: WorkspaceGrant }
    }
    const { mac } = newCheckout('settle')
    const { writer: dead, reader } = crashWriter(conversation(), mac)
    const lines: string[] = []
    const settle = (phase: OrbRecord['phase'], checkout: string, useId: string) =>
      run(
        settlePresence(
          { lifecycle: settling.effect, print: line => lines.push(line) },
          {
            ...recordFields(checkout, useId),
            id: RECORD,
            phase,
            baseRef: `refs/dev/orb/${RECORD}/base`,
            createdAt: '2026-10-28T10:00:00.000Z',
            updatedAt: '2026-10-28T10:00:00.000Z',
          }
        )
      )
    const [blocked] = await settling.inspect({ cwd: mac })
    assert.equal(blocked?.outcome, 'blocked')
    assert.equal(blocked.reservationId, dead.reservationId, 'the dead task still reserves it')

    const { mac: other } = newCheckout('settle-other')
    assert.equal(
      (await run(settling.effect.settleOrbPresence({ cwd: other, useId: dead.useId }))).outcome,
      'absent',
      "another checkout's settlement cannot reach this use"
    )
    await assert.rejects(
      run(settling.effect.settleOrbPresence({ cwd: mac, useId: reader.useId })),
      /not the writer presence/,
      'only the writer presence of a session is settled'
    )

    await settle('returning', mac, dead.useId)
    assert.match(lines.join('\n'), new RegExp(`dev workspace release ${dead.taskId}`))
    const [kept] = await settling.inspect({ cwd: mac })
    assert.deepEqual(
      kept?.uses.map(use => use.id).toSorted(),
      [dead.useId, reader.useId].toSorted(),
      'a returning session keeps its uses'
    )

    lines.length = 0
    await settle('active', mac, dead.useId)
    assert.match(lines.join('\n'), /no longer keeps checkout .*; files and commits are unchanged/)
    const [settled] = await settling.inspect({ cwd: mac })
    assert.deepEqual(settled?.uses, [])
    assert.equal(settled.reservationId, undefined)
    const [receipt] = await settling.inspect({ taskId: dead.taskId })
    assert.equal(receipt?.outcome, 'released')
    assert.match(receipt.reason, /^By the orb recovery at dev --orb startup: /)
    const next = await settling.attach({ conversation: conversation(), cwd: mac })
    const written = await next.authorize({ kind: 'write', cwd: mac })
    assert.equal(written.kind, 'ready', 'the next writer is not isolated')
    if (written.kind === 'ready') assert.equal(written.grant.checkout, mac)

    lines.length = 0
    await settle('active', mac, dead.useId)
    assert.deepEqual(lines, [], 'settling again changes nothing')
    if (written.kind === 'ready') {
      await assert.rejects(
        run(settling.effect.settleOrbPresence({ cwd: mac, useId: written.grant.useId })),
        /still running/,
        "a live session's presence is never settled"
      )
      await next.close()
      const [closed] = await settling.inspect({ cwd: mac })
      assert.equal(closed?.reservationId, written.grant.reservationId)
      assert.deepEqual(
        await run(settling.effect.settleOrbPresence({ cwd: mac, useId: written.grant.useId })),
        {
          outcome: 'absent',
          reason: `Use ${written.grant.useId} is settled or no longer recorded; nothing changed.`,
        },
        'a session that quit settled its own presence'
      )
      const [after] = await settling.inspect({ cwd: mac })
      assert.equal(
        after?.reservationId,
        written.grant.reservationId,
        'the reservation its quit kept stays'
      )
    }

    const { mac: resumed } = newCheckout('settle-resumed')
    const session = conversation()
    const earlier = await settling.attach({ conversation: session, cwd: resumed })
    const before = await earlier.authorize({ kind: 'write', cwd: resumed })
    assert.equal(before.kind, 'ready')
    await earlier.close()
    const { writer: continued } = crashWriter(session, resumed)
    assert.equal(continued.taskId, before.grant.taskId, 'the continued conversation keeps its task')
    lines.length = 0
    await settle('active', resumed, continued.useId)
    assert.doesNotMatch(lines.join('\n'), /no longer keeps checkout/)
    const [retained] = await settling.inspect({ cwd: resumed })
    assert.deepEqual(
      retained?.uses.map(use => [use.id, use.stage]),
      [[before.grant.useId, 'quiescent']],
      "the crashed session's uses are gone and the earlier session's settled use keeps the task's claim"
    )
    assert.equal(
      retained.reservationId,
      before.grant.reservationId,
      'a reservation the task held before the crashed session stays'
    )
    await settling.close()
  }
)

await claim(
  'a failed dev --orb start withdraws its unused writer presence, so the next launch writes the same checkout; it refuses another grant or a used presence and keeps a reservation the task held before',
  async () => {
    const withdrawing = await openLifecycle({ root: join(sandbox, 'withdraw-authority') })
    let conversations = 0
    const conversation = () => {
      conversations += 1
      const dataHome = join(sandbox, `withdraw-data-${conversations}`)
      mkdirSync(dataHome, { recursive: true })
      const sessionFile = join(dataHome, 'session.jsonl')
      writeFileSync(sessionFile, '{}\n', { mode: 0o600 })
      return { sessionId: `withdraw-${conversations}`, sessionFile, dataHome }
    }
    const admitted = async (
      attachment: Awaited<ReturnType<typeof withdrawing.attach>>,
      kind: 'write' | 'read',
      cwd: string
    ) => {
      const authorized = await attachment.authorize({ kind, cwd })
      assert.equal(authorized.kind, 'ready')
      if (authorized.kind !== 'ready') throw new Error(`the ${kind} was not admitted`)
      return authorized.grant
    }

    const { mac } = newCheckout('withdraw')
    const failed = await withdrawing.attach({ conversation: conversation(), cwd: mac })
    const presence = await admitted(failed, 'write', mac)
    const withdrawn = await run(failed.effect.withdrawOrbPresence(presence))
    assert.match(
      withdrawn.reason,
      /of the failed dev --orb start were deleted and task .* no longer keeps checkout/
    )
    await failed.close()
    const [free] = await withdrawing.inspect({ cwd: mac })
    assert.equal(free?.reservationId, undefined, 'the failed start leaves no reservation')
    assert.deepEqual(
      free.uses.filter(use => use.access === 'write'),
      [],
      'nor a writer use'
    )
    const [receipt] = await withdrawing.inspect({ taskId: presence.taskId })
    assert.match(receipt?.reason ?? '', /^By the failed dev --orb start that kept it: /)
    const next = await withdrawing.attach({ conversation: conversation(), cwd: mac })
    const relaunched = await admitted(next, 'write', mac)
    assert.equal(relaunched.checkout, mac, 'the next launch is not isolated')
    await assert.rejects(
      run(next.effect.withdrawOrbPresence(await admitted(next, 'read', mac))),
      /not the writer presence/,
      'only the writer presence is withdrawn'
    )
    await next.authorize({ kind: 'orb-return', within: relaunched, cwd: mac })
    await assert.rejects(
      run(next.effect.withdrawOrbPresence(relaunched)),
      /already used/,
      'a presence that admitted a return stays for the quit sweep'
    )
    await next.close()

    const { mac: resumed } = newCheckout('withdraw-resumed')
    const session = conversation()
    const earlier = await withdrawing.attach({ conversation: session, cwd: resumed })
    const before = await admitted(earlier, 'write', resumed)
    await earlier.close()
    const continued = await withdrawing.attach({ conversation: session, cwd: resumed })
    const again = await admitted(continued, 'write', resumed)
    assert.equal(again.taskId, before.taskId, 'the continued conversation keeps its task')
    assert.doesNotMatch(
      (await run(continued.effect.withdrawOrbPresence(again))).reason,
      /no longer keeps checkout/
    )
    await continued.close()
    const [retained] = await withdrawing.inspect({ cwd: resumed })
    assert.equal(
      retained?.reservationId,
      before.reservationId,
      'a reservation the task held before the failed start stays'
    )
    await withdrawing.close()
  }
)

const orbView = (id: string, created: string, status: OrbView['status'] = 'ACTIVE'): OrbView => ({
  id,
  status,
  ssh_host: null,
  ssh_user: null,
  ssh_host_keys: null,
  fault: null,
  created_at: created,
})

await claim(
  'unregistered orbs are those of the project created since the earliest unanswered request, read as UTC, allowing one minute of clock skew, and named by no record; an unreadable creation time excludes an orb',
  () => {
    const found = unregisteredOrbs(
      [
        orbView('after', '2026-10-28T10:00:30'),
        orbView('skew', '2026-10-28T09:59:30'),
        orbView('before', '2026-10-28T09:58:00'),
        orbView('local-hour', '2026-10-28T09:30:00'),
        orbView('registered', '2026-10-28T10:01:00'),
        orbView('deleting', '2026-10-28T10:01:00', 'DELETING'),
        orbView('deleted', '2026-10-28T10:01:00', 'DELETED'),
        orbView('error', '2026-10-28T10:02:00+00:00', 'ERROR'),
        orbView('undated', 'soon'),
      ],
      new Set(['registered']),
      '2026-10-28T10:00:00.000Z'
    )
    assert.deepEqual(
      found.map(orb => orb.id),
      ['after', 'skew', 'error']
    )
  }
)

const startScenario = async (
  name: string,
  orbit: Orbit,
  control: {
    readonly drive?: (fiber: Fiber.Fiber<unknown, unknown>) => Effect.Effect<void>
    readonly secondInterrupt?: Effect.Effect<void>
    readonly seed?: (dataHome: string) => Promise<void>
  } = {}
) => {
  const { mac } = newCheckout(`start-${name}`)
  const dataHome = orbDataHome(`start-${name}-data`)
  await control.seed?.(dataHome)
  const withdrawn: string[] = []
  const attachment = {
    binding: { taskId: undefined },
    authorize: () =>
      Effect.succeed({
        kind: 'ready',
        grant: { useId: 'presence-use' } as unknown as WorkspaceGrant,
      }),
    withdrawOrbPresence: (grant: WorkspaceGrant) =>
      Effect.sync(() => {
        withdrawn.push(grant.useId)
        return { outcome: 'settled', reason: 'withdrawn' } as const
      }),
    sweeps: Stream.empty,
  } as unknown as WorkspaceAttachment
  const keystone: Keystone = {
    authUrl: 'http://192.0.2.1/identity',
    token: Effect.succeed({
      id: 'token',
      expiresAt: undefined,
      orbitUrl: 'http://192.0.2.1/orbit',
      project: { id: 'p1', name: 'demo' },
    }),
    invalidate: Effect.void,
  }
  const lines: string[] = []
  const opening = openOrbSession(
    {
      pi: {} as PiApi,
      dataHome,
      print: line => lines.push(line),
      cloud: () => ({ keystone, orbit }),
      ...(control.secondInterrupt === undefined
        ? {}
        : { secondInterrupt: control.secondInterrupt }),
    },
    {
      attachment,
      lifecycle: lifecycle.effect,
      cwd: mac,
      skillPaths: [],
      conversation: join(dataHome, 'session.jsonl'),
    }
  ).pipe(Effect.provide(NodeServices.layer))
  const { drive } = control
  const exit = await Effect.runPromise(
    drive === undefined
      ? Effect.exit(opening)
      : Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(opening)
          yield* drive(fiber)
          return yield* Fiber.await(fiber)
        })
  )
  return {
    exit,
    error: Exit.isFailure(exit) ? errorText(Cause.squash(exit.cause)) : undefined,
    interrupted: Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
    records: readdirSync(join(dataHome, 'orbs')).map(id => join(dataHome, 'orbs', id)),
    text: lines.join('\n'),
    withdrawn,
  }
}

const fakeOrbit = (input: {
  readonly create: Effect.Effect<OrbView, OrbError>
  readonly states?: readonly OrbView['status'][]
  readonly afterDelete?: OrbView['status']
  readonly list?: readonly OrbView[]
}) => {
  const removed: string[] = []
  const states = [...(input.states ?? [])]
  const polled = Deferred.makeUnsafe<void>()
  const deleteSent = Deferred.makeUnsafe<void>()
  const orbit: Orbit = {
    url: Effect.succeed('http://192.0.2.1/orbit'),
    create: () => input.create,
    get: id =>
      Effect.sync(() => {
        const status = removed.includes(id)
          ? (input.afterDelete ?? 'DELETED')
          : (states.shift() ?? 'BUILDING')
        if (status === 'BUILDING') Deferred.doneUnsafe(polled, Effect.void)
        return {
          ...orbView(id, '2026-10-28T10:00:00', status),
          fault: status === 'ERROR' ? 'No valid host was found' : null,
        }
      }),
    remove: id =>
      Effect.sync(() => {
        removed.push(id)
        Deferred.doneUnsafe(deleteSent, Effect.void)
        return orbView(id, '2026-10-28T10:00:00', 'DELETING')
      }),
    list: Effect.succeed(input.list ?? []),
  }
  return {
    orbit,
    removed,
    building: Deferred.await(polled),
    deleteSent: Deferred.await(deleteSent),
  }
}

const createdOrb = (status: OrbView['status'] = 'RESERVING') =>
  Effect.succeed(orbView('orb-started', '2026-10-28T10:00:00', status))

await claim(
  "a refused creation ends the launch naming orbit's answer and leaves no record; a 409 also lists the project's active orbs and the delete command",
  async () => {
    for (const status of [401, 403, 502, 503]) {
      const { orbit, removed } = fakeOrbit({
        create: Effect.fail(
          orbFailure(
            `orbit answered POST /v1/orbs with ${status}: refused ${status}`,
            undefined,
            status
          )
        ),
      })
      const started = await startScenario(`refused-${status}`, orbit)
      assert.match(started.error ?? '', new RegExp(`with ${status}: refused ${status}`))
      assert.deepEqual(started.records, [], `${status} leaves no record`)
      assert.deepEqual(removed, [], 'no orb was created, so none is deleted')
      assert.deepEqual(started.withdrawn, ['presence-use'], `${status} frees the checkout`)
    }
    const { orbit } = fakeOrbit({
      create: Effect.fail(
        orbFailure('orbit answered POST /v1/orbs with 409: no free lease', undefined, 409)
      ),
      list: [
        orbView('orb-lead-0000', '2026-10-28T09:00:00', 'ACTIVE'),
        orbView('orb-child-000', '2026-10-28T09:10:00', 'BUILDING'),
        orbView('orb-leaving-0', '2026-10-28T09:20:00', 'DELETING'),
      ],
    })
    const full = await startScenario('refused-409', orbit)
    const message = full.error ?? ''
    assert.match(
      message,
      /no capacity for another orb: orbit answered POST \/v1\/orbs with 409: no free lease/
    )
    assert.match(
      message,
      /Project demo has 2 active orb\(s\):\n  orb-lead-0000 ACTIVE since .*\n  orb-child-000 BUILDING since /
    )
    assert.doesNotMatch(message, /orb-leaving-0/, 'an orb being deleted is not active')
    assert.ok(message.includes(`Delete one with: dev --data-home '`), message)
    assert.ok(message.endsWith(`' orb delete <orb-id>`), message)
    assert.deepEqual(full.records, [])
  }
)

const minutesAgo = (minutes: number): string =>
  new Date(Date.now() - minutes * 60_000).toISOString().slice(0, 19)

const spareLaunch = async (name: string, spareStatus: OrbView['status'], spareAge: number) => {
  const removed: string[] = []
  let created = 0
  const answers: Record<string, OrbView> = {
    'orb-spare': orbView('orb-spare', minutesAgo(spareAge), spareStatus),
    'orb-started': orbView('orb-started', minutesAgo(0), 'ERROR'),
  }
  const orbit: Orbit = {
    url: Effect.succeed('http://192.0.2.1/orbit'),
    create: () =>
      Effect.sync(() => {
        created += 1
        return orbView('orb-started', minutesAgo(0), 'RESERVING')
      }),
    get: id =>
      Effect.sync(() => {
        const answer = answers[id] ?? orbView(id, minutesAgo(0), 'DELETED')
        return removed.includes(id)
          ? { ...answer, status: 'DELETED' as const }
          : { ...answer, fault: answer.status === 'ERROR' ? 'No valid host was found' : null }
      }),
    remove: id =>
      Effect.sync(() => {
        removed.push(id)
        return orbView(id, minutesAgo(0), 'DELETING')
      }),
    list: Effect.succeed([]),
  }
  const started = await startScenario(name, orbit, {
    seed: async dataHome => {
      const spare = await run(
        createRecord(dataHome, {
          keystone: KEYSTONE,
          spare: {
            size: { vcpus: 2, memory_mb: 2048, disk_gb: 10 },
            sshAllowedCidr: '192.0.2.1/32',
          },
        })
      )
      await run(spare.update({ phase: 'created', orbId: 'orb-spare' }))
      await run(spare.release)
    },
  })
  return { ...started, removed, created }
}

await claim(
  'a launch takes a valid spare instead of requesting an orb, naming its status and age, and a failed start deletes it like the orb it would have created',
  async () => {
    const started = await spareLaunch('spare-taken', 'ACTIVE', 3)
    assert.equal(started.created, 0, 'no creation request')
    assert.match(started.text, /orb: taking the spare orb orb-spar \(ACTIVE, created 3 min ago\)/)
    assert.match(started.error ?? '', /orb orb-spar is ACTIVE without an SSH address/)
    assert.deepEqual(started.removed, ['orb-spare'])
    assert.match(started.text, /Deleting orb orb-spar after the failed start/)
    assert.deepEqual(started.records, [])
    assert.deepEqual(started.withdrawn, ['presence-use'])
  }
)

await claim(
  'a launch deletes an expired spare and awaits DELETED before requesting its own orb',
  async () => {
    const started = await spareLaunch('spare-expired', 'ACTIVE', 150)
    assert.match(
      started.text,
      /orb: deleting the spare orb orb-spar: it was created 150 minutes ago/
    )
    assert.equal(started.created, 1)
    assert.deepEqual(started.removed, ['orb-spare', 'orb-started'])
    const { text } = started
    assert.ok(
      text.indexOf('orb orb-spar deleted') < text.indexOf('requesting an orb'),
      'the spare is DELETED before the creation request'
    )
    assert.deepEqual(started.records, [])
  }
)

await claim(
  "an orb that reaches ERROR is deleted, orbit's fault is named, and its record is removed once orbit reports DELETED",
  async () => {
    const { orbit, removed } = fakeOrbit({ create: createdOrb(), states: ['ERROR'] })
    const started = await startScenario('error', orbit)
    assert.match(started.error ?? '', /orb orb-star reached ERROR: No valid host was found/)
    assert.deepEqual(removed, ['orb-started'])
    assert.match(started.text, /Deleting orb orb-star after the failed start/)
    assert.match(started.text, /orb orb-star deleted/)
    assert.deepEqual(started.records, [])
    assert.deepEqual(started.withdrawn, ['presence-use'])
  }
)

await claim(
  'an interrupt while the creation request is in flight waits for its answer, then deletes the orb it created and removes the record once orbit reports DELETED',
  async () => {
    const requested = Deferred.makeUnsafe<void>()
    const answer = Deferred.makeUnsafe<void>()
    const { orbit, removed } = fakeOrbit({
      create: Deferred.succeed(requested, undefined).pipe(
        Effect.andThen(Deferred.await(answer)),
        Effect.andThen(createdOrb())
      ),
    })
    const started = await startScenario('interrupt-request', orbit, {
      drive: fiber =>
        Effect.gen(function* () {
          yield* Deferred.await(requested)
          fiber.interruptUnsafe()
          yield* Deferred.succeed(answer, undefined)
        }),
    })
    assert.equal(started.interrupted, true, started.error ?? 'not interrupted')
    assert.deepEqual(removed, ['orb-started'], 'the orb the request created is deleted')
    assert.match(started.text, /Deleting orb orb-star after the interrupted start/)
    assert.deepEqual(started.records, [])
    assert.deepEqual(started.withdrawn, ['presence-use'])
  }
)

await claim(
  'an interrupt during BUILDING deletes the orb; a second interrupt stops waiting for DELETED and keeps the record, unlocked, for the next recovery',
  async () => {
    const building = fakeOrbit({ create: createdOrb('BUILDING'), states: ['BUILDING'] })
    const cancelled = await startScenario('interrupt-building', building.orbit, {
      drive: fiber => Effect.andThen(building.building, Effect.forkChild(Fiber.interrupt(fiber))),
    })
    assert.equal(cancelled.interrupted, true, cancelled.error ?? 'not interrupted')
    assert.deepEqual(building.removed, ['orb-started'])
    assert.deepEqual(cancelled.records, [])
    assert.deepEqual(
      cancelled.withdrawn,
      ['presence-use'],
      'the interrupted start frees the checkout'
    )

    const second = Deferred.makeUnsafe<void>()
    const stuck = fakeOrbit({
      create: createdOrb('BUILDING'),
      states: ['BUILDING'],
      afterDelete: 'DELETING',
    })
    const kept = await startScenario('interrupt-twice', stuck.orbit, {
      secondInterrupt: Deferred.await(second),
      drive: fiber =>
        Effect.gen(function* () {
          yield* stuck.building
          yield* Effect.forkChild(Fiber.interrupt(fiber))
          yield* stuck.deleteSent
          yield* Deferred.succeed(second, undefined)
        }),
    })
    assert.equal(kept.interrupted, true, kept.error ?? 'not interrupted')
    assert.deepEqual(stuck.removed, ['orb-started'], 'DELETE was sent before the wait stopped')
    assert.equal(kept.records.length, 1, 'the record stays for the recovery sweep')
    assert.deepEqual(
      kept.withdrawn,
      ['presence-use'],
      'the orb holds no work, so the checkout is freed'
    )
    const [directory = ''] = kept.records
    const record = JSON.parse(readFileSync(join(directory, 'record.json'), 'utf8')) as {
      phase: unknown
      orbId: unknown
    }
    assert.deepEqual([record.phase, record.orbId], ['deleting', 'orb-started'])
    assert.match(kept.text, /the wait for DELETED was interrupted while orb orb-star read DELETING/)
    assert.match(kept.text, /next dev --orb deletes the orb/)
    assert.match(kept.text, /Delete it now with: dev --data-home '.*' orb delete orb-started$/m)
    const claimed = await run(claimRecord(directory))
    assert.equal(claimed.kind, 'claimed', 'the interrupted session released the record lock')
    if (claimed.kind === 'claimed') await run(claimed.record.release)
  }
)

await claim(
  'an interrupt of a recorded deletion stops only the wait for DELETED: the DELETE was sent and the record stays in phase deleting',
  async () => {
    const dataHome = join(sandbox, 'quit-stop-data')
    mkdirSync(dataHome, { mode: 0o700 })
    const record = await run(createRecord(dataHome, recordFields(join(sandbox, 'quit-stop'))))
    await run(record.update({ phase: 'active', orbId: 'orb-quitting' }))
    const stuck = fakeOrbit({ create: createdOrb(), afterDelete: 'DELETING' })
    const lines: string[] = []
    const stopped = await run(
      Effect.exit(
        deleteRecorded(
          stuck.orbit,
          record,
          'orb-quitting',
          printDeletion('orb-quitting', line => lines.push(line)),
          stuck.deleteSent
        )
      )
    )
    assert.equal(Exit.isFailure(stopped), true)
    if (Exit.isFailure(stopped))
      assert.match(
        errorText(Cause.squash(stopped.cause)),
        /the wait for DELETED was interrupted while orb orb-quit read DELETING/
      )
    assert.deepEqual(stuck.removed, ['orb-quitting'])
    assert.deepEqual(lines, ['Deleting orb orb-quit (DELETING 0:00)'])
    assert.equal(record.current().phase, 'deleting', 'the next recovery deletes the orb')
    assert.ok(existsSync(join(record.directory, 'record.json')))
    await run(record.release)
  }
)

const TOKEN = {
  id: 'token',
  expiresAt: undefined,
  orbitUrl: 'http://192.0.2.1/orbit',
  project: { id: KEYSTONE.projectId, name: KEYSTONE.projectName },
}

await claim(
  "a writing child's orb refused with 409 fails provisioning with the project's active orb count and leaves no record; one that reaches ERROR is deleted, its fault named and its record removed, and neither is handed to the controller",
  async () => {
    const { mac } = newCheckout('child-provision')
    const worktree = join(sandbox, 'child-provision', 'managed')
    git(mac, 'worktree', 'add', '-q', '--detach', worktree, 'main')
    const dataHome = join(sandbox, 'child-provision-data')
    mkdirSync(dataHome, { mode: 0o700 })
    const services = await run(Effect.context<ChildProcessSpawner.ChildProcessSpawner>())
    const provision = async (
      orbit: Orbit,
      spares: ChildOrbsInput['spares'] = { request: Effect.void, take: Effect.undefined }
    ) => {
      const reports: AttemptOrb[] = []
      let adopted = false
      const children = makeChildOrbs(
        {
          dataHome,
          keystone: KEYSTONE,
          token: TOKEN,
          orbit,
          config: {
            path: join(dataHome, 'orb.json'),
            size: { vcpus: 2, memory_mb: 2048, disk_gb: 10 },
            sshAllowedCidr: '192.0.2.0/24',
          },
          conversation: join(dataHome, 'session.jsonl'),
          lead: {
            ssh: makeOrbSsh({
              user: 'ubuntu',
              host: 'lead.invalid',
              keyPath: join(dataHome, 'key'),
              knownHostsPath: join(dataHome, 'known_hosts'),
              controlPath: join(dataHome, 'mux'),
            }),
            root: mac,
            label: "this conversation's orb",
            record: 'lead-record',
          },
          lifecycle: lifecycle.effect,
          spares,
        },
        services
      )
      const exit = await Effect.runPromiseExit(
        children.provision({
          attempt: asAttemptId(randomUUID()),
          worktree,
          report: orb => Effect.sync(() => reports.push(orb)),
          adopt: () => {
            adopted = true
          },
        })
      )
      return {
        error: Exit.isFailure(exit) ? errorText(Cause.squash(exit.cause)) : undefined,
        reports,
        adopted,
        records: readdirSync(join(dataHome, 'orbs')),
      }
    }

    const full = await provision(
      fakeOrbit({
        create: Effect.fail(
          orbFailure('orbit answered POST /v1/orbs with 409: no free lease', undefined, 409)
        ),
        list: [
          orbView('orb-lead-0000', '2026-10-28T09:00:00', 'ACTIVE'),
          orbView('orb-child-000', '2026-10-28T09:10:00', 'BUILDING'),
          orbView('orb-leaving-0', '2026-10-28T09:20:00', 'DELETING'),
        ],
      }).orbit
    )
    assert.equal(
      full.error,
      'orbit capacity exhausted: 2 active orbs in the project; wait for a delegated agent to finish'
    )
    assert.deepEqual(
      full.reports.map(report => report.status),
      ['requested']
    )
    assert.deepEqual(full.records, [], 'a refused creation leaves no record')
    assert.equal(full.adopted, false)

    const failing = fakeOrbit({ create: createdOrb(), states: ['ERROR'] })
    const failed = await provision(failing.orbit)
    assert.match(
      failed.error ?? '',
      /orb orb-star reached ERROR: No valid host was found Orb orb-star was deleted\./
    )
    assert.deepEqual(failing.removed, ['orb-started'])
    assert.deepEqual(failed.reports.at(-1), {
      record: failed.reports[0]?.record,
      id: 'orb-started',
      status: 'DELETED',
      report: 'Orb orb-star was deleted.',
    })
    assert.deepEqual(failed.records, [], 'the record is removed once orbit reports DELETED')
    assert.equal(failed.adopted, false)

    const spareRecord = await run(
      createRecord(dataHome, {
        keystone: KEYSTONE,
        spare: {
          size: { vcpus: 2, memory_mb: 2048, disk_gb: 10 },
          sshAllowedCidr: '192.0.2.0/24',
        },
      })
    )
    await run(spareRecord.update({ phase: 'created', orbId: 'orb-spare' }))
    const assigned: OrbRecord[] = []
    let requested = 0
    let created = 0
    const spared = fakeOrbit({
      create: Effect.suspend(() => {
        created += 1
        return createdOrb()
      }),
      states: ['ERROR'],
    })
    const withSpare = await provision(
      {
        ...spared.orbit,
        get: id =>
          Effect.suspend(() => {
            assigned.push(spareRecord.current())
            return spared.orbit.get(id)
          }),
      },
      {
        take: Effect.succeed({
          record: spareRecord,
          view: orbView('orb-spare', '2026-10-28T10:00:00', 'BUILDING'),
        }),
        request: Effect.sync(() => {
          requested += 1
        }),
      }
    )
    assert.equal(created, 0, 'the child starts on the spare without a creation request')
    assert.equal(assigned[0]?.orbId, 'orb-spare')
    assert.ok(assigned[0] !== undefined && !isSpare(assigned[0]))
    assert.equal(
      assigned[0].checkout,
      realpathSync(worktree),
      "the spare's record names the worktree"
    )
    assert.match(withSpare.error ?? '', /orb orb-spar reached ERROR/)
    assert.deepEqual(spared.removed, ['orb-spare'])
    assert.equal(requested, 1, "the session requests a new spare once the child's orb is deleted")
    assert.deepEqual(withSpare.records, [])
  }
)

await claim(
  'recovery removes the records of orbs orbit no longer has, is deleting or of another project and deletes an orb that holds no work, as routine cleanup, and keeps an orb whose work it cannot return or cannot read, telling the user',
  async () => {
    const dataHome = join(sandbox, 'recover-states')
    mkdirSync(dataHome, { mode: 0o700 })
    const checkout = join(sandbox, 'recover-states-checkout')
    const gone = join(sandbox, 'recover-states-missing')
    const recorded = async (
      orbId: string,
      phase: OrbRecord['phase'],
      fields: Parameters<typeof createRecord>[1] = recordFields(checkout)
    ) => {
      const record = await run(createRecord(dataHome, fields))
      await run(record.update({ phase, orbId }))
      await run(record.writeKnownHosts('192.0.2.9', ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA']))
      await run(record.release)
      return record.id
    }
    const ids = {
      gone: await recorded('orb-gone', 'active'),
      deleting: await recorded('orb-deleting', 'active'),
      error: await recorded('orb-error', 'active'),
      unreadable: await recorded('orb-unreadable', 'active'),
      created: await recorded('orb-created', 'created'),
      moved: await recorded('orb-moved', 'active', recordFields(gone)),
      baseless: await recorded(
        'orb-baseless',
        'active',
        recordFields(newCheckout('recover-baseless').mac)
      ),
      foreign: await recorded('orb-foreign', 'active', {
        ...recordFields(checkout, '11111111-1111-4111-8111-111111111111'),
        keystone: { ...KEYSTONE, projectId: 'another-project', projectName: 'another' },
      }),
      foreignSpare: await recorded('orb-foreign-spare', 'created', {
        keystone: { ...KEYSTONE, projectId: 'another-project', projectName: 'another' },
        spare: {
          size: { vcpus: 2, memory_mb: 2048, disk_gb: 10 },
          sshAllowedCidr: '192.0.2.0/24',
        },
      }),
    }
    const statuses = new Map<string, OrbView['status']>([
      ['orb-deleting', 'DELETING'],
      ['orb-error', 'ERROR'],
      ['orb-created', 'ACTIVE'],
      ['orb-moved', 'ACTIVE'],
      ['orb-baseless', 'ACTIVE'],
    ])
    const read: string[] = []
    const removed: string[] = []
    const orbit: Orbit = {
      url: Effect.succeed(TOKEN.orbitUrl),
      create: () => Effect.die('recovery creates no orb'),
      get: id =>
        Effect.suspend(() => {
          read.push(id)
          if (id === 'orb-unreadable')
            return Effect.fail(orbFailure('orbit is down', undefined, 503))
          const status = statuses.get(id)
          return status === undefined
            ? Effect.fail(orbFailure('not found', undefined, 404))
            : Effect.succeed({
                ...orbView(id, '2026-10-28T10:00:00', status),
                ssh_host: '192.0.2.9',
                ssh_user: 'ubuntu',
                fault: 'boom',
              })
        }),
      remove: id =>
        Effect.sync(() => {
          removed.push(id)
          statuses.set(id, 'DELETED')
          return orbView(id, '2026-10-28T10:00:00', 'DELETING')
        }),
      list: Effect.die('no record is waiting for an orb id'),
    }
    const lines: string[] = []
    const details: string[] = []
    const deletions: string[] = []
    const settledUses: string[] = []
    await run(
      recoverOrbs({
        dataHome,
        authUrl: KEYSTONE.authUrl,
        token: TOKEN,
        orbit,
        lifecycle: {
          ...lifecycle.effect,
          settleOrbPresence: input =>
            Effect.sync(() => {
              settledUses.push(input.useId)
              return {
                outcome: 'settled',
                reason: 'the ended session no longer writes it',
              } as const
            }),
        },
        print: line => lines.push(line),
        detail: line => details.push(line),
        deletion: orbId => progress =>
          Effect.sync(() => deletions.push(`${orbId} ${progress.kind}`)),
      })
    )
    const routine = details.join('\n')
    assert.match(routine, /orb orb-gone no longer exists in orbit; its record was removed/)
    assert.match(routine, /orb orb-dele is DELETING; its record was removed/)
    assert.match(routine, /orb orb-crea holds no work \(phase created\); deleting it/)
    assert.ok(
      routine.includes(
        `orb: removed the orb record ${ids.foreign.slice(0, 8)} from project another at ${KEYSTONE.authUrl}; it does not belong to the project of the OpenStack credentials`
      ),
      routine
    )
    assert.ok(
      routine.includes(
        `orb: removed the orb record ${ids.foreignSpare.slice(0, 8)} from project another at ${KEYSTONE.authUrl}; it does not belong to the project of the OpenStack credentials`
      ),
      routine
    )
    assert.equal(deletions.at(-1), 'orb-created deleted')
    assert.doesNotMatch(routine, /orb-erro|orb-unre|orb-move|orb-base/)
    const remaining = new Set(readdirSync(join(dataHome, 'orbs')))
    assert.deepEqual(
      Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, remaining.has(id)])),
      {
        gone: false,
        deleting: false,
        error: true,
        unreadable: true,
        created: false,
        moved: true,
        baseless: true,
        foreign: false,
        foreignSpare: false,
      }
    )
    assert.deepEqual(settledUses, ['11111111-1111-4111-8111-111111111111'])
    assert.deepEqual(removed, ['orb-created'], 'only the orb without work is deleted')
    assert.ok(!read.includes('orb-foreign'), "another project's orb is not read")
    assert.ok(!read.includes('orb-foreign-spare'), "another project's spare is not read")
    const text = lines.join('\n')
    assert.match(
      text,
      /orb orb-erro, left by an ended session on .*recover-states-checkout, is ERROR \(boom\), so its work cannot be returned/
    )
    assert.doesNotMatch(
      text,
      /orb-gone|orb-dele|orb-crea|another|rm -r/,
      'routine cleanup is not shown as a problem'
    )
    assert.match(text, /the checkout .*recover-states-missing no longer exists/)
    assert.match(text, /lacks refs\/dev\/orb\/[0-9a-f-]+\/base, the upload this orb started from/)
    assert.doesNotMatch(text, /openrc|source /)
    assert.ok(
      text.includes(
        `To discard its work and delete it instead: dev --data-home '${dataHome}' orb delete orb-error`
      ),
      'a kept orb comes with its delete command'
    )
  }
)

const requestedScenario = async (name: string, confirm?: boolean, corrupt = false) => {
  const dataHome = join(sandbox, `requested-${name}`)
  mkdirSync(dataHome, { mode: 0o700 })
  if (corrupt) {
    const damaged = join(dataHome, 'orbs', '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f')
    mkdirSync(damaged, { recursive: true, mode: 0o700 })
    writeFileSync(join(damaged, 'record.json'), '{', { mode: 0o600 })
  }
  const checkout = join(sandbox, `requested-${name}-checkout`)
  const dead = await run(createRecord(dataHome, recordFields(checkout)))
  await run(dead.release)
  const live = await run(createRecord(dataHome, recordFields(checkout)))
  await run(live.update({ phase: 'created', orbId: 'orb-registered' }))
  const requesting = await run(createRecord(dataHome, recordFields(checkout)))
  const recent = new Date(Date.now() + 5_000).toISOString().slice(0, 19)
  const old = new Date(Date.now() - 3_600_000).toISOString().slice(0, 19)
  const views: OrbView[] = [
    orbView('orb-unregistered', recent),
    orbView('orb-old', old),
    orbView('orb-undated', 'yesterday'),
    orbView('orb-registered', recent),
    orbView('orb-late', recent),
  ]
  const removed: string[] = []
  const unused = Effect.die('recovery reads only the list and deletes')
  const orbit: Orbit = {
    url: Effect.succeed('http://192.0.2.1/orbit'),
    create: () => unused,
    get: id =>
      Effect.succeed({ ...views.find(view => view.id === id), status: 'DELETED' } as OrbView),
    remove: id =>
      Effect.sync(() => {
        removed.push(id)
        return { ...views.find(view => view.id === id), status: 'DELETING' } as OrbView
      }),
    list: Effect.succeed(views),
  }
  const prompts: string[] = []
  const lines: string[] = []
  await run(
    recoverOrbs({
      dataHome,
      authUrl: KEYSTONE.authUrl,
      token: TOKEN,
      orbit,
      lifecycle: lifecycle.effect,
      print: line => lines.push(line),
      ...(confirm === undefined
        ? {}
        : {
            confirm: prompt =>
              Effect.gen(function* () {
                prompts.push(prompt)
                yield* Effect.orDie(requesting.update({ phase: 'created', orbId: 'orb-late' }))
                return confirm
              }),
          }),
    })
  )
  const remaining = readdirSync(join(dataHome, 'orbs')).toSorted()
  await run(live.release)
  await run(requesting.release)
  const text = lines.join('\n')
  return {
    removed,
    prompts: prompts.length,
    deadKept: remaining.includes(dead.id),
    liveKept: remaining.includes(live.id) && remaining.includes(requesting.id),
    listed:
      text.includes('orb-unregistered') &&
      !text.includes('orb-old') &&
      !text.includes('orb-undated'),
  }
}

await claim(
  'orbs a session that ended while requesting may have created are deleted only after y at an interactive terminal, except one a running session recorded meanwhile, and never while a record cannot be read; otherwise they and the record are kept',
  async () => {
    assert.deepEqual(await requestedScenario('no-terminal'), {
      removed: [],
      prompts: 0,
      deadKept: true,
      liveKept: true,
      listed: true,
    })
    assert.deepEqual(await requestedScenario('declined', false), {
      removed: [],
      prompts: 1,
      deadKept: true,
      liveKept: true,
      listed: true,
    })
    assert.deepEqual(await requestedScenario('confirmed', true), {
      removed: ['orb-unregistered'],
      prompts: 1,
      deadKept: false,
      liveKept: true,
      listed: true,
    })
    assert.deepEqual(await requestedScenario('corrupt', true, true), {
      removed: [],
      prompts: 0,
      deadKept: true,
      liveKept: true,
      listed: false,
    })
  }
)

await claim(
  'the OpenStack credentials are read from openstack.json in the data home only with mode 600; a missing file, a missing or excess field and a wider mode each refuse naming the path and the remedy',
  async () => {
    const dataHome = orbDataHome('credentials-data')
    const path = join(dataHome, 'openstack.json')
    assert.deepEqual(await run(readOrbCredentials(dataHome)), CREDENTIALS)
    const refusal = async (contents: string | undefined, mode = 0o600) => {
      rmSync(path, { force: true })
      if (contents !== undefined) writeFileSync(path, contents, { mode })
      chmodSync(dataHome, 0o700)
      if (contents !== undefined) chmodSync(path, mode)
      const exit = await run(Effect.exit(readOrbCredentials(dataHome)))
      assert.equal(Exit.isFailure(exit), true)
      return Exit.isFailure(exit) ? errorText(Cause.squash(exit.cause)) : ''
    }
    assert.equal(
      await refusal(undefined),
      `No OpenStack credentials at ${path}. Create it with: dev --data-home '${dataHome}' orb setup`
    )
    const { password: _password, ...withoutPassword } = CREDENTIALS
    const rewrite = `Rewrite them with: dev --data-home '${dataHome}' orb setup`
    const missingField = await refusal(JSON.stringify(withoutPassword))
    assert.match(
      missingField,
      new RegExp(`^Cannot read the OpenStack credentials at ${path}: .*password`, 's')
    )
    assert.ok(missingField.endsWith(`\n${rewrite}`), missingField)
    const excessField = await refusal(JSON.stringify({ ...CREDENTIALS, OS_PASSWORD: 'x' }))
    assert.match(
      excessField,
      new RegExp(`^Cannot read the OpenStack credentials at ${path}: .*OS_PASSWORD`, 's')
    )
    assert.ok(excessField.endsWith(`\n${rewrite}`), excessField)
    const secret = 'Zq9-distinctive-password'
    for (const contents of [
      `{"password": "${secret}", `,
      JSON.stringify({ ...CREDENTIALS, password: secret, extra: secret }),
      JSON.stringify({ ...CREDENTIALS, password: [secret] }),
    ]) {
      rmSync(path, { force: true })
      writeFileSync(path, contents, { mode: 0o600 })
      const exit = await run(Effect.exit(readOrbCredentials(dataHome)))
      const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
      assert.ok(error instanceof Error, 'a malformed file is refused')
      assert.ok(!error.message.includes(secret), error.message)
      assert.equal(
        error.cause,
        undefined,
        'the refusal carries no decode cause holding the file text'
      )
    }
    assert.equal(
      await refusal(JSON.stringify(CREDENTIALS), 0o644),
      `The OpenStack credentials at ${path} have mode 644, so other accounts may read the password; dev reads them only with mode 600. Fix it with: chmod 600 ${path}\nor rewrite them with: dev --data-home '${dataHome}' orb setup`
    )
  }
)

const scripted = (answers: string[]) => {
  const questions: string[] = []
  const prompt: Prompt = {
    ask: (question, hidden = false) =>
      Effect.suspend(() => {
        questions.push(`${hidden ? 'hidden ' : ''}${question}`)
        const answer = answers.shift()
        return answer === undefined
          ? Effect.die(`no scripted answer for ${question}`)
          : Effect.succeed(answer)
      }),
  }
  return { prompt, questions, left: answers }
}

const setupCloud = (accepted: boolean) => {
  const seen: unknown[] = []
  return {
    seen,
    cloud: (credentials: unknown) => {
      seen.push(credentials)
      return {
        keystone: {
          authUrl: 'http://192.0.2.1/identity',
          token: accepted
            ? Effect.succeed(TOKEN)
            : Effect.fail(
                orbFailure('Keystone refused the token request (401): bad password', undefined, 401)
              ),
          invalidate: Effect.void,
        },
        orbit: {} as Orbit,
      }
    },
  }
}

const fileState = (path: string) =>
  existsSync(path)
    ? {
        mode: lstatSync(path).mode & 0o777,
        json: JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>,
      }
    : undefined

await claim(
  'dev orb setup verifies the credentials with Keystone before writing both files with mode 600, writes nothing when Keystone refuses them, and a rerun proposes the stored values, keeps the stored password on Enter and clears an optional value with -',
  async () => {
    const dataHome = join(sandbox, 'setup-data', 'nested')
    const files = {
      credentials: join(dataHome, 'openstack.json'),
      config: join(dataHome, 'orb.json'),
    }
    const refused = scripted(['http://192.0.2.1/identity', 'demo', 'demo', '', '', '', '', 'wrong'])
    const rejectedCloud = setupCloud(false)
    const lines: string[] = []
    await assert.rejects(
      run(
        setupOrb({
          dataHome,
          prompt: refused.prompt,
          print: line => lines.push(line),
          cloud: rejectedCloud.cloud,
          sourceAddress: () => Effect.succeed('192.0.2.50'),
        })
      ),
      (error: OrbError) =>
        error.message ===
        'The credentials were not accepted: Keystone refused the token request (401): bad password\nNothing was written.'
    )
    assert.deepEqual(
      [fileState(files.credentials), fileState(files.config)],
      [undefined, undefined]
    )
    assert.deepEqual(refused.left, [])

    const first = scripted([
      'not a url',
      'http://192.0.2.1/identity',
      'demo',
      'demo',
      '',
      '',
      'RegionOne',
      '',
      '',
      'secret',
      '',
      'two',
      '4',
      '',
      '',
    ])
    const accepted = setupCloud(true)
    await run(
      setupOrb({
        dataHome,
        prompt: first.prompt,
        print: line => lines.push(line),
        cloud: accepted.cloud,
        sourceAddress: () => Effect.succeed('192.0.2.50'),
      })
    )
    const expected = {
      ...CREDENTIALS,
      user_domain_id: 'default',
      project_domain_id: 'default',
      region_name: 'RegionOne',
    }
    assert.deepEqual(accepted.seen, [expected], 'Keystone verifies exactly what is written')
    assert.deepEqual(fileState(files.credentials), { mode: 0o600, json: expected })
    assert.deepEqual(fileState(files.config), {
      mode: 0o600,
      json: {
        size: { vcpus: 4, memory_mb: 2048, disk_gb: 10 },
        ssh_allowed_cidr: '192.0.2.50/32',
      },
    })
    assert.deepEqual(first.questions, [
      'Keystone URL: ',
      'Keystone URL: ',
      'User: ',
      'Project: ',
      'User domain id [default]: ',
      'Project domain id [default]: ',
      'Region [none]: ',
      'CA certificate file [none]: ',
      'hidden Password: ',
      'hidden Password: ',
      'Network the orbs accept SSH from [192.0.2.50/32]: ',
      'Orb vCPUs [2]: ',
      'Orb vCPUs [2]: ',
      'Orb memory in MB [2048]: ',
      'Orb disk in GB [10]: ',
    ])
    assert.doesNotMatch(lines.join('\n'), /secret/, 'the password is never printed')
    assert.ok(lines.includes('Enter an absolute URL, such as http://192.0.2.1/identity.'))
    assert.ok(
      lines.includes('A value is required.'),
      'an empty password with none stored is refused'
    )
    assert.ok(lines.includes('Enter a whole number greater than 0.'))

    const rerun = scripted(['', '', '', '', '', '-', '', '', '198.51.100.7/32', '', '', '', ''])
    const again = setupCloud(true)
    await run(
      setupOrb({
        dataHome,
        prompt: rerun.prompt,
        print: () => undefined,
        cloud: again.cloud,
        sourceAddress: () => Effect.die('the stored network is proposed instead'),
      })
    )
    const { region_name: _region, ...withoutRegion } = expected
    assert.deepEqual(fileState(files.credentials), { mode: 0o600, json: withoutRegion })
    assert.equal(fileState(files.config)?.json.ssh_allowed_cidr, '198.51.100.7/32')
    assert.deepEqual(rerun.questions.slice(0, 9), [
      'Keystone URL [http://192.0.2.1/identity]: ',
      'User [demo]: ',
      'Project [demo]: ',
      'User domain id [default]: ',
      'Project domain id [default]: ',
      'Region [RegionOne, - clears]: ',
      'CA certificate file [none]: ',
      'hidden Password [Enter keeps the stored one]: ',
      'Network the orbs accept SSH from [192.0.2.50/32]: ',
    ])
    assert.deepEqual(readdirSync(dataHome).toSorted(), ['openstack.json', 'orb.json'])
  }
)

await claim('a network is an IPv4 or IPv6 address with a prefix in range', () => {
  assert.deepEqual(
    [
      '192.0.2.1/32',
      '10.0.0.0/8',
      '2001:db8::/64',
      '192.0.2.1',
      '192.0.2.1/33',
      'x/24',
      '1.2.3.4/2/3',
    ].map(isCidr),
    [true, true, true, false, false, false, false]
  )
})

await claim(
  "dev orb delete deletes a recorded orb, waits for DELETED, removes its record and settles its workspace use, warning when its work has not returned; it refuses a running session's orb and deletes an orb no record names",
  async () => {
    const dataHome = orbDataHome('delete-data')
    const checkout = join(sandbox, 'delete-checkout')
    const useId = randomUUID()
    const ended = await run(createRecord(dataHome, recordFields(checkout, useId)))
    await run(ended.update({ phase: 'active', orbId: 'orb-ended-000' }))
    await run(ended.release)
    const running = await run(createRecord(dataHome, recordFields(checkout)))
    await run(running.update({ phase: 'active', orbId: 'orb-running-0' }))
    const foreign = await run(
      createRecord(dataHome, {
        ...recordFields(checkout),
        keystone: { ...KEYSTONE, projectId: 'another-project', projectName: 'another' },
      })
    )
    await run(foreign.update({ phase: 'active', orbId: 'orb-foreign-0' }))
    await run(foreign.release)
    const vanished = await run(createRecord(dataHome, recordFields(checkout)))
    await run(vanished.update({ phase: 'created', orbId: 'orb-vanished-' }))
    await run(vanished.release)
    const fake = fakeOrbit({ create: createdOrb() })
    const { removed } = fake
    const orbit: Orbit = {
      ...fake.orbit,
      remove: id =>
        id === 'orb-vanished-' || id === 'orb-nowhere-0'
          ? Effect.fail(orbFailure('not found', undefined, 404))
          : fake.orbit.remove(id),
    }
    const settled: string[] = []
    const stubLifecycle = {
      inspect: () => Effect.succeed([]),
      writeBranch: () => Effect.die('delete writes no branch'),
      settleOrbPresence: (input: { readonly useId: string }) =>
        Effect.sync(() => {
          settled.push(input.useId)
          return { outcome: 'settled', reason: 'the ended session no longer writes it' } as const
        }),
    } as unknown as Parameters<typeof deleteOrbById>[0]['lifecycle']
    const keystone: Keystone = {
      authUrl: KEYSTONE.authUrl,
      token: Effect.succeed(TOKEN),
      invalidate: Effect.void,
    }
    const remove = (orbId: string) => {
      const lines: string[] = []
      return run(
        Effect.exit(
          deleteOrbById({
            dataHome,
            orbId,
            lifecycle: stubLifecycle,
            print: line => lines.push(line),
            cloud: () => ({ keystone, orbit }),
          })
        )
      ).then(exit => ({
        error: Exit.isFailure(exit) ? errorText(Cause.squash(exit.cause)) : undefined,
        text: lines.join('\n'),
      }))
    }

    const deleted = await remove('orb-ended-000')
    assert.equal(deleted.error, undefined)
    assert.match(
      deleted.text,
      /^Orb orb-ende holds work that has not returned to .*delete-checkout; deleting the orb discards it\.$/m
    )
    assert.match(deleted.text, /^orb orb-ende deleted$/m)
    assert.match(deleted.text, /^Removed the record of orb orb-ende\.$/m)
    assert.ok(!existsSync(ended.directory), 'the record is removed')
    assert.deepEqual(settled, [useId])

    const refused = await remove('orb-running-0')
    assert.equal(
      refused.error,
      'Orb orb-runn belongs to a running dev --orb session, which deletes it when it quits; nothing was deleted.'
    )
    assert.ok(existsSync(join(running.directory, 'record.json')))

    const elsewhere = await remove('orb-foreign-0')
    assert.equal(
      elsewhere.error,
      `Orb orb-fore belongs to project another at ${KEYSTONE.authUrl}, not to the project of the OpenStack credentials; nothing was deleted.`
    )
    assert.ok(existsSync(join(foreign.directory, 'record.json')))
    const reclaimed = await run(claimRecord(foreign.directory))
    assert.equal(reclaimed.kind, 'claimed', 'the refusal released the owner lock')
    if (reclaimed.kind === 'claimed') await run(reclaimed.record.release)

    const gone = await remove('orb-vanished-')
    assert.equal(gone.error, undefined)
    assert.match(gone.text, /^orb orb-vani no longer exists in orbit$/m)
    assert.ok(
      !existsSync(vanished.directory),
      'the record of an orb orbit no longer has is removed'
    )

    assert.equal(
      (await remove('orb-nowhere-0')).error,
      'orbit has no orb orb-nowhere-0 in project demo'
    )
    assert.equal((await remove('orb-unknown-0')).error, undefined)

    const stalled = await run(createRecord(dataHome, recordFields(checkout)))
    await run(stalled.update({ phase: 'created', orbId: 'orb-stalled-0' }))
    await run(stalled.release)
    const failing: Orbit = {
      ...orbit,
      get: id =>
        id === 'orb-stalled-0'
          ? Effect.fail(orbFailure('orbit is down', undefined, 503))
          : orbit.get(id),
    }
    const waited = await run(
      Effect.exit(
        deleteOrbById({
          dataHome,
          orbId: 'orb-stalled-0',
          lifecycle: stubLifecycle,
          print: () => undefined,
          cloud: () => ({ keystone, orbit: failing }),
        })
      )
    )
    assert.equal(Exit.isFailure(waited), true, 'a failed wait for DELETED fails the command')
    const left = await run(claimRecord(stalled.directory))
    assert.equal(left.kind, 'claimed', 'the failed wait released the owner lock')
    if (left.kind === 'claimed') {
      assert.equal(left.record.current().phase, 'deleting', 'the next recovery deletes the orb')
      await run(left.record.release)
    }

    const damaged = join(dataHome, 'orbs', '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f')
    mkdirSync(damaged, { mode: 0o700 })
    writeFileSync(join(damaged, 'record.json'), '{', { mode: 0o600 })
    const blind = await remove('orb-another-0')
    assert.match(
      blind.error ?? '',
      /It may name orb orb-anot of a running session, so nothing was deleted\.$/
    )
    assert.ok(!removed.includes('orb-another-0'), 'no orb is deleted while a record cannot be read')
    rmSync(damaged, { recursive: true })
    assert.deepEqual(removed, ['orb-ended-000', 'orb-unknown-0', 'orb-stalled-0'])
    await run(running.release)
  }
)

await claim('plain dev loads no orb module, so it reads neither orb file', async () => {
  const repo = join(sandbox, 'plain-repo')
  mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'initial')
  const home = join(sandbox, 'plain-home')
  mkdirSync(join(home, '.agents', 'skills'), { recursive: true })
  const plainData = orbDataHome('plain-data')
  const report = join(sandbox, 'plain-report.txt')
  writeFileSync(report, '')
  const profiles = writeProfileFixture(join(sandbox, 'plain-profiles'))
  const authority = join(sandbox, 'plain-authority')
  const driver = `
      import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
      import { launch } from ${JSON.stringify(new URL('../../src/launcher/runtime.ts', import.meta.url).href)}
      import { makeWorkspaceLifecycle } from ${JSON.stringify(new URL('../../src/workspace/lifecycle.ts', import.meta.url).href)}
      const root = ${JSON.stringify(authority)}
      NodeRuntime.runMain(launch(process.argv.slice(1), {
        workspaceLifecycle: makeWorkspaceLifecycle({ root }),
        coordination: { installationPath: ${JSON.stringify(sandbox)}, namespacePath: root },
      }), { disableErrorReporting: true })
    `
  const outcome = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
    resolveRun => {
      execFile(
        process.execPath,
        [
          '--import',
          new URL('./plain-dev-preload.ts', import.meta.url).href,
          '--input-type=module',
          '-e',
          driver,
          '--',
          '--probe-runtime',
          '--cwd',
          repo,
          '--data-home',
          plainData,
        ],
        {
          cwd: new URL('../..', import.meta.url),
          env: {
            ...process.env,
            HOME: home,
            PI_OFFLINE: '1',
            DEV_PROFILES: profiles.root,
            ORB_PLAIN_REPORT: report,
          },
          timeout: 60_000,
        },
        (error, stdout, stderr) =>
          resolveRun({ code: error === null ? 0 : (error.code as number | null), stdout, stderr })
      )
    }
  )
  assert.equal(outcome.code, 0, outcome.stderr)
  assert.match(outcome.stdout, /^runtime probe: ok$/m)
  const recorded = readFileSync(report, 'utf8')
  assert.match(recorded, /^hooks installed$/m, 'the preload observed the launch')
  assert.doesNotMatch(recorded, /^module /m, recorded)
  assert.doesNotMatch(recorded, /^file /m, recorded)
})

await claim(
  'orb mode refuses workspace isolate and /workspace resume without allocating a worktree or selecting another task',
  async () => {
    const repo = join(sandbox, 'orb-isolate-repo')
    mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'file.txt'), 'main\n')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'initial')
    const isoData = orbDataHome('orb-isolate-data')
    const sessionFile = join(isoData, 'session.jsonl')
    writeFileSync(sessionFile, '', { mode: 0o600 })
    const attached = await lifecycle.attach({
      cwd: repo,
      conversation: { sessionId: `orb-isolate-${randomUUID()}`, sessionFile, dataHome: isoData },
    })
    let isolateCalls = 0
    let selectCalls = 0
    const wrappedAttachment: WorkspaceAttachment = {
      ...attached.effect,
      isolate: target => {
        isolateCalls += 1
        return attached.effect.isolate(target)
      },
      select: selection => {
        selectCalls += 1
        return attached.effect.select(selection)
      },
    }
    const hostServices = Layer.mergeAll(repositoryRootLayer, publicationDestinationsLayer).pipe(
      Layer.provideMerge(NodeServices.layer)
    )
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* makeWorkspaceHost({
            lifecycle: lifecycle.effect,
            attachment: wrappedAttachment,
            dataHome: isoData,
            openSessionManager: () => {
              throw new Error('openSessionManager should not be called')
            },
            orbMode: true,
          })
          yield* Effect.ensuring(
            Effect.promise(async () => {
              let workspaceTool: ToolDefinition | undefined
              let workspaceCommand:
                | { readonly handler: (args: string, ctx: unknown) => Promise<void> }
                | undefined
              const sentMessages: string[] = []
              host.extensionFactory({
                on: () => {},
                registerCommand: (
                  name: string,
                  cmd: { readonly handler: (args: string, ctx: unknown) => Promise<void> }
                ) => {
                  if (name === 'workspace') workspaceCommand = cmd
                },
                registerTool: (registered: ToolDefinition) => {
                  if (registered.name === 'workspace') workspaceTool = registered
                },
                sendMessage: (message: { readonly content?: string }) => {
                  if (typeof message.content === 'string') sentMessages.push(message.content)
                },
              } as unknown as ExtensionAPI)
              assert.ok(workspaceTool !== undefined, 'workspace tool registered')
              assert.ok(workspaceCommand !== undefined, 'workspace command registered')
              await assert.rejects(
                () =>
                  workspaceTool!.execute(
                    'orb-iso-1',
                    { action: 'isolate', newBranch: 'feature/orb' },
                    undefined,
                    undefined,
                    { cwd: repo, hasUI: false, ui: { notify: () => {} } } as never
                  ),
                error => {
                  const message = errorText(error)
                  assert.match(
                    message,
                    /No checkout switch was requested: under dev --orb this conversation keeps its orb and checkout until quit/
                  )
                  return true
                }
              )
              assert.equal(isolateCalls, 0, 'orb mode refuses isolate before allocating a worktree')
              await workspaceCommand!.handler('resume', {
                cwd: repo,
                hasUI: true,
                isIdle: () => true,
                ui: { notify: () => {}, select: () => Promise.resolve(undefined) },
              })
              assert.equal(selectCalls, 0, 'orb mode refuses /workspace resume before selecting')
              assert.ok(
                sentMessages.some(text => /under dev --orb/i.test(text)),
                `expected orb refusal message, got: ${sentMessages.join(' | ')}`
              )
              const views = await lifecycle.inspect({ cwd: repo })
              assert.equal(
                views.filter(view => view.origin === 'managed').length,
                0,
                'no managed worktree was allocated'
              )
            }),
            host.close.pipe(Effect.orDie)
          )
        })
      ).pipe(Effect.provide(hostServices))
    )
  }
)

await claim(
  'returnWork refuses without writing when beforeWrite fails, and orbBashOperations honors cancelSignal abort',
  async () => {
    const controller = new AbortController()
    controller.abort()
    const bash = orbBashOperations(
      makeOrbSsh({
        user: 'ubuntu',
        host: '192.0.2.7',
        keyPath: '/k',
        knownHostsPath: '/kh',
        controlPath: '/c',
      }),
      controller.signal
    )
    await assert.rejects(
      () => bash.exec('echo hi', sandbox, { onData: () => {} }),
      /aborted/,
      'aborted cancelSignal rejects before spawning ssh'
    )
    const { mac, orb } = newCheckout('orb-cancel-return')
    await startOrb(mac, orb, 'rec-cancel')
    const initialHead = git(mac, 'rev-parse', 'HEAD')
    writeFileSync(join(orb, 'notes.md'), 'from orb\n')
    git(orb, 'add', 'notes.md')
    git(orb, 'commit', '-q', '-m', 'orb change')
    writeFileSync(join(orb, 'extra.txt'), 'uncommitted\n')
    await assert.rejects(
      () =>
        run(
          returnWork({
            root: mac,
            branch: 'main',
            orbPath: orb,
            repository: repository(orb),
            baseRef: 'refs/dev/orb/rec-cancel/base',
            endRef: 'refs/dev/orb/rec-cancel/end',
            beforeWrite: Effect.fail(orbFailure('workspace revoked')),
          })
        ),
      /workspace revoked/,
      'failing beforeWrite aborts returnWork before touching the checkout'
    )
    assert.equal(git(mac, 'rev-parse', 'HEAD'), initialHead, 'HEAD stays unchanged')
    assert.equal(readFileSync(join(mac, 'notes.md'), 'utf8'), 'first\nsecond\nthird\n')
    assert.equal(existsSync(join(mac, 'extra.txt')), false, 'uncommitted orb file was not written')
  }
)

await lifecycle.close()

process.stdout.write(
  `orb check: ${passed.length} claims passed\n${passed.map(text => `- ${text}`).join('\n')}\n`
)
