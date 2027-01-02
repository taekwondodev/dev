import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, mkdtempSync, openSync, realpathSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Result from 'effect/Result'
import { native } from '../src/core/native.ts'
import {
  inspectFamily,
  observeFamily,
  processInfo,
  processTable,
  type ObservedProcess,
} from '../src/core/process-family.ts'
import { makeClaims } from './workspace/workspace-check-support.ts'
import { waitUntil } from './wait.ts'

const read = (): Promise<ObservedProcess[]> => Effect.runPromise(processTable)
const report = () => Effect.void
const find = (table: readonly ObservedProcess[], pid: number | undefined) =>
  table.find(item => item.pid === pid)
const stateOf = (pid: number): string =>
  execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()

const { claim, passed } = makeClaims()
const children: ChildProcess[] = []
const start = async (command: string, args: string[], detached: boolean): Promise<ChildProcess> => {
  const child = spawn(command, args, { detached, stdio: ['ignore', 'pipe', 'ignore'] })
  children.push(child)
  await once(child, 'spawn')
  return child
}

try {
  await claim('the current process appears with its parent and a stable birth', async () => {
    const first = find(await read(), process.pid)
    assert.ok(first !== undefined)
    assert.equal(first.parent, process.ppid)
    assert.match(first.birth, /^[1-9][0-9]*\.[0-9]{6}$/)
    assert.equal(find(await read(), process.pid)?.birth, first.birth)
    const direct = await Effect.runPromise(processInfo(process.pid))
    assert.deepEqual(direct, first)
  })

  await claim('a detached child appears as its own group led by itself, owned by us', async () => {
    const child = await start('/bin/sleep', ['30'], true)
    const entry = find(await read(), child.pid)
    assert.ok(entry !== undefined)
    assert.equal(entry.parent, process.pid)
    assert.equal(entry.group, child.pid)
    assert.equal(find(await read(), child.pid)?.birth, entry.birth)
    child.kill('SIGKILL')
    await once(child, 'exit')
  })

  await claim('a zombie is excluded while its parent stays listed', async () => {
    const parent = await start(
      '/usr/bin/perl',
      ['-e', String.raw`$| = 1; $p = fork; exit 0 unless $p; print "$p\n"; sleep 30`],
      true
    )
    const chunks: unknown[] = await once(parent.stdout!, 'data')
    const [chunk] = chunks
    const zombie = Number(String(chunk).trim())
    await waitUntil(
      'the forked child to become a zombie',
      () => stateOf(zombie),
      state => state.startsWith('Z'),
      { attempts: 100, intervalMs: 20 }
    )
    const table = await read()
    assert.equal(find(table, zombie), undefined)
    assert.equal(await Effect.runPromise(processInfo(zombie)), undefined)
    assert.equal(find(table, parent.pid)?.pid, parent.pid)
    assert.equal((await Effect.runPromise(processInfo(parent.pid!)))?.pid, parent.pid)
    parent.kill('SIGKILL')
    await once(parent, 'exit')
    assert.equal(await Effect.runPromise(processInfo(parent.pid!)), undefined)
  })

  await claim('a shell family is observed alive and then observed gone', async () => {
    const child = await start('/bin/sh', ['-c', 'sleep 30 & wait'], true)
    const root = find(
      await waitUntil(
        'the shell to start its background sleep',
        read,
        table => table.some(item => item.parent === child.pid),
        { attempts: 100, intervalMs: 20 }
      ),
      child.pid
    )
    assert.ok(root !== undefined)
    const alive = await Effect.runPromise(
      observeFamily(
        { pid: child.pid, root, known: [root], reported: undefined },
        { rootExited: false, report }
      )
    )
    assert.ok(alive.known.length >= 2)
    process.kill(-root.pid, 'SIGKILL')
    await once(child, 'exit')
    let gone = alive
    await waitUntil(
      'the killed family to be observed gone',
      async () => {
        gone = await Effect.runPromise(observeFamily(gone, { rootExited: true, report }))
        return gone.known
      },
      known => known.length === 0,
      { attempts: 100, intervalMs: 20 }
    )
  })

  await claim(
    'observeFamily tracks a surviving descendant after root exit, detects reused or malformed root births, excludes mismatched known PIDs and propagates ownedProcessFamily failures',
    async () => {
      const parent = spawn('/bin/sh', ['-c', 'sleep 30 & echo $!; read dummy'], {
        detached: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      })
      children.push(parent)
      const stdoutChunk = once(parent.stdout, 'data')
      const parentExit = once(parent, 'exit')
      await once(parent, 'spawn')
      let descendantPid: number | undefined
      try {
        const [chunk] = (await stdoutChunk) as unknown[]
        descendantPid = Number(String(chunk).trim())
        const root = await Effect.runPromise(processInfo(parent.pid!))
        assert.ok(root !== undefined)
        parent.stdin.end()
        await parentExit
        const survived = await Effect.runPromise(
          observeFamily(
            { pid: root.pid, root, known: [root], reported: undefined },
            { rootExited: true, report }
          )
        )
        assert.ok(survived.known.some(item => item.pid === descendantPid))
        process.kill(descendantPid, 'SIGKILL')
        await waitUntil(
          'the surviving descendant to exit',
          async () => {
            const next = await Effect.runPromise(
              observeFamily(survived, { rootExited: true, report })
            )
            return next.known
          },
          known => known.length === 0,
          { attempts: 100, intervalMs: 20 }
        )
      } finally {
        parent.stdin.end()
        if (descendantPid !== undefined && Number.isInteger(descendantPid))
          try {
            process.kill(descendantPid, 'SIGKILL')
          } catch {}
      }

      const self = await Effect.runPromise(processInfo(process.pid))
      if (self === undefined) throw new Error('missing self process')
      const assertBadBirthRejected = async (badBirth: string) => {
        const reused = await Effect.runPromise(
          Effect.result(
            observeFamily(
              {
                pid: process.pid,
                root: { ...self, birth: badBirth },
                known: [],
                reported: undefined,
              },
              { rootExited: false, report }
            )
          )
        )
        assert.ok(Result.isFailure(reused), `expected PID reuse failure for ${badBirth}`)
        assert.equal(reused.failure._tag, 'ProcessObservationLost')
      }
      for (const badBirth of ['1.000000', 'corrupted', '1700000000.123', '1700000000.'])
        await assertBadBirthRejected(badBirth)

      const pidUndefinedReused = await Effect.runPromise(
        Effect.result(
          observeFamily(
            {
              pid: undefined,
              root: { ...self, birth: '1.000000' },
              known: [],
              reported: undefined,
            },
            { rootExited: false, report }
          )
        )
      )
      assert.ok(Result.isFailure(pidUndefinedReused))
      assert.equal(pidUndefinedReused.failure._tag, 'ProcessObservationLost')

      const blockedKnown = await Effect.runPromise(
        observeFamily(
          {
            pid: 999_999,
            root: undefined,
            known: [{ ...self, birth: '1.000000' }],
            reported: undefined,
          },
          { rootExited: true, report }
        )
      )
      assert.deepEqual(blockedKnown.known, [])

      const addon = native()
      const original = Object.getOwnPropertyDescriptor(addon, 'ownedProcessFamily')!
      Object.defineProperty(addon, 'ownedProcessFamily', {
        ...original,
        value: () => {
          throw new Error('fixture ownedProcessFamily failure')
        },
      })
      try {
        const failed = await Effect.runPromise(
          Effect.result(
            observeFamily(
              { pid: process.pid, root: self, known: [self], reported: undefined },
              { rootExited: false, report }
            )
          )
        )
        assert.ok(Result.isFailure(failed))
        assert.equal(failed.failure._tag, 'ProcessObservationLost')
        assert.match(failed.failure.message, /fixture ownedProcessFamily failure/)
      } finally {
        Object.defineProperty(addon, 'ownedProcessFamily', original)
      }
    }
  )

  await claim(
    'a failed native read is reported and the next read observes processes again',
    async () => {
      const addon = native()
      const original = Object.getOwnPropertyDescriptor(addon, 'processTable')!
      Object.defineProperty(addon, 'processTable', {
        ...original,
        value: () => {
          throw new Error('fixture process table failure')
        },
      })
      try {
        const result = await Effect.runPromise(Effect.result(processTable))
        assert.ok(Result.isFailure(result))
        assert.equal(result.failure._tag, 'ProcessObservationLost')
        assert.match(result.failure.message, /fixture process table failure/)
      } finally {
        Object.defineProperty(addon, 'processTable', original)
      }
      assert.equal(find(await read(), process.pid)?.pid, process.pid)
    }
  )

  await claim(
    'inspectFamily reports process name, CPU time, network sockets and redirected stdout regular files without command arguments',
    async () => {
      const server = await new Promise<{
        readonly port: number
        readonly close: () => Promise<void>
      }>((resolveServer, rejectServer) => {
        const listener = createServer(socket => {
          socket.resume()
        })
        listener.once('error', rejectServer)
        listener.listen(0, '127.0.0.1', () => {
          const address = listener.address()
          if (address === null || typeof address === 'string') {
            rejectServer(new Error('unexpected address'))
            return
          }
          resolveServer({
            port: address.port,
            close: () =>
              new Promise<void>(resolveClose => {
                listener.close(() => resolveClose())
              }),
          })
        })
      })
      const directory = mkdtempSync(join(tmpdir(), 'dev-inspect-family-'))
      const redirectedPath = join(directory, 'redirected.log')
      const outFd = openSync(redirectedPath, 'w', 0o600)
      const child = spawn(
        process.execPath,
        [
          '-e',
          `const net = require('node:net'); net.connect(${server.port}, '127.0.0.1', () => { console.log('connected'); }); setInterval(() => {}, 1e6);`,
        ],
        { detached: true, stdio: ['ignore', outFd, 'ignore'] }
      )
      closeSync(outFd)
      children.push(child)
      try {
        await once(child, 'spawn')
        assert.ok(child.pid !== undefined)
        const root = await Effect.runPromise(processInfo(child.pid))
        assert.ok(root !== undefined)
        const observed = await waitUntil(
          'child process inspection with open socket and redirected stdout',
          () =>
            Effect.runPromise(
              inspectFamily({ pid: child.pid, root, known: [root] }, { rootExited: false })
            ),
          current => {
            const proc = current.processes.find(item => item.pid === child.pid)
            return proc !== undefined && proc.networkSockets >= 1
          },
          { attempts: 100, intervalMs: 50 }
        )
        const proc = observed.processes.find(item => item.pid === child.pid)
        assert.ok(proc !== undefined)
        assert.equal(proc.name, 'node')
        assert.ok(proc.cpuNs > 0)
        assert.ok(proc.networkSockets >= 1)
        const canonical = realpathSync(redirectedPath)
        assert.ok(
          observed.outputFiles.some(file => file.path === canonical),
          `expected ${canonical} in ${JSON.stringify(observed.outputFiles)}`
        )
        const reused = await Effect.runPromise(
          Effect.result(
            inspectFamily(
              { pid: child.pid, root: { ...root, birth: '1.000000' }, known: [] },
              { rootExited: false }
            )
          )
        )
        assert.ok(Result.isFailure(reused))
        assert.equal(reused.failure._tag, 'ProcessObservationLost')
      } finally {
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {}
        }
        await server.close()
        rmSync(directory, { recursive: true, force: true })
      }
    }
  )

  console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
} finally {
  for (const child of children) {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL')
        continue
      } catch {}
    }
    child.kill('SIGKILL')
  }
}
