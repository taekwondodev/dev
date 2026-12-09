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

const { runCli } = await import('./launcher/cli.ts')
await runCli(process.argv.slice(2))
