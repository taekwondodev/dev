#!/usr/bin/env node
import { enableCompileCache } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'

const defaultCache =
  process.env.NODE_COMPILE_CACHE === undefined
    ? join(homedir(), 'Library', 'Caches', 'dev', 'node-compile-cache')
    : undefined
enableCompileCache(defaultCache)
process.env.DEV_CODING_AGENT = 'true'

let cli
if (process.env.DEV_NO_DIST !== '1') {
  const bundledUrl = new URL('../.dev/dist/launcher-cli.mjs', import.meta.url).href
  try {
    cli = await import(bundledUrl)
  } catch (cause) {
    const code =
      typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
    const url =
      typeof cause === 'object' && cause !== null && 'url' in cause ? cause.url : undefined
    if (code !== 'ERR_MODULE_NOT_FOUND' || url !== bundledUrl) throw cause
  }
}
cli ??= await import('./launcher/cli.ts')
await cli.runCli(process.argv.slice(2))
