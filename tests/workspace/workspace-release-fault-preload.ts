import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import sqlite from 'node:sqlite'

const RELEASE_FAULTS = [
  'before-git-remove',
  'after-git-remove',
  'clock-after-git-remove',
  'after-git-add',
  'before-allocation-start',
] as const
export type ReleaseFault = (typeof RELEASE_FAULTS)[number]

const parseFault = (value: string): ReleaseFault => {
  const fault = RELEASE_FAULTS.find(known => known === value)
  if (fault === undefined) throw new Error(`Unknown release fault: ${value}`)
  return fault
}

const boundary = process.env.DEV_RELEASE_FAULT
const checkout = process.env.DEV_RELEASE_FAULT_CHECKOUT

const crash = (): never => process.exit(1)

const removesWorktree = (args: readonly string[] | undefined): boolean =>
  args !== undefined &&
  args.includes('worktree') &&
  args.includes('remove') &&
  checkout !== undefined &&
  args.includes(checkout)

const addsWorktree = (args: readonly string[] | undefined): boolean =>
  args !== undefined && args.includes('worktree') && args.includes('add')

const wrapExecFile = (
  onBefore: (args: readonly string[] | undefined) => void,
  onAfter: (args: readonly string[] | undefined) => void
): void => {
  const realExecFile = childProcess.execFile
  childProcess.execFile = ((...callArgs: unknown[]) => {
    const commandArgs = Array.isArray(callArgs[1]) ? (callArgs[1] as readonly string[]) : undefined
    onBefore(commandArgs)
    const lastIndex = callArgs.length - 1
    const lastArg = callArgs[lastIndex]
    if (typeof lastArg === 'function') {
      const nextArgs = [...callArgs]
      nextArgs[lastIndex] = (...callbackArgs: unknown[]) => {
        onAfter(commandArgs)
        return (lastArg as (...args: unknown[]) => unknown)(...callbackArgs)
      }
      return (realExecFile as (...args: unknown[]) => unknown)(...nextArgs)
    }
    return (realExecFile as (...args: unknown[]) => unknown)(...callArgs)
  }) as typeof childProcess.execFile
}

const arm = (fault: ReleaseFault): void => {
  const spawn = childProcess.spawnSync
  if (fault === 'after-git-add') {
    childProcess.spawnSync = ((command: string, args?: readonly string[], options?: object) => {
      const result = spawn(command, args, options)
      if (addsWorktree(args)) crash()
      return result
    }) as typeof childProcess.spawnSync
    return
  }
  if (fault === 'before-allocation-start') {
    const originalPrepare = sqlite.DatabaseSync.prototype.prepare
    sqlite.DatabaseSync.prototype.prepare = function (
      this: InstanceType<typeof sqlite.DatabaseSync>,
      sql: string
    ) {
      const stmt = originalPrepare.call(this, sql)
      if (sql.startsWith('UPDATE operations SET kind=?,phase=?')) {
        const originalRun = stmt.run.bind(stmt)
        stmt.run = ((...args: readonly unknown[]) => {
          if (args[0] === 'allocation' && args[1] === 'started') crash()
          return originalRun(...(args as Parameters<typeof stmt.run>))
        }) as typeof stmt.run
      }
      return stmt
    }
    return
  }
  if (fault === 'clock-after-git-remove') {
    const realNow = Date.now
    let offset = 0
    Date.now = () => realNow() + offset
    wrapExecFile(
      () => undefined,
      args => {
        if (removesWorktree(args)) offset = 3_600_000
      }
    )
    return
  }
  wrapExecFile(
    args => {
      if (removesWorktree(args) && fault === 'before-git-remove') crash()
    },
    args => {
      if (removesWorktree(args)) crash()
    }
  )
}

if (boundary !== undefined && checkout !== undefined) {
  arm(parseFault(boundary))
  syncBuiltinESMExports()
}
