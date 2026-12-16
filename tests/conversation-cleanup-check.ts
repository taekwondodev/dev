import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  readdirSync,
  utimesSync,
  rmSync,
  symlinkSync,
  linkSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { cleanConversations } from '../src/launcher/conversation-cleanup.ts'
import { WorkStore, workStoreLayer } from '../src/work/store.ts'
import { AttemptId, GenerationId, SessionId, TaskId } from '../src/work/domain.ts'
import { acquireRuntime } from '../src/workspace/runtime-coordination.ts'
import { WorkspaceAuthority } from '../src/workspace/authority.ts'
import { conversationInUse, withDisposableConversation } from '../src/workspace/retention.ts'
import { conversationRecord } from '../src/workspace/attachment.ts'
import { acquireConversationPresence } from '../src/workspace/gates.ts'
import { makeWorkspaceLifecycle } from '../src/workspace/lifecycle.ts'
import { openLifecycle, startBundledWorker } from './workspace/workspace-test-lifecycle.ts'
import { loadPi, findRecentSession } from '../src/core/pi-runtime.ts'

const RETAINED = 3
const newestNumbered = String(RETAINED).padStart(3, '0')
const root = mkdtempSync(join(tmpdir(), 'dev-conversation-cleanup-'))
const home = join(root, 'home')
const otherHome = join(root, 'other-home')
const namespace = join(root, 'authority')
const installation = join(root, 'installation')
mkdirSync(home)
mkdirSync(installation)
const authority = new WorkspaceAuthority(namespace)
authority.initialize()
authority.close()
const makeSession = (directory: string, name: string, time: number) => {
  const path = join(directory, `${name}.jsonl`)
  writeFileSync(
    path,
    `${JSON.stringify({ type: 'session', version: 3, id: name, timestamp: '2026-01-01T00:00:00Z', cwd: root })}\n`
  )
  utimesSync(path, time, time)
  return path
}
for (const dataHome of [home, otherHome]) {
  for (const category of ['sessions', 'child-sessions']) {
    const directory = join(dataHome, category)
    mkdirSync(directory, { recursive: true })
    for (let index = 0; index <= RETAINED; index++)
      makeSession(
        directory,
        String(index).padStart(3, '0'),
        dataHome === otherHome && category === 'child-sessions' ? 1000 : 1000 + index
      )
  }
}
const leads = join(home, 'sessions')
const futureEntry = join(leads, '000.jsonl')
appendFileSync(
  futureEntry,
  `${JSON.stringify({ type: 'entry_kind_from_a_newer_pi', id: 'x', parentId: null, timestamp: 'now' })}\n`
)
utimesSync(futureEntry, 1000, 1000)
const live = makeSession(leads, 'live', 1)
const active = makeSession(leads, 'active', 5000)
const retained = makeSession(leads, 'retained', 2)
const recovery = makeSession(join(home, 'child-sessions'), 'recovery', 1)
const repository = join(root, 'repository')
mkdirSync(repository)
for (const args of [
  ['init', '--quiet', '-b', 'main'],
  [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '--quiet',
    '-m',
    'fixture',
  ],
])
  execFileSync('git', ['-C', repository, ...args])
