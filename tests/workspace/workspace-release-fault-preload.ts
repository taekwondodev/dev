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

export const FAULT_EXIT_CODE = 86

const boundary = process.env.DEV_RELEASE_FAULT
const checkout = process.env.DEV_RELEASE_FAULT_CHECKOUT

const crash = (): never => process.exit(FAULT_EXIT_CODE)

const removesWorktree = (args: readonly string[] | undefined): boolean =>
  args !== undefined &&
  args.includes('worktree') &&
  args.includes('remove') &&
  checkout !== undefined &&
  args.includes(checkout)

const addsWorktree = (args: readonly string[] | undefined): boolean =>
  args !== undefined && args.includes('worktree') && args.includes('add')

const operationUpdateColumnIndices = (
  sql: string
): { readonly kindIndex: number; readonly phaseIndex: number } | undefined => {
  const match = /^\s*UPDATE\s+operations\s+SET\s+([\s\S]+?)\s+WHERE\b/i.exec(sql)
  if (match === null) return undefined
  const assignments = match[1]?.split(',') ?? []
  let paramIndex = 0
  let kindIndex = -1
  let phaseIndex = -1
  for (const assignment of assignments) {
    const [columnPart, valuePart] = assignment.split('=')
    if (columnPart === undefined || valuePart === undefined) return undefined
    const placeholders = (valuePart.match(/\?/g) ?? []).length
    const column = columnPart.trim().toLowerCase()
    if (column === 'kind' && placeholders === 1) kindIndex = paramIndex
    else if (column === 'phase' && placeholders === 1) phaseIndex = paramIndex
    paramIndex += placeholders
  }
  return kindIndex >= 0 && phaseIndex >= 0 ? { kindIndex, phaseIndex } : undefined
}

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
  if (fault === 'after-git-add') {
    wrapExecFile(
      () => undefined,
      args => {
        if (addsWorktree(args)) crash()
      }
    )
    return
  }
  if (fault === 'before-allocation-start') {
    const originalPrepare = sqlite.DatabaseSync.prototype.prepare
    sqlite.DatabaseSync.prototype.prepare = function (
      this: InstanceType<typeof sqlite.DatabaseSync>,
      sql: string
    ) {
      const stmt = originalPrepare.call(this, sql)
      const indices = operationUpdateColumnIndices(sql)
      if (indices !== undefined) {
        const originalRun = stmt.run.bind(stmt)
        stmt.run = ((...args: readonly unknown[]) => {
          if (args[indices.kindIndex] === 'allocation' && args[indices.phaseIndex] === 'started')
            crash()
          return originalRun(...(args as Parameters<typeof stmt.run>))
        }) as typeof stmt.run
      }
      return stmt
    }
    return
  }
  if (checkout === undefined)
    throw new Error(`Release fault ${fault} requires DEV_RELEASE_FAULT_CHECKOUT`)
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

if (boundary !== undefined) {
  arm(parseFault(boundary))
  syncBuiltinESMExports()
}
