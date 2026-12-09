import { existsSync, rmSync } from 'node:fs'
import { sep } from 'node:path'
import { isMainThread } from 'node:worker_threads'
import { native, type DevNative } from '../../src/core/native.ts'

const arm = process.env.DEV_GATE_CLOSE_FAULT_ARM
const gates = process.env.DEV_GATE_CLOSE_FAULT_GATES

if (!isMainThread && arm !== undefined && gates !== undefined) {
  const addon = native() as {
    flockAcquire: DevNative['flockAcquire']
    flockRelease: DevNative['flockRelease']
  }
  const { flockAcquire, flockRelease } = addon
  const paths = new Map<number, string>()
  addon.flockAcquire = (path, shared, waitMs, create) => {
    const result = flockAcquire(path, shared, waitMs, create)
    if (result.ok) paths.set(result.fd, path)
    return result
  }
  addon.flockRelease = fd => {
    const path = paths.get(fd)
    if (path?.startsWith(`${gates}${sep}`) === true && existsSync(arm)) {
      rmSync(arm)
      throw new Error('injected gate close failure')
    }
    paths.delete(fd)
    flockRelease(fd)
  }
}
