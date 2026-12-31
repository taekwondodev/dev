import assert from 'node:assert/strict'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Result from 'effect/Result'
import {
  asAttemptId,
  asGenerationId,
  asSessionId,
  asTaskId,
  type WorkPersistenceError,
} from '../../src/work/domain.ts'
import { isRecordUnavailable, WorkStore, workStoreLayer } from '../../src/work/store.ts'
import { makeClaims } from '../workspace/workspace-check-support.ts'

const root = mkdtempSync(join(tmpdir(), 'dev-work-store-'))
const { claim, passed } = makeClaims()
const unavailable = (result: Result.Result<unknown, WorkPersistenceError>): boolean =>
  Result.isFailure(result) && isRecordUnavailable(result.failure)
try {
  await claim(
    'current attempt records round-trip; unknown fields are refused on write and read without rewriting stored payloads',
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const sessionId = asSessionId('schema-check')
          const store = yield* WorkStore
          const record = yield* store.create(asAttemptId('00000000-0000-0000-0000-000000000001'), {
            kind: 'process',
            cwd: root,
            controllerPid: process.pid,
            owner: {
              sessionId,
              taskId: asTaskId('schema-check'),
              generation: asGenerationId('schema-check'),
            },
          })
          assert.deepEqual(yield* store.read(record.id), record)
          for (const extra of [
            { unexpected: true },
            { owner: { ...record.owner, unexpected: true } },
            { selection: { harness: 'pi' as const, unexpected: true } },
          ]) {
            const candidate = { ...record, revision: record.revision + 1, ...extra }
            const result = yield* Effect.result(store.save(candidate))
            assert.equal(result._tag, 'Failure')
            assert.deepEqual(yield* store.read(record.id), record)
          }
          const db = yield* Effect.acquireRelease(
            Effect.sync(() => new DatabaseSync(join(root, 'work', 'attempts.sqlite'))),
            connection => Effect.sync(() => connection.close())
          )
          const payload = JSON.stringify({
            ...record,
            owner: { ...record.owner, unexpected: true },
          })
          yield* Effect.sync(() => {
            db.prepare('UPDATE attempts SET payload=? WHERE id=?').run(payload, record.id)
          })
          assert.equal((yield* Effect.result(store.read(record.id)))._tag, 'Failure')
          assert.ok(unavailable(yield* Effect.result(store.saveResult(record.id, 'blocked'))))
          assert.ok(unavailable(yield* Effect.result(store.readLog(record.id, 'stdout'))))
          const listed = yield* store.list
          assert.deepEqual(listed.records, [])
          assert.deepEqual(
            listed.unavailable.map(item => item.id),
            [record.id]
          )
          assert.ok(listed.unavailable[0]?.error)
          assert.equal(
            db.prepare('SELECT payload FROM attempts WHERE id=?').get(record.id)?.payload,
            payload
          )
          yield* Effect.sync(() => {
            db.prepare('UPDATE attempts SET revision=-1 WHERE id=?').run(record.id)
          })
          const corruptSave = yield* Effect.result(
            store.save({ ...record, revision: record.revision + 1 })
          )
          assert.equal(corruptSave._tag, 'Failure')
          assert.equal(corruptSave.failure.code, 'corrupt-database')
        }).pipe(
          Effect.scoped,
          Effect.provide(
            workStoreLayer(root, asSessionId('schema-check')).pipe(
              Layer.provide(NodeFileSystem.layer)
            )
          )
        )
      )
  )
  await claim(
    'completed attempts expire seven days after completion and beyond the newest 64; active and unresolved attempts remain and expired logs are removed',
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const home = join(root, 'retention')
          const sessionId = asSessionId('retention-check')
          const store = yield* WorkStore
          const now = yield* Clock.currentTimeMillis
          const minute = 60 * 1000
          const day = 24 * 60 * minute
          const start = (serial: number) =>
            store.create(
              asAttemptId(`00000000-0000-0000-0000-${String(serial).padStart(12, '0')}`),
              {
                kind: 'process',
                cwd: home,
                controllerPid: process.pid,
                owner: {
                  sessionId,
                  taskId: asTaskId(`retention-${serial}`),
                  generation: asGenerationId('retention-check'),
                },
              }
            )
          const completeAt = Effect.fnUntraced(function* (serial: number, completedAt: number) {
            const record = yield* start(serial)
            yield* store.save({ ...record, revision: 1, status: 'completed', completedAt })
            return record.id
          })
          const logDirectory = (id: string) => join(home, 'work', 'attempts', id)
          const listedIds = Effect.map(store.list, listed =>
            listed.records.map(record => record.id).toSorted()
          )

          const active = (yield* start(1)).id
          const unresolved = yield* start(2)
          yield* store.save({
            ...unresolved,
            revision: 1,
            status: 'unknown',
            completedAt: undefined,
          })
          const expired = yield* completeAt(3, now - 8 * day)
          const sixDaysOld = yield* completeAt(4, now - 6 * day)
          assert.deepEqual(yield* listedIds, [active, unresolved.id, sixDaysOld])
          assert.ok(unavailable(yield* Effect.result(store.read(expired))))
          assert.equal(existsSync(logDirectory(expired)), false)
          assert.equal(existsSync(logDirectory(sixDaysOld)), true)

          const newest: string[] = []
          for (let index = 0; index < 64; index += 1)
            newest.push(yield* completeAt(100 + index, now - (index + 1) * minute))
          assert.deepEqual(yield* listedIds, [active, unresolved.id, ...newest].toSorted())
          assert.ok(unavailable(yield* Effect.result(store.read(sixDaysOld))))
          assert.equal(existsSync(logDirectory(sixDaysOld)), false)
          assert.equal(existsSync(logDirectory(active)), true)
          const recoveryFile = join(home, 'child-sessions', 'recovery.jsonl')
          const recoveryId = yield* Effect.gen(function* () {
            const recoveryStore = yield* WorkStore
            const recovery = yield* recoveryStore.create(
              asAttemptId('00000000-0000-0000-0000-000000000005'),
              {
                kind: 'agent',
                cwd: home,
                controllerPid: process.pid,
                owner: {
                  sessionId: asSessionId('recovery-check'),
                  taskId: asTaskId('recovery'),
                  generation: asGenerationId('retention-check'),
                },
              }
            )
            yield* recoveryStore.save({
              ...recovery,
              revision: 1,
              status: 'unknown',
              completedAt: undefined,
              sessionFile: recoveryFile,
            })
            return recovery.id
          }).pipe(
            Effect.provide(
              workStoreLayer(home, asSessionId('recovery-check')).pipe(
                Layer.provide(NodeFileSystem.layer)
              )
            )
          )
          yield* store.save({
            ...unresolved,
            revision: 2,
            status: 'completed',
            completedAt: now,
          })
          const clock = yield* Clock.Clock
          const references = yield* store.maintain.pipe(
            Effect.provideService(Clock.Clock, {
              currentTimeMillis: Effect.succeed(now + 8 * day),
              currentTimeMillisUnsafe: () => now + 8 * day,
              currentTimeNanos: clock.currentTimeNanos,
              currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
              monotonicTimeNanos: clock.monotonicTimeNanos,
              monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
              sleep: duration => clock.sleep(duration),
            })
          )
          assert.deepEqual(references.sessionIds.toSorted(), ['recovery-check', 'retention-check'])
          assert.deepEqual(references.files, [recoveryFile])
          for (const id of [...newest, unresolved.id])
            assert.equal(existsSync(logDirectory(id)), false)
          for (const id of [active, recoveryId]) assert.ok(existsSync(logDirectory(id)))
          assert.deepEqual(yield* listedIds, [active])
        }).pipe(
          Effect.scoped,
          Effect.provide(
            workStoreLayer(join(root, 'retention'), asSessionId('retention-check')).pipe(
              Layer.provide(NodeFileSystem.layer)
            )
          )
        )
      )
  )
  await claim(
    'log paging ends with a null nextOffset at the end of the stream, also for the default tail and offsets beyond the end',
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const home = join(root, 'paging')
          const store = yield* WorkStore
          const record = yield* store.create(asAttemptId('00000000-0000-0000-0000-000000000002'), {
            kind: 'process',
            command: 'npm run check',
            cwd: home,
            controllerPid: process.pid,
            owner: {
              sessionId: asSessionId('paging-check'),
              taskId: asTaskId('paging-check'),
              generation: asGenerationId('paging-check'),
            },
          })
          assert.equal((yield* store.read(record.id)).command, 'npm run check')
          const content = 'abcdefghij'
          writeFileSync(store.logPath(record.id, 'stdout'), content)
          const page = (offset?: number) => store.readLog(record.id, 'stdout', offset, 4)

          const first = yield* page(0)
          assert.deepEqual([first.text, first.truncated, first.nextOffset], ['abcd', true, 4])
          const second = yield* page(4)
          assert.deepEqual([second.text, second.truncated, second.nextOffset], ['efgh', true, 8])
          const last = yield* page(8)
          assert.deepEqual([last.text, last.truncated, last.nextOffset], ['ij', true, null])
          const beyond = yield* page(content.length)
          assert.deepEqual([beyond.text, beyond.nextOffset], ['', null])
          const tail = yield* page()
          assert.deepEqual([tail.text, tail.truncated, tail.nextOffset], ['ghij', true, null])
          const whole = yield* store.readLog(record.id, 'stdout', 0, 64)
          assert.deepEqual([whole.text, whole.truncated, whole.nextOffset], [content, false, null])
        }).pipe(
          Effect.scoped,
          Effect.provide(
            workStoreLayer(join(root, 'paging'), asSessionId('paging-check')).pipe(
              Layer.provide(NodeFileSystem.layer)
            )
          )
        )
      )
  )
  await claim('a corrupt database is refused and left as found, not rebuilt', () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const home = join(root, 'corrupt')
        const databasePath = join(home, 'work', 'attempts.sqlite')
        const garbage = Buffer.from('not a database '.repeat(512))
        mkdirSync(dirname(databasePath), { recursive: true })
        writeFileSync(databasePath, garbage)
        const refusal = yield* Effect.flip(
          Layer.build(workStoreLayer(home, asSessionId('corrupt-check')))
        )
        assert.equal(refusal.message, 'Saved runs database is corrupt')
        assert.deepEqual(readFileSync(databasePath), garbage)
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer))
    )
  )
  await claim(
    'permission errors on saved runs storage report access failure with their OS code, while symlinked paths still report unsafe-path',
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const deniedHome = join(root, 'denied')
          const attemptsDir = join(deniedHome, 'work', 'attempts')
          mkdirSync(attemptsDir, { recursive: true })
          const { mode } = statSync(attemptsDir)
          chmodSync(attemptsDir, 0o000)
          let deniedFailure: WorkPersistenceError
          try {
            deniedFailure = yield* Effect.flip(
              Layer.build(workStoreLayer(deniedHome, asSessionId('denied-check')))
            )
          } finally {
            chmodSync(attemptsDir, mode)
          }
          assert.equal(deniedFailure.code, 'EACCES')
          assert.equal(deniedFailure.message, 'Could not access saved runs')

          const linkedHome = join(root, 'linked')
          const targetDir = join(root, 'linked-target')
          mkdirSync(join(linkedHome, 'work'), { recursive: true })
          mkdirSync(targetDir, { recursive: true })
          symlinkSync(targetDir, join(linkedHome, 'work', 'attempts'))
          const linkedFailure = yield* Effect.flip(
            Layer.build(workStoreLayer(linkedHome, asSessionId('linked-check')))
          )
          assert.equal(linkedFailure.code, 'unsafe-path')
          assert.equal(linkedFailure.message, 'Unsafe path for saved runs')
        }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer))
      )
  )
  console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
} finally {
  rmSync(root, { recursive: true, force: true })
}
