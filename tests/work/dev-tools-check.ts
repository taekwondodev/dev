import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import * as Effect from 'effect/Effect'

import { collapseCarriageReturns, createDevBashToolDefinition } from '../../src/core/bash-tool.ts'
import { loadPi } from '../../src/core/pi-runtime.ts'
import { makeClaims } from '../workspace/workspace-check-support.ts'

const { claim, passed } = makeClaims()
const { api } = await Effect.runPromise(loadPi)
const dir = mkdtempSync(join(tmpdir(), 'dev-tools-check-'))

const textOf = (content: readonly { readonly type: string; readonly text?: string }[]): string =>
  content
    .flatMap(item => (item.type === 'text' && typeof item.text === 'string' ? [item.text] : []))
    .join('\n')

const outputOf = (structured: unknown): string | undefined =>
  typeof structured === 'object' &&
  structured !== null &&
  'output' in structured &&
  typeof (structured as { output?: unknown }).output === 'string'
    ? (structured as { output: string }).output
    : undefined

try {
  await claim(
    'collapseCarriageReturns leaves clean text unchanged and collapses bare CR redraws',
    () => {
      const clean = 'line one\nline two\n'
      assert.equal(collapseCarriageReturns(clean), clean)
      assert.equal(collapseCarriageReturns('a\r\nb\r\n'), 'a\nb\n')
      assert.equal(collapseCarriageReturns('10%\r50%\r100%\n'), '100%\n')
      assert.equal(collapseCarriageReturns('progress 40%\rprogress 80%\r\n'), 'progress 80%\n')
      assert.equal(collapseCarriageReturns('10%\r50%\r'), '50%')
      assert.equal(collapseCarriageReturns('\r\r'), '')
      assert.equal(
        collapseCarriageReturns('start\n1%\r2%\r100% done\nend\n'),
        'start\n100% done\nend\n'
      )
    }
  )

  await claim(
    'createDevBashToolDefinition collapses CR on success, non-zero exit, and thrown errors while preserving clean output and clean errors',
    async () => {
      const bash = createDevBashToolDefinition(api, dir)
      const ctx = {
        sessionManager: api.SessionManager.inMemory(dir),
      } as unknown as Parameters<typeof bash.execute>[4]

      const progress = await bash.execute(
        'call-progress',
        { command: String.raw`printf '10%%\r50%%\r100%%\n'` },
        undefined,
        undefined,
        ctx
      )
      assert.equal(textOf(progress.content), '100%\n')
      assert.equal(outputOf(progress.structuredContent), '100%\n')

      const clean = await bash.execute(
        'call-clean',
        { command: String.raw`printf 'hello\nworld\n'` },
        undefined,
        undefined,
        ctx
      )
      assert.equal(textOf(clean.content), 'hello\nworld\n')
      assert.equal(outputOf(clean.structuredContent), 'hello\nworld\n')

      const nonZero = await bash.execute(
        'call-nonzero',
        { command: String.raw`printf '10%%\r99%%\rfailed\n'; exit 1` },
        undefined,
        undefined,
        ctx
      )
      assert.doesNotMatch(textOf(nonZero.content), /10%|99%/)
      assert.match(textOf(nonZero.content), /failed/)
      assert.equal(outputOf(nonZero.structuredContent), 'failed\n')

      const crTimeoutBash = createDevBashToolDefinition(api, dir, {
        operations: {
          exec: async (_command, _cwd, { onData }) => {
            onData(Buffer.from('10%\r99%\rworking\n'))
            throw new Error('timeout:1')
          },
        },
      })
      await assert.rejects(
        () =>
          crTimeoutBash.execute('call-cr-timeout', { command: 'fake' }, undefined, undefined, ctx),
        error => {
          assert.ok(error instanceof Error)
          assert.doesNotMatch(error.message, /10%|99%/)
          assert.match(error.message, /working/)
          assert.match(error.message, /Command timed out/)
          return true
        }
      )

      const cleanError = new Error('spawn failed cleanly')
      const cleanErrorBash = createDevBashToolDefinition(api, dir, {
        operations: {
          exec: async () => {
            throw cleanError
          },
        },
      })
      await assert.rejects(
        () =>
          cleanErrorBash.execute(
            'call-clean-error',
            { command: 'fake' },
            undefined,
            undefined,
            ctx
          ),
        error => error === cleanError
      )
    }
  )

  await claim('defineTool keeps bash definition valid for createDevBashToolDefinition', () => {
    const wrapped = api.defineTool(createDevBashToolDefinition(api, dir))
    assert.equal(wrapped.name, 'bash')
    assert.equal(typeof wrapped.execute, 'function')
  })

  console.log(`dev-tools-check: ${passed.length} claims passed`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
