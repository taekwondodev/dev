import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as Effect from 'effect/Effect'
import { launch } from '../../src/launcher/runtime.ts'
import type { WorkspaceLifecycle } from '../../src/workspace/domain.ts'
import { makeWorkspaceLifecycle } from '../../src/workspace/lifecycle.ts'
import { loadInstalledPi } from './workspace-check-support.ts'
import { bundledEntryPath, startBundledWorker } from './workspace-test-lifecycle.ts'

const root = process.env.LAUNCHER_TUI_ROOT
if (root === undefined || root.length === 0)
  throw new Error('the launcher TUI probe requires a temporary authority root')

const deliverSigint = Effect.callback<void>(resume => {
  const delivered = (): void => resume(Effect.void)
  process.once('SIGINT', delivered)
  process.kill(process.pid, 'SIGINT')
  return Effect.sync(() => process.removeListener('SIGINT', delivered))
})

const openDriverLifecycle = () => makeWorkspaceLifecycle({ root, startWorker: startBundledWorker })

const interruptedAfterQuit = Effect.gen(function* () {
  const real = yield* openDriverLifecycle()
  let signalled = false
  const signalOnce = Effect.suspend(() => {
    if (signalled) return Effect.void
    signalled = true
    return deliverSigint
  })
  const lifecycle: WorkspaceLifecycle = {
    ...real,
    attach: input =>
      real.attach(input).pipe(
        Effect.map(
          attachment =>
            new Proxy(attachment, {
              get: (target, key): unknown =>
                key === 'close'
                  ? signalOnce.pipe(Effect.andThen(target.close))
                  : Reflect.get(target, key),
            })
        )
      ),
  }
  return lifecycle
})

const interruptedDuringSweep = Effect.gen(function* () {
  const real = yield* openDriverLifecycle()
  const lifecycle: WorkspaceLifecycle = {
    ...real,
    sweep: input => deliverSigint.pipe(Effect.andThen(real.sweep(input))),
  }
  return lifecycle
})

const interruptedDuringStrip = Effect.gen(function* () {
  const real = yield* openDriverLifecycle()
  const lifecycle: WorkspaceLifecycle = {
    ...real,
    sweep: input =>
      deliverSigint.pipe(
        Effect.delay(300),
        Effect.andThen(real.sweep(input).pipe(Effect.delay(200)))
      ),
  }
  return lifecycle
})

const slowSweep = Effect.gen(function* () {
  const real = yield* openDriverLifecycle()
  const lifecycle: WorkspaceLifecycle = {
    ...real,
    sweep: input => real.sweep(input).pipe(Effect.delay(400)),
  }
  return lifecycle
})

const lifecycleFor = (fault: string | undefined) => {
  switch (fault) {
    case 'sigint-after-quit':
      return interruptedAfterQuit
    case 'sigint-during-sweep':
      return interruptedDuringSweep
    case 'sigint-during-strip':
      return interruptedDuringStrip
    case 'slow-sweep':
      return slowSweep
    default:
      return openDriverLifecycle()
  }
}

const isStringList = (value: unknown): value is readonly string[] => Array.isArray(value)
const bundledCleanupPath =
  process.env.LAUNCHER_TUI_INSTALLATION === undefined
    ? bundledEntryPath('cleanup-runtime')
    : undefined
const cleanupMarkers = process.env.LAUNCHER_TUI_CLEANUP_MARKERS
if (cleanupMarkers !== undefined) {
  const { spawn } = childProcess
  childProcess.spawn = new Proxy(spawn, {
    apply(target, _receiver, args: Parameters<typeof spawn>) {
      const [command, second, third] = args
      const commandArgs = isStringList(second) ? second : undefined
      const isCleanup = commandArgs?.[0]?.endsWith('/cleanup-runtime.ts') === true
      let child: ReturnType<typeof spawn>
      if (isCleanup && bundledCleanupPath !== undefined && commandArgs !== undefined) {
        const rewritten = [bundledCleanupPath, ...commandArgs.slice(1)]
        child = third === undefined ? target(command, rewritten) : target(command, rewritten, third)
      } else {
        child = target(...args)
      }
      if (isCleanup && commandArgs !== undefined) {
        const request = JSON.parse(commandArgs[1] ?? '') as { trigger: string }
        assert.ok(child.pid)
        const marker = join(cleanupMarkers, `${request.trigger}.json`)
        writeFileSync(`${marker}.partial`, JSON.stringify(child.pid))
        renameSync(`${marker}.partial`, marker)
        if (process.env.LAUNCHER_TUI_CLEANUP === '1') assert.ok(child.kill('SIGSTOP'))
      }
      return child
    },
  })
  syncBuiltinESMExports()
  if (process.env.LAUNCHER_TUI_CLEANUP === '1') {
    const {
      pi: { InteractiveMode },
    } = await loadInstalledPi()
    const { run } = InteractiveMode.prototype
    InteractiveMode.prototype.run = async function (this: InstanceType<typeof InteractiveMode>) {
      writeFileSync(join(cleanupMarkers, 'interactive-ready'), '')
      await run.call(this)
    }
  }
}

if (process.env.LAUNCHER_TUI_FAULT === 'interactive-failure') {
  const {
    pi: { InteractiveMode },
  } = await loadInstalledPi()
  const { run } = InteractiveMode.prototype
  InteractiveMode.prototype.run = async function (this: InstanceType<typeof InteractiveMode>) {
    run.call(this).catch(() => undefined)
    this.stop()
    throw new Error('injected interactive mode failure')
  }
}

const idleSignal = /^signal-idle:(SIG[A-Z]+)$/.exec(process.env.LAUNCHER_TUI_FAULT ?? '')?.[1]
if (idleSignal !== undefined) {
  const {
    pi: { InteractiveMode },
  } = await loadInstalledPi()
  const { run } = InteractiveMode.prototype
  InteractiveMode.prototype.run = async function (this: InstanceType<typeof InteractiveMode>) {
    setTimeout(() => process.kill(process.pid, idleSignal as NodeJS.Signals), 400)
    await run.call(this)
  }
}

if (process.env.LAUNCHER_TUI_FAULT === 'shutdown-after-quit') {
  const {
    pi: { AgentSession },
  } = await loadInstalledPi()
  const { dispose } = AgentSession.prototype
  AgentSession.prototype.dispose = function (this: InstanceType<typeof AgentSession>) {
    dispose.call(this)
    throw new Error('injected session disposal failure')
  }
}

NodeRuntime.runMain(
  launch(process.argv.slice(2), {
    coordination: {
      installationPath: process.env.LAUNCHER_TUI_INSTALLATION ?? dirname(root),
      namespacePath: root,
    },
    workspaceLifecycle: lifecycleFor(process.env.LAUNCHER_TUI_FAULT),
  }),
  { disableErrorReporting: true }
)
