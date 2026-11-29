#!/usr/bin/env node
import { enableCompileCache } from 'node:module'

enableCompileCache()
process.env.DEV_CODING_AGENT = 'true'

const { runCli } = await import('./launcher-cli.ts')
await runCli(process.argv.slice(2))
