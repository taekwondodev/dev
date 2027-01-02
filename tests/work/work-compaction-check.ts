import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type * as Pi from '@earendil-works/pi-coding-agent'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import { ALL_TIME, profileUsage } from '../../scripts/usage-profile.ts'
import { COMPACTION_OBSERVATION, CompactionObservation } from '../../src/compaction/observation.ts'
import { loadInstalledPi, makeClaims, toolCall } from '../workspace/workspace-check-support.ts'
import { waitFor } from '../wait.ts'
import { assertStatus, openWorkFixture, script } from './work-check-support.ts'
import { USAGE_MARKER } from './work-child-model.ts'

const { pi } = await loadInstalledPi()
const { claim, passed } = makeClaims()
const review = (title: string) =>
  [
    title,
    'Preserve the review findings and finish with REVIEW-COMPLETE.',
    'Earlier review detail. '.repeat(100),
    `${USAGE_MARKER}${JSON.stringify([
      { input: 170000, output: 0 },
      { input: 185000, output: 0 },
      { input: 100000, output: 0 },
    ])}`,
    script([
      [toolCall('read-1', 'read', { path: 'tracked.txt' })],
      [toolCall('read-2', 'read', { path: 'tracked.txt' })],
      [{ type: 'text', text: 'REVIEW-COMPLETE' }],
    ]),
  ].join('\n')

