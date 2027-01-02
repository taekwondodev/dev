import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, renameSync, symlinkSync } from 'node:fs'
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import * as Effect from 'effect/Effect'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { workOwnerLayer } from '../../src/work/controller.ts'
import { classifyWriteDestination } from '../../src/workspace/paths.ts'
import { deferred, makeClaims, ownerEffect } from './workspace-check-support.ts'
import { waitUntil, within } from '../wait.ts'
import { openLifecycle, openShell } from './workspace-test-lifecycle.ts'
import { makeNativeWrites } from '../../src/workspace/native-write.ts'
import {
  WorkspaceError,
  type WorkspaceAttachment,
  type WorkspaceExecutionFact,
  type WorkspaceView,
} from '../../src/workspace/domain.ts'
import type { AttemptView } from '../../src/work/domain.ts'

const exec = promisify(execFile)

const withReport = (
  base: WorkspaceAttachment,
  reportExecution: WorkspaceAttachment['reportExecution']
): WorkspaceAttachment => ({
  get binding() {
    return base.binding
  },
  get delegatedCwds() {
    return base.delegatedCwds
  },
  authorize: operation => base.authorize(operation),
  authorizeWriter: (operation, paused) => base.authorizeWriter(operation, paused),
  select: selection => base.select(selection),
  isolate: target => base.isolate(target),
  handoff: (transition, replace) => base.handoff(transition, replace),
  canContinue: base.canContinue,
  close: base.close,
  reportExecution,
})
const lost = (message: string) => new WorkspaceError({ outcome: 'unavailable', message })
const unexpectedHandoff = (): never => assert.fail('no process check expects a workspace handoff')
const initCheckout = async (path: string): Promise<void> => {
  await mkdir(path, { mode: 0o700 })
  await exec('git', ['init', '--quiet', path])
  await writeFile(join(path, 'tracked.txt'), 'preserve this file\n')
  await exec('git', ['-C', path, 'add', 'tracked.txt'])
  await exec('git', [
    '-C',
    path,
    '-c',
    'user.name=Workspace Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '-m',
    'Fixture',
  ])
}
const replaceCheckout = (path: string): void => {
  renameSync(path, `${path}.replaced`)
  symlinkSync(`${path}.replaced`, path)
}
const root = await realpath(await mkdtemp(join(tmpdir(), 'dev-workspace-process-')))
const { claim, passed } = makeClaims()
try {
  const cwd = join(root, 'repository')
  const dataHome = join(root, 'runtime')
  await initCheckout(cwd)
  await mkdir(dataHome, { mode: 0o700 })
  const authority = await openLifecycle({ root: join(root, 'authority') })
  const sessionId = randomUUID()
  const sessionFile = join(dataHome, 'conversation.jsonl')
  await writeFile(sessionFile, '', { mode: 0o600 })
  let attachment = await authority.attach({
    cwd,
    conversation: { sessionId, sessionFile, dataHome },
  })
  try {
    const admission = await attachment.authorize({ kind: 'write' })
    assert.equal(admission.kind, 'ready', 'first writer keeps the checkout')
    if (admission.kind !== 'ready') throw new Error('Unexpected fixture handoff')
    const checkoutGrant = admission.grant
    assert.equal(checkoutGrant.cwd, cwd)
    const checkoutScope = { checkout: cwd, authorityRoot: authority.effect.root }
    const validatePath = async (path: string) => classifyWriteDestination(checkoutScope, cwd, path)
    await claim(
      'native writes classify external aliases and other repositories, redirect other worktrees of the bound repository, and refuse traversal and metadata paths',
      async () => {
        await validatePath('new/directory/file.txt')
        assert.deepEqual(await validatePath('@types/global.d.ts'), {
          kind: 'workspace',
          operand: join(cwd, '@types/global.d.ts'),
          path: join(cwd, '@types/global.d.ts'),
        })
        assert.deepEqual(await validatePath('会議\u3000メモ.md'), {
          kind: 'workspace',
          operand: join(cwd, '会議\u3000メモ.md'),
          path: join(cwd, '会議\u3000メモ.md'),
        })
        await assert.rejects(validatePath('../escape.txt'), /traverse/)
        for (const path of ['~/escape.txt', 'file:///escape.txt'])
          await assert.rejects(validatePath(path), /literal/)
        await assert.rejects(validatePath('.git/config'), /administrative/)
        const outside = join(root, 'outside')
        await mkdir(outside)
        await symlink(outside, join(cwd, 'escape'))
        assert.deepEqual(await validatePath('escape/file.txt'), {
          kind: 'external',
          operand: join(cwd, 'escape', 'file.txt'),
          path: join(outside, 'file.txt'),
        })
        assert.deepEqual(await validatePath(join(outside, 'new', 'file.txt')), {
          kind: 'external',
          operand: join(outside, 'new', 'file.txt'),
          path: join(outside, 'new', 'file.txt'),
        })
        await assert.rejects(
          validatePath(join(authority.effect.root, 'catalog.sqlite')),
          /Dev private storage/
        )
        await assert.rejects(
          validatePath(join(outside, '.dev', 'coordination', 'installation.lock')),
          /Dev private storage/
        )
        const foreign = join(root, 'foreign')
        await exec('git', ['init', '--quiet', foreign])
        assert.deepEqual(await validatePath(join(foreign, 'missing', 'file.txt')), {
          kind: 'foreign',
          operand: join(foreign, 'missing', 'file.txt'),
          path: join(foreign, 'missing', 'file.txt'),
          checkout: foreign,
        })
        const linked = join(root, 'linked')
        await exec('git', ['-C', cwd, 'worktree', 'add', '--quiet', '--detach', linked, 'HEAD'])
        const nestedLinked = join(cwd, '.dev', 'worktrees', 'nested')
        await mkdir(join(cwd, '.dev', 'worktrees'), { recursive: true })
        await exec('git', [
          '-C',
          cwd,
          'worktree',
          'add',
          '--quiet',
          '--detach',
          nestedLinked,
          'HEAD',
        ])
        for (const worktree of [linked, nestedLinked]) {
          await assert.rejects(validatePath(join(worktree, 'tracked.txt')), error => {
            const message = String((error as Error).message)
            return (
              /another worktree of this repository/.test(message) &&
              message.includes(`instead: ${join(cwd, 'tracked.txt')}`)
            )
          })
          await assert.rejects(validatePath(join(worktree, 'new', 'file.txt')), error => {
            const message = String((error as Error).message)
            return (
              /another worktree of this repository/.test(message) &&
              message.includes('new/file.txt does not exist in the current checkout') &&
              message.includes(`write ${join(cwd, 'new', 'file.txt')}`)
            )
          })
        }
        await writeFile(join(outside, 'HEAD'), 'ordinary configuration')
        await mkdir(join(outside, 'refs'))
        assert.equal((await validatePath(join(outside, 'file.txt'))).kind, 'external')
        await writeFile(join(cwd, 'HEAD'), 'ordinary project file')
        await mkdir(join(cwd, 'refs'))
        await mkdir(join(cwd, 'objects'))
        assert.equal((await validatePath('ordinary.txt')).kind, 'workspace')
        const bare = join(root, 'bare')
        await exec('git', ['init', '--bare', '--quiet', bare])
        await assert.rejects(validatePath(join(bare, 'config')), /administrative/)
        await symlink(foreign, join(outside, 'foreign-alias'))
        assert.equal(
          (await validatePath(join(outside, 'foreign-alias', 'file.txt'))).kind,
          'foreign'
        )
        await writeFile(join(outside, 'file-parent'), 'sentinel')
        await assert.rejects(
          validatePath(join(outside, 'file-parent', 'child')),
          /Write path parent is not a directory/
        )
        const unreadable = join(outside, 'unreadable')
        await mkdir(unreadable, { mode: 0o000 })
        try {
          await assert.rejects(validatePath(join(unreadable, 'file')), /EACCES/)
        } finally {
          await chmod(unreadable, 0o700)
        }

        for (const path of ['escape/../file.txt', 'escape/../../file.txt', './escape/../file.txt'])
          await assert.rejects(validatePath(path), /traverse/)
        assert.ok(!existsSync(join(outside, 'file.txt')))
        await link(join(cwd, 'tracked.txt'), join(cwd, 'hardlink.txt'))
        for (const stray of [join(cwd, 'nested'), join(linked, 'stray-git')]) {
          await mkdir(join(stray, '.git'), { recursive: true })
          await assert.rejects(validatePath(join(stray, 'file.txt')), error => {
            const message = String((error as Error).message)
            return (
              message.includes(`unrecognized .git entry (${stray})`) &&
              message.includes('remove or move that .git entry, or write a path outside it')
            )
          })
          await mkdir(join(stray, '.git', 'objects'), { recursive: true })
          await writeFile(join(stray, '.git', 'HEAD'), 'ref: refs/heads/main\n')
          await assert.rejects(validatePath(join(stray, 'file.txt')), error => {
            const message = String((error as Error).message)
            return (
              message.includes(`unrecognized .git entry (${stray})`) &&
              message.includes('remove or move that .git entry, or write a path outside it')
            )
          })
        }
        const nestedClone = join(cwd, 'nested-clone')
        await exec('git', ['init', '--quiet', nestedClone])
        assert.deepEqual(await validatePath('nested-clone/file.txt'), {
          kind: 'foreign',
          operand: join(nestedClone, 'file.txt'),
          path: join(nestedClone, 'file.txt'),
          checkout: nestedClone,
        })
        assert.deepEqual(await validatePath('hardlink.txt'), {
          kind: 'workspace',
          operand: join(cwd, 'hardlink.txt'),
          path: join(cwd, 'hardlink.txt'),
        })
      }
    )
    const delegatedGrant = await claim(
      'managed allocation does not execute checkout hooks',
      async () => {
        const hookMarker = join(root, 'checkout-hook-ran')
        await writeFile(
          join(cwd, '.git', 'hooks', 'post-checkout'),
          `#!/bin/sh\nprintf unsafe > ${JSON.stringify(hookMarker)}\n`,
          { mode: 0o700 }
        )
        const delegated = await attachment.authorize({ kind: 'delegated-write' })
        assert.equal(delegated.kind, 'ready')
        if (delegated.kind !== 'ready') throw new Error('Unexpected delegated handoff')
        assert.equal(delegated.grant.origin, 'managed')
        assert.equal(delegated.grant.taskId, checkoutGrant.taskId)
        assert.notEqual(delegated.grant.workspaceId, checkoutGrant.workspaceId)
        await assert.rejects(
          readFile(hookMarker),
          { code: 'ENOENT' },
          'managed allocation must not invoke uninstrumented checkout hooks'
        )
        return delegated.grant
      }
    )
    await attachment.close()
    attachment = await authority.attach({
      cwd: delegatedGrant.cwd,
      conversation: { sessionId, sessionFile, dataHome },
      selection: {
        taskId: delegatedGrant.taskId!,
        workspaceId: delegatedGrant.workspaceId,
      },
    })
    const resumed = await attachment.authorize({ kind: 'write' })
    assert.equal(resumed.kind, 'ready')
    if (resumed.kind !== 'ready') throw new Error('Unexpected resume handoff')
    const { grant } = resumed

    const outcome = deferred<AttemptView>()
    const runtime = ManagedRuntime.make(
      workOwnerLayer({
        dataHome,
        cwd: grant.cwd,
        sessionId,
        profile: 'fixture',
        workspace: {
          lifecycle: authority.effect,
          attachment: attachment.effect,
          requestHandoff: unexpectedHandoff,
        },
        onOutcome: attempt => outcome.resolve(attempt),
      })
    )
    try {
      const descendantMarker = join(root, 'descendant-finished')
      const { started, terminal } = await claim(
        'actual WorkOwner process runs in a resumed managed workspace after durable launch barriers, with separate task/use attribution and retrievable logs',
        async () => {
          const launched = await runtime.runPromise(
            ownerEffect(owner =>
              owner.startProcess({
                taskId: 'controller-local-key',
                command: `(sleep 0.35; printf done > ${JSON.stringify(descendantMarker)}) & printf "real process output\\n"`,
              })
            )
          )
          assert.equal(launched.cwd, grant.cwd)
          assert.equal(launched.workflowTaskId, grant.taskId)
          assert.notEqual(launched.workflowTaskId, launched.owner.taskId)
          assert.equal(launched.workspaceId, grant.workspaceId)
          assert.ok(launched.workspaceUseId)
          assert.notEqual(launched.workspaceUseId, grant.useId)
          const finished = await within(outcome.promise, 20000, 'a process outcome')
          assert.equal(finished.status, 'completed')
          const log = await runtime.runPromise(
            ownerEffect(owner => owner.readLog({ id: finished.id, stream: 'stdout' }))
          )
          assert.match(log.text ?? '', /real process output/)
          assert.equal(await readFile(join(cwd, 'tracked.txt'), 'utf8'), 'preserve this file\n')
          const withLogs = (await authority.inspect({ taskId: grant.taskId }))
            .find(view => view.workspaceId === grant.workspaceId)
            ?.uses.find(use => use.id === launched.workspaceUseId)
          assert.equal(withLogs?.logsAvailable, true)
          assert.equal(withLogs?.execution?.logs, log.path)
          await rm(log.path)
          const expired = (await authority.inspect({ taskId: grant.taskId }))
            .find(view => view.workspaceId === grant.workspaceId)
            ?.uses.find(use => use.id === launched.workspaceUseId)
          assert.equal(expired?.logsAvailable, false)
          assert.equal(expired?.stage, 'quiescent')
          return { started: launched, terminal: finished }
        }
      )
      await claim(
        'a shell use ends only after its backgrounded same-group descendant is observed gone, and the checkout stays writable',
        async () => {
          assert.equal(terminal.status, 'completed')
          assert.equal(
            await readFile(descendantMarker, 'utf8'),
            'done',
            'the use must outlive the shell until its backgrounded descendant is observed gone'
          )
          const settledUse = (await authority.inspect({ taskId: grant.taskId }))
            .find(view => view.workspaceId === grant.workspaceId)
            ?.uses.find(use => use.id === started.workspaceUseId)
          assert.equal(settledUse?.effect, 'opaque')
          assert.equal(settledUse?.stage, 'quiescent')
          assert.match(settledUse?.reason ?? '', /tracked descendants stopped/)
          const next = await attachment.authorize({ kind: 'write' })
          assert.equal(next.kind, 'ready', 'observed cessation leaves the checkout writable')
        }
      )
    } finally {
      await runtime.dispose()
    }

    const observedShellPids = new Set<number>()
    const trackedShellAttachment = withReport(attachment.effect, (reported, fact) =>
      attachment.effect.reportExecution(reported, fact).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (fact.kind === 'observed')
              for (const proc of fact.processes) observedShellPids.add(proc.pid)
          })
        )
      )
    )
    const shell = await openShell(async shellCwd => {
      const writer = await attachment.authorize({ kind: 'write', cwd: shellCwd })
      if (writer.kind !== 'ready') throw new Error('Unexpected shell handoff')
      return { attachment: trackedShellAttachment, grant: writer.grant }
    })
    const shellUses = async () =>
      (await authority.inspect({ taskId: grant.taskId }))
        .flatMap(view => view.uses)
        .filter(use => use.effect === 'opaque' && use.execution?.taskKey === 'lead-shell')
    const trackShellUses = async () => {
      const before = new Set((await shellUses()).map(use => use.id))
      return (expectedNew = 1) =>
        waitUntil(
          `${expectedNew} new shell use(s) to settle`,
          async () => (await shellUses()).filter(use => !before.has(use.id)),
          uses => uses.length === expectedNew && uses.every(use => use.stage === 'quiescent'),
          { attempts: 60 }
        )
    }
    const settledUse = (taskKey: string) =>
      waitUntil(
        `the ${taskKey} use to settle`,
        async () =>
          (await authority.inspect({ taskId: grant.taskId }))
            .flatMap(view => view.uses)
            .find(item => item.execution?.taskKey === taskKey),
        (use): use is WorkspaceView['uses'][number] =>
          use?.stage === 'quiescent' || use?.stage === 'unknown',
        { attempts: 60 }
      )
    const silent = { onData: () => undefined }
    try {
      await claim(
        'a lead shell returns its output and exit status when the shell exits, and its use ends only after a backgrounded descendant is observed gone',
        async () => {
          const waitSettled = await trackShellUses()
          let output = ''
          const lateMarker = join(root, 'shell-late')
          const lateRelease = join(root, 'shell-late-release')
          const result = await shell.operations.exec(
            `printf visible; (while [ ! -f ${JSON.stringify(lateRelease)} ]; do sleep 0.05; done; printf late > ${JSON.stringify(lateMarker)}) & exit 3`,
            grant.cwd,
            { onData: data => (output += data.toString()) }
          )
          assert.equal(result.exitCode, 3)
          assert.equal(output, 'visible')
          assert.ok(!existsSync(lateMarker), 'the command returns when the shell exits')
          const live = await shellUses()
          assert.equal(live.length, 1)
          assert.notEqual(
            live[0]?.stage,
            'quiescent',
            'the backgrounded descendant keeps the use live'
          )
          await writeFile(lateRelease, '')
          const [ended] = await waitSettled(1)
          assert.equal(await readFile(lateMarker, 'utf8'), 'late')
          assert.match(ended?.reason ?? '', /observed gone/)
        }
      )

      await claim(
        'after the shell exits, its process group stays observed until empty, even when a member was reparented away',
        async () => {
          const waitSettled = await trackShellUses()
          const orphanMarker = join(root, 'shell-orphan')
          const orphanPidFile = join(root, 'shell-orphan-pid')
          const orphanRelease = join(root, 'shell-orphan-release')
          let orphanPid: number | undefined
          try {
            const beforeIds = new Set((await shellUses()).map(use => use.id))
            await shell.operations.exec(
              `( ( sh -c 'printf "%s" "$$" > ${JSON.stringify(orphanPidFile)}; while [ ! -f ${JSON.stringify(orphanRelease)} ]; do sleep 0.02; done; printf orphan > ${JSON.stringify(orphanMarker)}' & ) ; exit 0 ) &`,
              grant.cwd,
              silent
            )
            orphanPid = await waitUntil(
              'reparented grandchild PID file to appear',
              async () => {
                if (!existsSync(orphanPidFile)) return undefined
                const text = (await readFile(orphanPidFile, 'utf8')).trim()
                const pid = Number(text)
                return Number.isInteger(pid) && pid > 0 ? pid : undefined
              },
              (pid): pid is number => pid !== undefined,
              { attempts: 100, intervalMs: 20 }
            )
            await waitUntil(
              'reparented grandchild to be observed in shell process family',
              () => observedShellPids.has(orphanPid ?? 0),
              observed => observed,
              { attempts: 100, intervalMs: 25 }
            )
            const current = (await shellUses()).find(use => !beforeIds.has(use.id))
            assert.notEqual(
              current?.stage,
              'quiescent',
              'reparented descendant keeps the shell use live'
            )
            await writeFile(orphanRelease, '')
            await waitSettled(1)
            assert.equal(
              await readFile(orphanMarker, 'utf8'),
              'orphan',
              'a descendant reparented away from the shell still keeps its process group live'
            )
          } finally {
            await writeFile(orphanRelease, '').catch(() => undefined)
            if (orphanPid !== undefined)
              try {
                process.kill(orphanPid, 'SIGKILL')
              } catch {}
          }
        }
      )

      await claim(
        'a command aborted during admission or while its spawned shell is still gated never runs; abort and timeout after release kill the shell family, whose uses then settle',
        async () => {
          const waitSettled = await trackShellUses()
          const neverRan = join(root, 'shell-never-ran')
          const early = new AbortController()
          const abortedEarly = shell.operations.exec(
            `printf ran > ${JSON.stringify(neverRan)}`,
            grant.cwd,
            { ...silent, signal: early.signal }
          )
          early.abort()
          await assert.rejects(abortedEarly, /aborted/)
          const barrier = new AbortController()
          const abortAtBarrier = withReport(attachment.effect, (reported, fact) =>
            attachment.effect.reportExecution(reported, fact).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (fact.kind === 'spawned') barrier.abort()
                })
              )
            )
          )
          const barrierShell = await openShell(async shellCwd => {
            const writer = await attachment.authorize({ kind: 'write', cwd: shellCwd })
            if (writer.kind !== 'ready') throw new Error('Unexpected shell handoff')
            return { attachment: abortAtBarrier, grant: writer.grant }
          })
          try {
            await assert.rejects(
              barrierShell.operations.exec(`printf ran > ${JSON.stringify(neverRan)}`, grant.cwd, {
                ...silent,
                signal: barrier.signal,
              }),
              /aborted/
            )
          } finally {
            await barrierShell.close()
          }
          const controller = new AbortController()
          const earlier = new Set((await shellUses()).map(use => use.id))
          const aborted = shell.operations.exec('sleep 30', grant.cwd, {
            ...silent,
            signal: controller.signal,
          })
          await waitUntil(
            'the aborted command to start',
            shellUses,
            uses =>
              uses.some(
                use => !earlier.has(use.id) && (use.stage === 'started' || use.stage === 'observed')
              ),
            { attempts: 80, intervalMs: 25 }
          )
          controller.abort()
          await assert.rejects(aborted, /aborted/)
          await assert.rejects(
            shell.operations.exec('sleep 30', grant.cwd, { ...silent, timeout: 0.4 }),
            /timeout:0\.4/
          )
          await waitSettled(4)
          assert.ok(!existsSync(neverRan), 'a command aborted before release never runs')
        }
      )

      await claim(
        'stopping the host shell kills a tracked descendant that moved to its own process group, and settles its use',
        async () => {
          const waitSettled = await trackShellUses()
          const escapedPidFile = join(root, 'shell-escaped-pid')
          const escapedMoveNow = join(root, 'shell-escaped-move-now')
          const escapedMovedFile = join(root, 'shell-escaped-moved')
          let escapedPid: number | undefined
          try {
            const running = shell.operations.exec(
              `perl -e 'open(F, ">", $ARGV[0]); print F $$; close(F); while (! -e $ARGV[1]) { select(undef, undef, undef, 0.02); } setpgrp(0, 0); open(M, ">", $ARGV[2]); print M "1"; close(M); sleep 30' ${JSON.stringify(escapedPidFile)} ${JSON.stringify(escapedMoveNow)} ${JSON.stringify(escapedMovedFile)} & while [ ! -f ${JSON.stringify(escapedMovedFile)} ]; do sleep 0.02; done`,
              grant.cwd,
              silent
            )
            const trackedEscapedPid = await waitUntil(
              'escaped descendant PID file to be written',
              async () => {
                if (!existsSync(escapedPidFile)) return undefined
                const pid = Number((await readFile(escapedPidFile, 'utf8')).trim())
                return Number.isInteger(pid) && pid > 0 ? pid : undefined
              },
              (pid): pid is number => pid !== undefined,
              { attempts: 100, intervalMs: 20 }
            )
            escapedPid = trackedEscapedPid
            await waitUntil(
              'escaped descendant to be tracked before setpgrp',
              () => observedShellPids.has(trackedEscapedPid),
              observed => observed,
              { attempts: 100, intervalMs: 25 }
            )
            await writeFile(escapedMoveNow, 'go')
            await running
            assert.equal(shell.live(), 1)
            await shell.stop()
            assert.equal(shell.live(), 0)
            assert.throws(() => process.kill(trackedEscapedPid, 0), { code: 'ESRCH' })
            await waitSettled(1)
          } finally {
            await writeFile(escapedMoveNow, 'go').catch(() => undefined)
            if (escapedPid !== undefined)
              try {
                process.kill(escapedPid, 'SIGKILL')
              } catch {}
          }
        }
      )

      await claim(
        'stopping the host shell keeps signalling a forking family until it is empty',
        async () => {
          const waitSettled = await trackShellUses()
          const forkToken = `dev-fork-test-${randomUUID()}`
          await shell.operations.exec(
            `( while :; do perl -e 'sleep 31' ${JSON.stringify(forkToken)} & sleep 0.02; done ) &`,
            grant.cwd,
            silent
          )
          await waitUntil(
            'the forking family to start a member',
            async () => (await exec('ps', ['-axo', 'command='])).stdout,
            table => table.split('\n').some(line => line.includes(forkToken)),
            { attempts: 100, intervalMs: 20 }
          )
          await shell.stop()
          assert.equal(shell.live(), 0)
          await waitSettled(1)
          const { stdout: survivors } = await exec('ps', ['-axo', 'command='])
          assert.ok(
            !survivors.split('\n').some(line => line.includes(forkToken)),
            'no member of a forking family survives stop'
          )
        }
      )

      await claim(
        'a command launched while the host shell stops is refused before it runs',
        async () => {
          const waitSettled = await trackShellUses()
          const racedMarker = join(root, 'shell-raced-stop')
          const racing = shell.operations.exec(
            `printf ran > ${JSON.stringify(racedMarker)}`,
            grant.cwd,
            silent
          )
          await shell.stop()
          await assert.rejects(
            racing,
            /this conversation is stopping its commands|The shell is stopping/
          )
          await waitSettled(1)
          assert.ok(!existsSync(racedMarker), 'a command launched as the shell stops never runs')
        }
      )

      await claim(
        "a transient refusal of a shell family's final quiescent report is retried, so its use settles instead of becoming unknown",
        async () => {
          const waitSettled = await trackShellUses()
          let refused = 0
          const flaky = withReport(attachment.effect, (reported, fact) =>
            Effect.suspend(() => {
              if (fact.kind !== 'quiescent' || refused > 0)
                return attachment.effect.reportExecution(reported, fact)
              refused += 1
              return Effect.fail(lost('injected busy authority'))
            })
          )
          const flakyShell = await openShell(async shellCwd => {
            const writer = await attachment.authorize({ kind: 'write', cwd: shellCwd })
            if (writer.kind !== 'ready') throw new Error('Unexpected shell handoff')
            return { attachment: flaky, grant: writer.grant }
          })
          try {
            await flakyShell.operations.exec('true', grant.cwd, silent)
            await waitSettled(1)
            assert.equal(refused, 1)
          } finally {
            await flakyShell.close()
          }
        }
      )

      await claim(
        "inspection reports a checkout as active while a live session's shell command runs there, not as unresolved",
        async () => {
          const waitSettled = await trackShellUses()
          const observingShell = await openShell(async shellCwd => {
            const writer = await attachment.authorize({ kind: 'write', cwd: shellCwd })
            if (writer.kind !== 'ready') throw new Error('Unexpected shell handoff')
            return { attachment: attachment.effect, grant: writer.grant }
          })
          const releaseFile = join(root, 'observing-shell-release')
          try {
            const running = observingShell.operations.exec(
              `while [ ! -f ${JSON.stringify(releaseFile)} ]; do sleep 0.05; done`,
              grant.cwd,
              silent
            )
            const checkout = async () =>
              (await authority.inspect({ taskId: grant.taskId })).find(
                view => view.workspaceId === grant.workspaceId
              )
            const view = await waitUntil(
              'the running command to be observed',
              checkout,
              (current): current is WorkspaceView =>
                current?.uses.some(use => use.stage === 'started' || use.stage === 'observed') ===
                true,
              { attempts: 80, intervalMs: 25 }
            )
            assert.equal(view.outcome, 'active', view.reason)
            await writeFile(releaseFile, 'done')
            await running
            await waitSettled(1)
          } finally {
            await writeFile(releaseFile, 'done').catch(() => undefined)
            await observingShell.close()
          }
        }
      )
    } finally {
      await shell.close()
    }

    await claim(
      'closed output returns immediately while inherited pipes return bounded without awaiting a long-lived descendant',
      async () => {
        const drainShell = await openShell(async shellCwd => {
          const writer = await attachment.authorize({ kind: 'write', cwd: shellCwd })
          if (writer.kind !== 'ready') throw new Error('Unexpected drain shell handoff')
          return { attachment: attachment.effect, grant: writer.grant }
        })
        try {
          let closedOutput = ''
          const closedResult = await drainShell.operations.exec(
            'printf visible; exit 3',
            grant.cwd,
            { onData: data => (closedOutput += data.toString()) }
          )
          assert.equal(closedResult.exitCode, 3)
          assert.equal(closedOutput, 'visible')

          let inheritedOutput = ''
          const started = performance.now()
          const inheritedResult = await drainShell.operations.exec(
            'printf visible; (sleep 10) & exit 3',
            grant.cwd,
            { onData: data => (inheritedOutput += data.toString()) }
          )
          const elapsed = performance.now() - started
          assert.equal(inheritedResult.exitCode, 3)
          assert.equal(inheritedOutput, 'visible')
          assert.ok(
            elapsed < 2000,
            `output drain must return bounded without awaiting the 10 s descendant: ${elapsed} ms`
          )
          assert.equal(
            drainShell.live(),
            1,
            'the 10 s descendant is still live after exec returned bounded'
          )
        } finally {
          await drainShell.close()
        }
      }
    )

    const makePreAdmission = async (attemptId: string) => {
      const writer = await attachment.authorize({ kind: 'write', cwd: grant.cwd })
      if (writer.kind !== 'ready') throw new Error('Unexpected writer handoff')
      const execution = {
        sessionId: attachment.binding.conversation.sessionId,
        taskKey: 'lead-shell',
        attemptId,
        generation: 'lead',
      }
      const opaque = await attachment.authorize({
        kind: 'opaque',
        within: writer.grant,
        cwd: grant.cwd,
        execution,
      })
      if (opaque.kind !== 'ready') throw new Error('Unexpected opaque handoff')
      return {
        admission: {
          attachment: attachment.effect,
          execution,
          scoped: { kind: 'ready' as const, grant: opaque.grant },
        },
        grant: opaque.grant,
      }
    }

    await claim(
      'WorkspaceShell.withAdmission uses a pre-admitted grant once, falls back to admit on reuse, and invokes onUnused only when launch never starts',
      async () => {
        let admitCalls = 0
        const admissionShell = await openShell(async shellCwd => {
          admitCalls += 1
          const writer = await attachment.authorize({ kind: 'write', cwd: shellCwd })
          if (writer.kind !== 'ready') throw new Error('Unexpected admission shell handoff')
          return { attachment: attachment.effect, grant: writer.grant }
        })
        try {
          let normalUnused = 0
          const pre = await makePreAdmission('with-admission-once')
          const wrapped = admissionShell.withAdmission(
            pre.admission,
            Effect.sync(() => {
              normalUnused += 1
            })
          )
          let firstOut = ''
          const firstRes = await wrapped.exec('printf preadmitted', grant.cwd, {
            onData: d => (firstOut += d.toString()),
          })
          assert.equal(firstRes.exitCode, 0)
          assert.equal(firstOut, 'preadmitted')
          assert.equal(admitCalls, 0, 'first exec uses provided admission without calling admit')
          assert.equal(normalUnused, 0, 'normal launch does not invoke onUnused')

          let secondOut = ''
          const secondRes = await wrapped.exec('printf fallback', grant.cwd, {
            onData: d => (secondOut += d.toString()),
          })
          assert.equal(secondRes.exitCode, 0)
          assert.equal(secondOut, 'fallback')
          assert.equal(admitCalls, 1, 'second exec falls back to admit')

          let abortedUnused = 0
          const preAborted = await makePreAdmission('with-admission-aborted')
          const abortController = new AbortController()
          abortController.abort()
          const abortedOps = admissionShell.withAdmission(
            preAborted.admission,
            Effect.sync(() => {
              abortedUnused += 1
            })
          )
          await assert.rejects(
            abortedOps.exec('printf nope', grant.cwd, {
              ...silent,
              signal: abortController.signal,
            }),
            /aborted/
          )
          assert.equal(abortedUnused, 1, 'pre-aborted signal invokes onUnused once')
          assert.equal(admitCalls, 1, 'pre-aborted signal does not call admit')
          await attachment.reportExecution(preAborted.grant, {
            kind: 'launch-failed',
            reason: 'unused pre-admission cleaned up',
          })

          for (const badTimeout of [0, -1]) {
            let timeoutUnused = 0
            const preBadTimeout = await makePreAdmission(`with-admission-timeout-${badTimeout}`)
            const badTimeoutOps = admissionShell.withAdmission(
              preBadTimeout.admission,
              Effect.sync(() => {
                timeoutUnused += 1
              })
            )
            await assert.rejects(
              badTimeoutOps.exec('printf nope', grant.cwd, {
                ...silent,
                timeout: badTimeout,
              }),
              /Invalid timeout/
            )
            assert.equal(timeoutUnused, 1, `invalid timeout ${badTimeout} invokes onUnused once`)
            await attachment.reportExecution(preBadTimeout.grant, {
              kind: 'launch-failed',
              reason: 'unused pre-admission cleaned up',
            })
          }
        } finally {
          await admissionShell.close()
        }
      }
    )

    const nativeWrites = makeNativeWrites({
      runPromise: Effect.runPromise,
      onError: message => {
        throw new Error(message)
      },
    })
    const authorizeNative = async (path: string) => {
      const writer = await attachment.authorize({ kind: 'write' })
      if (writer.kind !== 'ready') throw new Error('Unexpected write handoff')
      const operation = await attachment.authorize({
        kind: 'native-file-write',
        within: writer.grant,
        path,
      })
      if (operation.kind !== 'ready') throw new Error('Unexpected native write handoff')
      return operation.grant
    }
    await claim(
      'settling native writes at shutdown completes each admitted write, including one never started, and refuses later file operations',
      async () => {
        const admitNative = async (toolCallId: string, path: string) => {
          const operation = await authorizeNative(path)
          assert.ok(operation.path)
          await Effect.runPromise(
            nativeWrites.admit({
              toolCallId,
              scope: { checkout: grant.checkout, authorityRoot: authority.effect.root },
              destination: { kind: 'workspace', operand: operation.path, path: operation.path },
              lifecycle: { kind: 'workspace', attachment: attachment.effect, grant: operation },
            })
          )
          return operation
        }
        const writtenGrant = await admitNative('settle-written', 'settled.txt')
        const unusedGrant = await admitNative('settle-unused', 'unused.txt')
        await nativeWrites.writeOperations.writeFile(join(grant.cwd, 'settled.txt'), 'settled')
        await Effect.runPromise(nativeWrites.settle)
        await assert.rejects(
          nativeWrites.writeOperations.writeFile(join(grant.cwd, 'unused.txt'), 'late'),
          /No write permission for/
        )
        const nativeUses = (await authority.inspect({ taskId: grant.taskId })).flatMap(
          view => view.uses
        )
        assert.equal(
          nativeUses.find(use => use.id === writtenGrant.useId)?.reason,
          'operation-completed:native-file-write'
        )
        assert.equal(
          nativeUses.find(use => use.id === unusedGrant.useId)?.reason,
          'operation-ended-before-start:native-file-write'
        )
        assert.ok(!existsSync(join(grant.cwd, 'unused.txt')))
      }
    )

    await claim(
      'a native write is refused while another write to the same file under a different case, normalization or ß/ss spelling is in flight',
      async () => {
        for (const [first, second] of [
          ['Café.txt', 'CAFÉ.TXT'],
          ['straße.txt', 'STRASSE.txt'],
        ] as const) {
          const firstGrant = await authorizeNative(first)
          assert.ok(firstGrant.path)
          await Effect.runPromise(
            nativeWrites.admit({
              toolCallId: `fold-${first}`,
              scope: { checkout: grant.checkout, authorityRoot: authority.effect.root },
              destination: { kind: 'workspace', operand: firstGrant.path, path: firstGrant.path },
              lifecycle: { kind: 'workspace', attachment: attachment.effect, grant: firstGrant },
            })
          )
          const refused = await authorizeNative(second)
          assert.ok(refused.path)
          await assert.rejects(
            Effect.runPromise(
              nativeWrites.admit({
                toolCallId: `fold-${second}`,
                scope: { checkout: grant.checkout, authorityRoot: authority.effect.root },
                destination: { kind: 'workspace', operand: refused.path, path: refused.path },
                lifecycle: { kind: 'workspace', attachment: attachment.effect, grant: refused },
              })
            ),
            /has not finished/,
            `${second} names the file ${first} already being written`
          )
          await attachment.reportExecution(refused, { kind: 'operation-completed' })
        }
        await Effect.runPromise(nativeWrites.settle)
      }
    )

    await claim(
      'external native permits refuse changed destinations, metadata transitions, links, duplicate writes and lost controllers; settlement leaves no permit',
      async () => {
        const external = join(root, 'native-external')
        await mkdir(external)
        const scope = { checkout: grant.checkout, authorityRoot: authority.effect.root }
        const admit = (path: string) =>
          Effect.runPromise(
            nativeWrites.admit({
              toolCallId: path,
              scope,
              destination: classifyWriteDestination(scope, grant.cwd, path),
              lifecycle: { kind: 'local', validate: Effect.void },
            })
          )
        const sentinel = join(external, 'sentinel')
        await writeFile(sentinel, 'two')
        await admit(sentinel)
        await assert.rejects(admit(sentinel), /has not finished/)
        await Effect.runPromise(nativeWrites.finish(sentinel))
        for (const kind of ['ancestor', 'checkout', 'final-link']) {
          const directory = join(external, kind)
          const file = join(directory, 'file')
          await mkdir(directory)
          await writeFile(file, 'one')
          await admit(file)
          if (kind === 'ancestor') {
            await rename(directory, `${directory}-moved`)
            await symlink(external, directory)
          } else if (kind === 'checkout') await exec('git', ['init', '--quiet', directory])
          else {
            await rm(file)
            await symlink(sentinel, file)
          }
          assert.equal(nativeWrites.has(file), true, 'permit is registered before writeFile')
          await assert.rejects(
            nativeWrites.writeOperations.writeFile(file, 'forbidden'),
            /changed|now resolves elsewhere/
          )
          await Effect.runPromise(nativeWrites.finish(file))
          assert.equal(await readFile(sentinel, 'utf8'), 'two')
          assert.ok(!existsSync(join(external, 'file')))
        }
        const original = join(external, 'original')
        const alternative = join(external, 'alternative')
        const alias = join(external, 'alias')
        await mkdir(original)
        await mkdir(alternative)
        await writeFile(join(original, 'file'), 'one')
        await writeFile(join(alternative, 'file'), 'two')
        await symlink(original, alias)
        await admit(join(alias, 'file'))
        await admit(join(alternative, 'file'))
        await rm(alias)
        await symlink(alternative, alias)
        await assert.rejects(
          nativeWrites.writeOperations.writeFile(join(alias, 'file'), 'forbidden'),
          /now resolves elsewhere/
        )
        assert.equal(await readFile(join(original, 'file'), 'utf8'), 'one')
        assert.equal(await readFile(join(alternative, 'file'), 'utf8'), 'two')
        const refused = join(external, 'refused')
        await Effect.runPromise(
          nativeWrites.admit({
            toolCallId: 'refused',
            scope,
            destination: classifyWriteDestination(scope, grant.cwd, refused),
            lifecycle: {
              kind: 'local',
              validate: Effect.fail(
                new WorkspaceError({
                  outcome: 'unavailable',
                  message: 'fixture validation refused',
                })
              ),
            },
          })
        )
        await assert.rejects(
          nativeWrites.writeOperations.writeFile(refused, 'forbidden'),
          /fixture validation refused/
        )
        assert.ok(!existsSync(refused))
        await admit(sentinel)
        await Effect.runPromise(nativeWrites.settle)
        await assert.rejects(
          nativeWrites.writeOperations.writeFile(sentinel, 'forbidden'),
          /No write permission for/
        )
        assert.equal(await readFile(sentinel, 'utf8'), 'two')
        const missingVariant = join(external, "missing'quote.txt")
        await admit(missingVariant)
        await assert.rejects(nativeWrites.editOperations.access(missingVariant), error => {
          assert.ok(error instanceof Error)
          assert.match(error.message, /ENOENT/)
          assert.equal('code' in error, false)
          return true
        })
        await Effect.runPromise(nativeWrites.finish(missingVariant))
      }
    )

    await claim(
      'native writeOperations.mkdir, editOperations.readFile/access, and admit enforce parent scope, regular-file non-symlink checks, and grant-path parity',
      async () => {
        const scope = { checkout: grant.checkout, authorityRoot: authority.effect.root }
        const mkdirGrant = await authorizeNative('mkdir-parent/nested/file.txt')
        assert.ok(mkdirGrant.path)
        await Effect.runPromise(
          nativeWrites.admit({
            toolCallId: 'mkdir-parent',
            scope,
            destination: { kind: 'workspace', operand: mkdirGrant.path, path: mkdirGrant.path },
            lifecycle: { kind: 'workspace', attachment: attachment.effect, grant: mkdirGrant },
          })
        )
        try {
          const allowedParent = join(grant.cwd, 'mkdir-parent', 'nested')
          await nativeWrites.writeOperations.mkdir(allowedParent)
          assert.ok(existsSync(allowedParent), 'admitted ancestor directory was created')
          await assert.rejects(
            nativeWrites.writeOperations.mkdir(join(grant.cwd, 'unrelated-sibling')),
            /No write permission for/
          )
        } finally {
          await Effect.runPromise(nativeWrites.finish('mkdir-parent'))
        }

        const editTarget = join(grant.cwd, 'edit-regular.txt')
        await writeFile(editTarget, 'regular contents')
        const editGrant = await authorizeNative('edit-regular.txt')
        assert.ok(editGrant.path)
        await Effect.runPromise(
          nativeWrites.admit({
            toolCallId: 'edit-regular',
            scope,
            destination: { kind: 'workspace', operand: editGrant.path, path: editGrant.path },
            lifecycle: { kind: 'workspace', attachment: attachment.effect, grant: editGrant },
          })
        )
        try {
          const bytes = await nativeWrites.editOperations.readFile(editTarget)
          assert.equal(bytes.toString('utf8'), 'regular contents')
          await nativeWrites.editOperations.writeFile(editTarget, 'edited contents')
          assert.equal(await readFile(editTarget, 'utf8'), 'edited contents')
        } finally {
          await Effect.runPromise(nativeWrites.finish('edit-regular'))
        }

        const editDir = join(grant.cwd, 'edit-directory')
        await mkdir(editDir)
        await Effect.runPromise(
          nativeWrites.admit({
            toolCallId: 'edit-dir',
            scope,
            destination: { kind: 'workspace', operand: editDir, path: editDir },
            lifecycle: { kind: 'local', validate: Effect.void },
          })
        )
        try {
          await assert.rejects(
            nativeWrites.editOperations.readFile(editDir),
            /Write destination must be a regular file|EISDIR/
          )
          await assert.rejects(
            nativeWrites.editOperations.access(editDir),
            /Write destination must be a regular file|EISDIR/
          )
        } finally {
          await Effect.runPromise(nativeWrites.finish('edit-dir'))
        }

        const symlinkTarget = join(grant.cwd, 'edit-symlink-target.txt')
        const symlinkPath = join(grant.cwd, 'edit-symlink.txt')
        await writeFile(symlinkTarget, 'real file')
        await symlink(symlinkTarget, symlinkPath)
        await Effect.runPromise(
          nativeWrites.admit({
            toolCallId: 'edit-symlink',
            scope,
            destination: { kind: 'workspace', operand: symlinkPath, path: symlinkPath },
            lifecycle: { kind: 'local', validate: Effect.void },
          })
        )
        try {
          await assert.rejects(
            nativeWrites.editOperations.readFile(symlinkPath),
            /ELOOP|changed|now resolves elsewhere/
          )
          await assert.rejects(
            nativeWrites.editOperations.access(symlinkPath),
            /ELOOP|changed|now resolves elsewhere/
          )
        } finally {
          await Effect.runPromise(nativeWrites.finish('edit-symlink'))
        }

        const mismatchGrant = await authorizeNative('mismatch-a.txt')
        assert.ok(mismatchGrant.path)
        try {
          await assert.rejects(
            Effect.runPromise(
              nativeWrites.admit({
                toolCallId: 'mismatch-path',
                scope,
                destination: {
                  kind: 'workspace',
                  operand: join(grant.cwd, 'mismatch-b.txt'),
                  path: join(grant.cwd, 'mismatch-b.txt'),
                },
                lifecycle: {
                  kind: 'workspace',
                  attachment: attachment.effect,
                  grant: mismatchGrant,
                },
              })
            ),
            /The file path does not match the one dev checked/
          )
          await assert.rejects(
            Effect.runPromise(
              nativeWrites.admit({
                toolCallId: 'mismatch-kind',
                scope,
                destination: {
                  kind: 'external',
                  operand: mismatchGrant.path,
                  path: mismatchGrant.path,
                },
                lifecycle: {
                  kind: 'workspace',
                  attachment: attachment.effect,
                  grant: mismatchGrant,
                },
              })
            ),
            /The file path does not match the one dev checked/
          )
        } finally {
          await attachment.reportExecution(mismatchGrant, { kind: 'operation-completed' })
        }
      }
    )

    await claim(
      'a controller launch whose identity and first failure report are lost settles as never launched instead of unknown, and the checkout stays writable',
      async () => {
        let launchFailedReports = 0
        const lossyAttachment = withReport(attachment.effect, (reported, fact) =>
          Effect.suspend(() => {
            if (fact.kind === 'spawned') return Effect.fail(lost('injected lost identity report'))
            if (fact.kind === 'launch-failed' && launchFailedReports++ === 0)
              return Effect.fail(lost('injected lost failure report'))
            return attachment.effect.reportExecution(reported, fact)
          })
        )
        const lossyRuntime = ManagedRuntime.make(
          workOwnerLayer({
            dataHome,
            cwd: grant.cwd,
            sessionId,
            profile: 'fixture',
            workspace: {
              lifecycle: authority.effect,
              attachment: lossyAttachment,
              requestHandoff: unexpectedHandoff,
            },
          })
        )
        const lossyMarker = join(root, 'lossy-launch-ran')
        try {
          await assert.rejects(
            lossyRuntime.runPromise(
              ownerEffect(owner =>
                owner.startProcess({
                  taskId: 'lossy-launch',
                  command: `printf ran > ${JSON.stringify(lossyMarker)}`,
                })
              )
            ),
            /injected lost identity report/
          )
          const lossyUse = await settledUse('lossy-launch')
          assert.equal(lossyUse.stage, 'quiescent', JSON.stringify(lossyUse))
          assert.match(lossyUse.reason ?? '', /^launch-failed: /)
          assert.equal(launchFailedReports, 2)
          assert.ok(!existsSync(lossyMarker), 'the failed launch never released user code')
          assert.equal((await attachment.authorize({ kind: 'write' })).kind, 'ready')
        } finally {
          await lossyRuntime.dispose()
        }
      }
    )

    await claim(
      "a transient refusal of a controller family's final quiescent report is retried, so its use settles instead of staying unresolved",
      async () => {
        let refused = 0
        const flaky = withReport(attachment.effect, (reported, fact) =>
          Effect.suspend(() => {
            if (fact.kind !== 'quiescent' || refused > 0)
              return attachment.effect.reportExecution(reported, fact)
            refused += 1
            return Effect.fail(lost('injected busy authority'))
          })
        )
        const flakyRuntime = ManagedRuntime.make(
          workOwnerLayer({
            dataHome,
            cwd: grant.cwd,
            sessionId,
            profile: 'fixture',
            workspace: {
              lifecycle: authority.effect,
              attachment: flaky,
              requestHandoff: unexpectedHandoff,
            },
          })
        )
        try {
          await flakyRuntime.runPromise(
            ownerEffect(owner => owner.startProcess({ taskId: 'flaky-final', command: 'true' }))
          )
          const finalUse = await settledUse('flaky-final')
          assert.equal(finalUse.stage, 'quiescent', JSON.stringify(finalUse))
          assert.equal(refused, 1)
        } finally {
          await flakyRuntime.dispose()
        }
      }
    )

    await claim(
      'a controller launch that fails after its durable launch intent but before spawning rejects, runs no user code, settles its use as quiescent with a launch-failed reason instead of unknown, and the checkout stays writable',
      async () => {
        const lockedDirectories: string[] = []
        const lockingAttachment = withReport(attachment.effect, (reported, fact) =>
          attachment.effect.reportExecution(reported, fact).pipe(
            Effect.tap(() => {
              if (fact.kind !== 'launch-intent' || fact.execution.logs === undefined)
                return Effect.void
              const directory = dirname(fact.execution.logs)
              lockedDirectories.push(directory)
              return Effect.promise(() => chmod(directory, 0o500))
            })
          )
        )
        const lockedRuntime = ManagedRuntime.make(
          workOwnerLayer({
            dataHome,
            cwd: grant.cwd,
            sessionId,
            profile: 'fixture',
            workspace: {
              lifecycle: authority.effect,
              attachment: lockingAttachment,
              requestHandoff: unexpectedHandoff,
            },
          })
        )
        const lockedMarker = join(root, 'locked-log-launch-ran')
        try {
          await assert.rejects(
            lockedRuntime.runPromise(
              ownerEffect(owner =>
                owner.startProcess({
                  taskId: 'locked-log-launch',
                  command: `printf ran > ${JSON.stringify(lockedMarker)}`,
                })
              )
            ),
            /EACCES|permission denied/i
          )
          assert.equal(
            lockedDirectories.length,
            1,
            'the launch intent was recorded before the failure'
          )
          const lockedUse = await settledUse('locked-log-launch')
          assert.equal(lockedUse.stage, 'quiescent', JSON.stringify(lockedUse))
          assert.match(
            lockedUse.reason ?? '',
            /^launch-failed: The launch failed before user code was released: .*(EACCES|permission denied)/i
          )
          assert.ok(!existsSync(lockedMarker), 'no user code ran')
          assert.equal((await attachment.authorize({ kind: 'write' })).kind, 'ready')
        } finally {
          for (const directory of lockedDirectories) await chmod(directory, 0o700)
          await lockedRuntime.dispose()
        }
      }
    )

    const replacedShell = async (name: string, replaceAfter?: WorkspaceExecutionFact['kind']) => {
      const checkout = join(root, name)
      await initCheckout(checkout)
      const conversationFile = join(dataHome, `${name}.jsonl`)
      await writeFile(conversationFile, '', { mode: 0o600 })
      const owner = await authority.attach({
        cwd: checkout,
        conversation: { sessionId: randomUUID(), sessionFile: conversationFile, dataHome },
      })
      const observedPids = new Set<number>()
      const replacing = withReport(owner.effect, (reported, fact) =>
        owner.effect.reportExecution(reported, fact).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (fact.kind === replaceAfter) replaceCheckout(checkout)
              if (fact.kind === 'observed')
                for (const process of fact.processes) observedPids.add(process.pid)
            })
          )
        )
      )
      const replacedHost = await openShell(async shellCwd => {
        const writer = await owner.authorize({ kind: 'write', cwd: shellCwd })
        if (writer.kind !== 'ready') throw new Error('Unexpected shell handoff')
        return { attachment: replacing, grant: writer.grant }
      })
      const ended = () =>
        waitUntil(
          `the ${name} shell use to end`,
          async () =>
            (await authority.inspect({ taskId: owner.binding.taskId }))
              .flatMap(view => view.uses)
              .find(use => use.execution?.taskKey === 'lead-shell'),
          (use): use is WorkspaceView['uses'][number] =>
            use?.stage === 'quiescent' || use?.stage === 'unknown',
          { attempts: 60 }
        )
      return { checkout, owner, shell: replacedHost, ended, observedPids }
    }

    await claim(
      'a checkout replaced after its shell is spawned and before user code is released stops the command, which never runs, and leaves its use unknown for review',
      async () => {
        const replaced = await replacedShell('replaced-before-start', 'spawned')
        const marker = join(root, 'replaced-before-start-ran')
        try {
          await assert.rejects(
            replaced.shell.operations.exec(
              `printf ran > ${JSON.stringify(marker)}`,
              replaced.checkout,
              silent
            ),
            /replaced/
          )
          const use = await replaced.ended()
          assert.equal(use.stage, 'unknown', JSON.stringify(use))
          assert.match(use.reason ?? '', /replaced/)
          assert.ok(!existsSync(marker), 'user code never ran in the replaced checkout')
        } finally {
          await replaced.shell.close()
          await replaced.owner.close()
        }
      }
    )

    await claim(
      'a command that replaces its own checkout stays tracked, so stopping the host shell still kills its descendants, and its use ends unknown instead of quiescent',
      async () => {
        const replaced = await replacedShell('replaced-while-running')
        const pidFile = join(root, 'replaced-while-running-pid')
        let descendant: number | undefined
        try {
          await replaced.shell.operations.exec(
            `mv "$PWD" "$PWD.replaced" && ln -s "$PWD.replaced" "$PWD" && { sleep 30 & printf "$!" > ${JSON.stringify(pidFile)}; }`,
            replaced.checkout,
            silent
          )
          descendant = Number(await readFile(pidFile, 'utf8'))
          await waitUntil(
            'the descendant to appear in an acknowledged process observation',
            () => replaced.observedPids.has(descendant ?? 0),
            observed => observed
          )
          assert.doesNotThrow(() => process.kill(descendant ?? 0, 0))
          assert.equal(replaced.shell.live(), 1, 'the replaced checkout did not end observation')
          await replaced.shell.stop()
          assert.throws(() => process.kill(descendant ?? 0, 0), { code: 'ESRCH' })
          const use = await replaced.ended()
          assert.equal(use.stage, 'unknown', JSON.stringify(use))
          assert.match(use.reason ?? '', /replaced/)
        } finally {
          if (descendant !== undefined)
            try {
              process.kill(descendant, 'SIGKILL')
            } catch {}
          await replaced.shell.close()
          await replaced.owner.close()
        }
      }
    )
  } finally {
    await attachment.close()
    await authority.close()
  }
  console.log(
    JSON.stringify(
      {
        result: 'passed',
        checks: passed,
        limitation:
          'No power-loss test, no daemon-cessation certification, no live credentials or model calls',
      },
      null,
      2
    )
  )
} finally {
  await rm(root, { recursive: true, force: true })
}