const lifecycle = await openLifecycle({ root: namespace })
const attachment = await lifecycle.attach({
  conversation: { sessionId: 'retained', sessionFile: retained, dataHome: home },
  cwd: repository,
})
try {
  await attachment.authorize({ kind: 'write' })
} finally {
  await attachment.close()
  await lifecycle.close()
}
const malformed = join(leads, 'malformed.jsonl')
writeFileSync(malformed, '{')
const outside = join(root, 'outside.jsonl')
writeFileSync(outside, '{"type":"session","id":"outside","timestamp":"now","cwd":"/"}\n')
symlinkSync(outside, join(leads, 'linked.jsonl'))
linkSync(outside, join(leads, 'hardlinked.jsonl'))
const services = workStoreLayer(home, SessionId.make('cleanup-fixture')).pipe(
  Layer.provideMerge(NodeServices.layer)
)
try {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* WorkStore
      const unresolved = yield* store.create(
        AttemptId.make('00000000-0000-0000-0000-000000000001'),
        {
          kind: 'agent',
          cwd: root,
          controllerPid: process.pid,
          owner: {
            sessionId: SessionId.make('cleanup-fixture'),
            taskId: TaskId.make('recovery'),
            generation: GenerationId.make('fixture'),
          },
        }
      )
      yield* store.save({
        ...unresolved,
        revision: 1,
        status: 'unknown',
        completedAt: undefined,
        sessionFile: recovery,
      })
      const lease = yield* acquireRuntime(home, {
        installationPath: installation,
        namespacePath: namespace,
      })
      yield* lease.protect({ path: live, sessionId: 'live' })
      assert.equal(yield* lease.creating(cleanConversations(home, namespace, RETAINED)), 0)
      assert.equal(
        yield* lease.navigate(cleanConversations(home, namespace, RETAINED), () => ({
          path: live,
          sessionId: 'live',
        })),
        0
      )
      yield* lease.protect({ path: active, sessionId: 'active' })
      assert.equal(yield* cleanConversations(home, namespace, RETAINED), 2)
      assert.ok(existsSync(live))
      assert.ok(existsSync(active))
      assert.ok(existsSync(retained))
      assert.ok(existsSync(recovery))
      assert.ok(existsSync(malformed))
      assert.ok(existsSync(outside))
      assert.ok(existsSync(join(leads, 'linked.jsonl')))
      assert.ok(existsSync(join(leads, 'hardlinked.jsonl')))
      for (const category of ['sessions', 'child-sessions'])
        assert.ok(existsSync(join(otherHome, category, '000.jsonl')))
      assert.equal(
        yield* cleanConversations(otherHome, namespace, RETAINED).pipe(
          Effect.provide(
            workStoreLayer(otherHome, SessionId.make('other-home')).pipe(
              Layer.provide(NodeServices.layer)
            )
          )
        ),
        2
      )
      for (const dataHome of [home, otherHome]) {
        for (const category of ['sessions', 'child-sessions']) {
          const tied = dataHome === otherHome && category === 'child-sessions'
          assert.equal(
            existsSync(join(dataHome, category, tied ? `${newestNumbered}.jsonl` : '000.jsonl')),
            false
          )
          assert.ok(
            existsSync(join(dataHome, category, tied ? '000.jsonl' : `${newestNumbered}.jsonl`))
          )
          assert.equal(
            readdirSync(join(dataHome, category)).filter(name => /^\d{3}\.jsonl$/.test(name))
              .length,
            RETAINED
          )
        }
      }
      assert.equal(yield* cleanConversations(home, namespace, RETAINED), 0)
      const { api } = yield* loadPi
      const recent = yield* findRecentSession(root, leads)
      assert.equal(recent, active)
      const resumed = api.SessionManager.open(join(leads, '001.jsonl'), leads, root)
      assert.equal(resumed.getSessionId(), '001')
      const late = makeSession(leads, 'late', 3)
      const observer = new WorkspaceAuthority(namespace)
      const conversation = { sessionId: 'late', sessionFile: late, dataHome: home }
      try {
        assert.equal(
          withDisposableConversation(observer, conversation, () => true),
          true
        )
        const { taskId, workspaceId } = attachment.binding
        assert.ok(taskId)
        const lateLifecycle = yield* makeWorkspaceLifecycle({
          root: namespace,
          startWorker: startBundledWorker,
        })
        const lateAttachment = yield* lateLifecycle.attach({
          conversation,
          cwd: repository,
          selection: { taskId, workspaceId },
        })
        yield* lateAttachment.close
        assert.equal(
          withDisposableConversation(observer, conversation, () => {
            unlinkSync(late)
            return 'deleted'
          }),
          undefined
        )
        assert.ok(existsSync(late))
        const probed = conversationRecord({
          sessionId: 'probed',
          sessionFile: makeSession(leads, 'probed', 4),
          dataHome: home,
        })
        const published = () =>
          ['paths', 'conversations', 'incarnations'].map(family =>
            readdirSync(join(namespace, 'gates', family)).toSorted()
          )
        const before = published()
        assert.equal(conversationInUse(observer, probed), false)
        assert.deepEqual(
          published(),
          before,
          'probing a conversation publishes no path, conversation or incarnation gate'
        )
        const activeRecord = conversationRecord({
          sessionId: 'active',
          sessionFile: active,
          dataHome: home,
        })
        assert.equal(
          conversationInUse(observer, activeRecord),
          true,
          'probing detects a conversation held via file gate without creating gates'
        )
        assert.deepEqual(
          published(),
          before,
          'probing a file-gate-held conversation publishes no new gate'
        )
        const releasedRecord = conversationRecord(conversation)
        assert.equal(
          conversationInUse(observer, releasedRecord),
          false,
          'probing an existing released conversation file gate returns false'
        )
        const presence = acquireConversationPresence(observer.paths, probed.identity, 0)
        try {
          assert.equal(conversationInUse(observer, probed), true)
        } finally {
          presence.release()
        }
      } finally {
        observer.close()
      }
    }).pipe(Effect.scoped, Effect.provide(services))
  )
  const quotaHome = join(root, 'quota-home')
  const quotaLeads = join(quotaHome, 'sessions')
  mkdirSync(quotaLeads, { recursive: true })
  for (let index = 0; index <= 540; index++)
    makeSession(quotaLeads, String(index).padStart(3, '0'), 1000 + index)
  assert.equal(
    await Effect.runPromise(
      cleanConversations(quotaHome, namespace).pipe(
        Effect.scoped,
        Effect.provide(
          workStoreLayer(quotaHome, SessionId.make('quota-home')).pipe(
            Layer.provide(NodeServices.layer)
          )
        )
      )
    ),
    41,
    'the production default retains the newest 500 lead conversations across multi-chunk disposal'
  )
  assert.equal(existsSync(join(quotaLeads, '000.jsonl')), false)
  assert.equal(existsSync(join(quotaLeads, '040.jsonl')), false)
  assert.ok(existsSync(join(quotaLeads, '041.jsonl')))

  const discoveryDir = join(root, 'recent-discovery')
  assert.equal(
    await Effect.runPromise(findRecentSession(root, discoveryDir)),
    undefined,
    'missing sessions directory yields no recent session'
  )
  mkdirSync(discoveryDir, { recursive: true })
  assert.equal(
    await Effect.runPromise(findRecentSession(root, discoveryDir)),
    undefined,
    'empty sessions directory yields no recent session'
  )
  const older = join(discoveryDir, 'older.jsonl')
  const leadingNoise = join(discoveryDir, 'leading-noise.jsonl')
  const primitiveFirst = join(discoveryDir, 'primitive-first.jsonl')
  const wrongType = join(discoveryDir, 'wrong-type.jsonl')
  const oversized = join(discoveryDir, 'oversized.jsonl')
  const otherCwd = join(discoveryDir, 'other-cwd.jsonl')
  const ignoredExt = join(discoveryDir, 'newer.txt')
  writeFileSync(
    older,
    `${JSON.stringify({ type: 'session', version: 3, id: 'older', timestamp: '2026-01-01T00:00:00.000Z', cwd: root })}\n`
  )
  writeFileSync(
    leadingNoise,
    `\nnot-json\n${JSON.stringify({ type: 'session', version: 3, id: 'noisy', timestamp: '2026-01-01T00:00:01.000Z', cwd: root })}\n`
  )
  writeFileSync(
    primitiveFirst,
    `"primitive"\n${JSON.stringify({ type: 'session', version: 3, id: 'after-primitive', cwd: root })}\n`
  )
  writeFileSync(
    wrongType,
    `${JSON.stringify({ type: 'message', id: 'msg', cwd: root })}\n${JSON.stringify({ type: 'session', version: 3, id: 'after-msg', cwd: root })}\n`
  )
  writeFileSync(oversized, `${'x'.repeat(1024 * 1024 + 64)}\n`)
  writeFileSync(
    otherCwd,
    `${JSON.stringify({ type: 'session', version: 3, id: 'other', timestamp: '2026-01-01T00:00:05.000Z', cwd: join(root, 'elsewhere') })}\n`
  )
  writeFileSync(
    ignoredExt,
    `${JSON.stringify({ type: 'session', version: 3, id: 'ignored', cwd: root })}\n`
  )
  utimesSync(older, 100, 100)
  utimesSync(leadingNoise, 200, 200)
  utimesSync(primitiveFirst, 250, 250)
  utimesSync(wrongType, 300, 300)
  utimesSync(oversized, 400, 400)
  utimesSync(otherCwd, 500, 500)
  utimesSync(ignoredExt, 600, 600)
  assert.equal(
    await Effect.runPromise(findRecentSession(root, discoveryDir)),
    leadingNoise,
    'findRecentSession skips newer non-session, primitive-leading, oversized, non-jsonl, and other-cwd files while tolerating blank/malformed leading lines'
  )
  console.log(
    'conversation cleanup: the production quota of 500, independent home/category quotas, equal-time filename ordering, active and recovery protection, presence probing without presence publication, durable admission revalidation, unknown entries, malformed files, links and idempotence passed'
  )
} finally {
  rmSync(root, { recursive: true, force: true })
}