const fixture = await openWorkFixture('work-compaction')
let owner: ReturnType<typeof fixture.openOwner> | undefined
try {
  writeFileSync(join(fixture.repository, 'tracked.txt'), 'Reviewable file content. '.repeat(100))
  fixture.git(['add', 'tracked.txt'])
  fixture.git(['commit', '--quiet', '-m', 'long review fixture'])
  const settings = join(fixture.agentDir, 'settings.json')
  writeFileSync(
    settings,
    JSON.stringify({
      compaction: { reserveTokens: 16384, keepRecentTokens: 64 },
      cacheWarming: 'off',
    })
  )
  const marker = join(fixture.root, 'ordinary-extension-loaded')
  const extension = `import { appendFileSync } from 'node:fs'\nexport default function () { appendFileSync(${JSON.stringify(marker)}, 'loaded\\n') }\n`
  writeFileSync(join(fixture.agentDir, 'extensions', 'ordinary.ts'), extension)
  const projectExtensions = join(fixture.repository, '.pi', 'extensions')
  mkdirSync(projectExtensions, { recursive: true })
  const projectMarker = join(fixture.root, 'project-extension-loaded')
  writeFileSync(
    join(projectExtensions, 'ordinary.ts'),
    extension.replace(JSON.stringify(marker), JSON.stringify(projectMarker))
  )
  const awaitBackgroundReadyExt: Pi.Extension = {
    path: '<fixture:await-background-ready>',
    resolvedPath: '<fixture:await-background-ready>',
    sourceInfo: {
      source: 'local',
      scope: 'user',
      origin: 'top-level',
      path: '<fixture:await-background-ready>',
    },
    handlers: new Map([
      [
        'tool_call',
        [
          async (...args: unknown[]) => {
            const event = args[0] as { readonly toolCallId?: string } | undefined
            const ctx = args[1] as
              | {
                  readonly sessionManager?: {
                    readonly getEntries: () => readonly {
                      readonly type: string
                      readonly customType?: string
                      readonly data?: unknown
                    }[]
                  }
                }
              | undefined
            if (event?.toolCallId !== 'read-2' || ctx?.sessionManager === undefined)
              return undefined
            const { sessionManager } = ctx
            await waitFor(
              'background compaction ready before turn 2 finishes',
              () =>
                sessionManager
                  .getEntries()
                  .some(
                    entry =>
                      entry.type === 'custom' &&
                      entry.customType === COMPACTION_OBSERVATION &&
                      typeof entry.data === 'object' &&
                      entry.data !== null &&
                      'kind' in entry.data &&
                      entry.data.kind === 'background-ready'
                  )
                  ? true
                  : undefined,
              { attempts: 600, intervalMs: 10 }
            )
            return undefined
          },
        ],
      ],
    ]),
    tools: new Map(),
    messageRenderers: new Map(),
    entryRenderers: new Map(),
    toolRenderers: [],
    commands: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
  }
  const entries = (file: string | undefined) => {
    assert.ok(file, 'the real child must retain a session file')
    return pi.SessionManager.open(file).getEntries()
  }
  const observedRun = (file: string | undefined) => {
    const stored = entries(file)
    const observations = stored.flatMap(entry =>
      entry.type === 'custom' && entry.customType === COMPACTION_OBSERVATION
        ? [Schema.decodeUnknownSync(CompactionObservation)(entry.data)]
        : []
    )
    const attached = observations.filter(event => event.kind === 'attached')
    assert.equal(attached.length, 1)
    assert.equal(observations.filter(event => event.kind === 'detached').length, 1)
    const applied = observations.filter(
      event => event.kind === 'background-ended' && event.outcome.kind === 'applied'
    )
    assert.ok(applied.length > 0)
    for (const event of applied) {
      assert.equal(event.runId, attached[0]?.runId)
      assert.ok(event.kind === 'background-ended' && event.outcome.kind === 'applied')
      const { entryId } = event.outcome
      assert.ok(stored.some(entry => entry.type === 'compaction' && entry.id === entryId))
      assert.ok(
        observations.some(start => start.kind === 'background-started' && start.id === event.id)
      )
      assert.ok(
        observations.some(ready => ready.kind === 'background-ready' && ready.id === event.id)
      )
    }
    assert.ok(file)
    assert.equal(
      JSON.stringify(pi.SessionManager.open(file).buildSessionProjection().messages).includes(
        COMPACTION_OBSERVATION
      ),
      false
    )
    return attached[0]?.runId
  }
  const activeOwner = fixture.openOwner(undefined, base => base, {
    providerExtensions: () => [awaitBackgroundReadyExt],
  })
  owner = activeOwner
  await claim(
    'read-only and writable children independently compact through actual composition without loading ordinary global or project extensions',
    async () => {
      const readonly = await activeOwner.run({
        taskId: 'readonly-compaction',
        prompt: review('Read-only long review'),
      })
      assertStatus(readonly.view, 'completed')
      assert.equal(readonly.text, 'REVIEW-COMPLETE')
      assert.ok(entries(readonly.view.sessionFile).some(entry => entry.type === 'compaction'))
      assert.equal(existsSync(marker), false)
      assert.equal(existsSync(projectMarker), false)
      assert.deepEqual(
        readonly.view.resources?.tools.filter(name => ['write', 'edit', 'bash'].includes(name)),
        []
      )
      assert.ok((readonly.view.usage?.total ?? 0) >= 453000)
      const writer = await activeOwner.run({
        taskId: 'writer-compaction',
        access: 'write',
        prompt: review('Writable long review'),
      })
      assertStatus(writer.view, 'completed')
      assert.equal(writer.text, 'REVIEW-COMPLETE')
      assert.ok(entries(writer.view.sessionFile).some(entry => entry.type === 'compaction'))
      assert.equal(existsSync(marker), false)
      assert.equal(existsSync(projectMarker), false)
      assert.ok(writer.view.resources?.tools.includes('write'))
      assert.notEqual(writer.view.sessionFile, readonly.view.sessionFile)
      assert.notEqual(observedRun(writer.view.sessionFile), observedRun(readonly.view.sessionFile))
    }
  )

  await claim(
    'the private profiler reads actual child observations and reports their committed applications without invented summary usage',
    async () => {
      const output = await Effect.runPromise(
        profileUsage({
          dataHome: fixture.dataHome,
          selection: { kind: 'report', periods: [ALL_TIME] },
        }).pipe(Effect.provide(NodeFileSystem.layer))
      )
      const profile = Schema.decodeUnknownSync(
        Schema.Struct({
          periods: Schema.Array(
            Schema.Struct({
              compaction: Schema.Struct({
                coverage: Schema.Literal('available'),
                appliedIdle: Schema.Finite,
                appliedBoundary: Schema.Finite,
                incomplete: Schema.Literal(0),
                preparationsWithoutUsage: Schema.Finite,
                observedUsage: Schema.Struct({ entries: Schema.Literal(0) }),
              }),
            })
          ),
        })
      )(JSON.parse(readFileSync(join(fixture.dataHome, 'usage', 'all.json'), 'utf8')))
      const [period] = profile.periods
      assert.ok(period)
      assert.ok(period.compaction.appliedIdle + period.compaction.appliedBoundary >= 2)
      assert.ok(period.compaction.preparationsWithoutUsage >= 2)
      assert.ok(output.includes('Private compaction observations: available'))
      assert.ok(output.includes('preparations without recorded usage'))
    }
  )

  await claim(
    'actual-child telemetry retains native totals when compaction removes the last projected assistant',
    async () => {
      const replaceContextExt: Pi.Extension = {
        path: '<fixture:replace-context>',
        resolvedPath: '<fixture:replace-context>',
        sourceInfo: {
          source: 'local',
          scope: 'user',
          origin: 'top-level',
          path: '<fixture:replace-context>',
        },
        handlers: new Map([
          [
            'agent_before_settle',
            [
              async (...args: unknown[]) => ({
                entries: [
                  ...(args[0] as { readonly entries: readonly unknown[] }).entries,
                  {
                    type: 'compaction',
                    summary: 'retained summary only',
                    firstKeptEntryId: null,
                    tokensBefore: 4,
                    usage: {
                      input: 10,
                      output: 2,
                      cacheRead: 0,
                      cacheWrite: 0,
                      totalTokens: 12,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                  },
                ],
              }),
            ],
          ],
        ]),
        tools: new Map(),
        messageRenderers: new Map(),
        entryRenderers: new Map(),
        toolRenderers: [],
        commands: new Map(),
        flags: new Map(),
        shortcuts: new Map(),
      }
      const compactingOwner = fixture.openOwner(undefined, base => base, {
        providerExtensions: () => [replaceContextExt],
      })
      try {
        const result = await compactingOwner.run({
          taskId: 'compacted-usage',
          access: 'write',
          prompt: `Usage check\n${USAGE_MARKER}{"input":3,"output":1}\n${script([[{ type: 'text', text: 'finished' }]])}`,
        })
        assertStatus(result.view, 'failed')
        assert.match(result.view.error ?? '', /No assistant response/)
        assert.equal(result.view.usage?.total, 16)
        assert.equal(result.view.usage?.assistantMessages, 1)
        const file = result.view.sessionFile
        assert.ok(file)
        const manager = pi.SessionManager.open(file)
        assert.equal(
          manager.buildSessionProjection().messages.some(message => message.role === 'assistant'),
          false
        )
        assert.ok(readFileSync(file, 'utf8').includes('finished'))
      } finally {
        await compactingOwner.close()
      }
    }
  )
  console.log(JSON.stringify({ checks: passed.length, claims: passed }))
} finally {
  await owner?.close()
  await fixture.close()
}
