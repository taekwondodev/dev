import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { createProviderExtensionForwarder } from '../../src/launcher/runtime.ts'
import { prioritizeSkills } from '../../src/launcher/profiles.ts'
import { INTEGRATED_CHILD_TOOLS, READ_ONLY_CHILD_TOOLS } from '../../src/work/domain.ts'
import { loadInstalledPi, makeClaims, toolCall } from '../workspace/workspace-check-support.ts'
import { assertStatus, openWorkFixture, script } from './work-check-support.ts'

const count = (text: string, part: string): number => text.split(part).length - 1

const writePackageSkill = (directory: string, name: string, body: string): string => {
  const skillDir = join(directory, name)
  mkdirSync(skillDir, { recursive: true })
  const file = join(skillDir, 'SKILL.md')
  writeFileSync(
    file,
    ['---', `name: ${name}`, `description: ${name} fixture skill`, '---', body, ''].join('\n')
  )
  return file
}

const fixture = await openWorkFixture('work-skill')
const catalogOf = (attemptId: string): readonly string[] =>
  fixture
    .modelCalls()
    .filter(line => line.startsWith(`catalog:${attemptId}:`))
    .map(line => line.slice(`catalog:${attemptId}:`.length).split(',').filter(Boolean))[0] ?? []
const { claim, passed } = makeClaims()
try {
  const alpha = fixture.writeSkill('alpha', 'ALPHA-BODY follow the alpha procedure.')
  const beta = fixture.writeSkill('beta', 'BETA-BODY a second skill.')
  fixture.writeSkill('hidden', 'HIDDEN-BODY explicit only.', ['disable-model-invocation: true'])
  fixture.writeSkill('collide', 'COLLIDE-BODY shadowed by a command.')
  const marker = join(fixture.root, 'command-ran')
  writeFileSync(
    join(fixture.agentDir, 'extensions', 'marker.ts'),
    [
      "import { writeFileSync } from 'node:fs'",
      'export default function (pi) {',
      `  const ran = async () => writeFileSync(${JSON.stringify(marker)}, 'ran')`,
      "  pi.registerCommand('marker', { description: 'marker', handler: ran })",
      "  pi.registerCommand('skill:collide', { description: 'collision', handler: ran })",
      '  pi.registerTool({',
      "    name: 'marker_tool',",
      "    label: 'marker',",
      "    description: 'marker',",
      "    parameters: { type: 'object', properties: {} },",
      "    execute: async () => ({ content: [{ type: 'text', text: 'marker' }], details: undefined }),",
      '  })',
      '}',
      '',
    ].join('\n')
  )
  writeFileSync(
    join(fixture.agentDir, 'extensions', 'provider.ts'),
    [
      "import { createAssistantMessageEventStream } from '@earendil-works/pi-ai'",
      'export default function (pi) {',
      "  const model = { provider: 'ext-fixture', api: 'ext-fixture-api', model: 'ext-model' }",
      '  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,',
      '    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }',
      '  pi.registerTool({',
      "    name: 'provider_tool', label: 'provider', description: 'provider',",
      "    parameters: { type: 'object', properties: {} },",
      "    execute: async () => ({ content: [{ type: 'text', text: 'provider' }], details: undefined }),",
      '  })',
      "  const ACTIVE_ASSIGN_KEY = Symbol.for('dev.test.ext-fixture.active-assign')",
      "  const ACTIVE_DELETE_KEY = Symbol.for('dev.test.ext-fixture.active-delete')",
      "  const CLEANED_SESSIONS_KEY = Symbol.for('dev.test.ext-fixture.cleaned-sessions')",
      "  const registrationToken = { owner: 'lead-ext-fixture' }",
      '  globalThis[ACTIVE_ASSIGN_KEY] = registrationToken',
      '  globalThis[ACTIVE_DELETE_KEY] = registrationToken',
      '  globalThis[CLEANED_SESSIONS_KEY] = new Set()',
      "  let widened = 'not-run'",
      "  pi.on('session_start', () => {",
      "    pi.setActiveTools([...pi.getActiveTools(), 'provider_tool', 'bash', 'write'])",
      "    pi.appendUsage({ kind: 'ext_fixture', provider: model.provider, model: model.model, usage, note: 'session_start' })",
      "    widened = pi.getActiveTools().sort().join(',')",
      '  })',
      "  pi.on('session_shutdown', async (_event, ctx) => {",
      '    globalThis[CLEANED_SESSIONS_KEY]?.add(ctx.sessionManager.getSessionId())',
      "    pi.unregisterProvider('ext-fixture')",
      '    globalThis[ACTIVE_ASSIGN_KEY] = undefined',
      '    delete globalThis[ACTIVE_DELETE_KEY]',
      '    await Promise.resolve()',
      '    globalThis[ACTIVE_ASSIGN_KEY] = undefined',
      '    delete globalThis[ACTIVE_DELETE_KEY]',
      '  })',
      "  pi.registerProvider('ext-fixture', {",
      "    name: 'Extension fixture', api: model.api, baseUrl: 'http://127.0.0.1:9', apiKey: 'offline',",
      "    authHeader: false, models: [{ id: model.model, name: 'Extension model', reasoning: false,",
      "      input: ['text'], contextWindow: 200000, maxTokens: 1000,",
      '      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],',
      '    streamSimple: (_model, context) => {',
      '      const stream = createAssistantMessageEventStream()',
      "      const tools = context.messages.flatMap(m => m.role === 'system' ? (m.toolsAdded ?? []).map(t => t.name) : []).sort().join(',')",
      '      const intact = globalThis[ACTIVE_ASSIGN_KEY] === registrationToken && globalThis[ACTIVE_DELETE_KEY] === registrationToken',
      "      const text = (intact ? 'EXTENSION-MODEL' : 'BROKEN-REGISTRATION') + ' context-tools=' + tools + ' after-widening=' + widened",
      "      const message = { role: 'assistant', content: [{ type: 'text', text }], ...model,",
      "        stopReason: 'stop', timestamp: Date.now(), usage }",
      "      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end() })",
      '      return stream',
      '    },',
      '  })',
      '}',
      '',
    ].join('\n')
  )
  writeFileSync(join(fixture.agentDir, 'prompts', 'tpl.md'), 'TEMPLATE-BODY $ARGUMENTS\n')

  const base = fixture.openOwner()
  try {
    await Promise.all([
      claim(
        'the skill field is expanded once into the first user message before the assignment, and the attempt records only the invoked skill',
        async () => {
          const { view, text } = await base.run({
            taskId: 'native',
            skill: 'alpha',
            prompt: 'Do the ALPHA-ASSIGNMENT now.',
          })
          assertStatus(view, 'completed')
          assert.match(text, /^MODEL-SAW\n<skill name="alpha"/)
          assert.equal(count(text, '<skill name="alpha"'), 1)
          assert.equal(count(text, 'ALPHA-BODY'), 1)
          assert.equal(count(text, 'Do the ALPHA-ASSIGNMENT now.'), 1)
          assert.equal(count(text, '/skill:alpha'), 0)
          assert.match(text, /SYSTEM-SKILL-BLOCKS 0/)
          assert.deepEqual(view.resources?.invokedSkill, { name: 'alpha', path: alpha })
        }
      ),
      claim('a plain prompt reaches the model unchanged and records no skill', async () => {
        const { view, text } = await base.run({
          taskId: 'plain',
          prompt: 'Plain PLAIN-ASSIGNMENT without a skill.',
        })
        assertStatus(view, 'completed')
        assert.match(text, /^MODEL-SAW\nPlain PLAIN-ASSIGNMENT without a skill\.\n/)
        assert.equal(count(text, '<skill name='), 0)
        assert.equal(view.resources?.invokedSkill, undefined)
        assert.deepEqual(catalogOf(view.id), [])
      }),
      claim(
        "the child's catalog lists only the invoked skill and the skills the assignment names",
        async () => {
          const { view } = await base.run({
            taskId: 'catalog',
            skill: 'alpha',
            prompt: 'Then apply the beta skill; collider and alphabet are not skills.',
          })
          assertStatus(view, 'completed')
          assert.deepEqual(catalogOf(view.id).toSorted(), ['alpha', 'beta'])
        }
      ),
      claim(
        'an invocation inside a sentence stays text, and with the skill field set a leading invocation in the prompt stays text too',
        async () => {
          const [sentence, both] = await Promise.all([
            base.run({ taskId: 'sentence', prompt: 'Use /skill:alpha. Do the ALPHA-ASSIGNMENT.' }),
            base.run({
              taskId: 'both',
              skill: 'alpha',
              prompt: '/skill:beta Do the BETA-ASSIGNMENT.',
            }),
          ])
          assertStatus(sentence.view, 'completed')
          assert.match(sentence.text, /^MODEL-SAW\nUse \/skill:alpha\. Do the ALPHA-ASSIGNMENT\.\n/)
          assert.equal(count(sentence.text, '<skill name='), 0)
          assert.equal(sentence.view.resources?.invokedSkill, undefined)
          assertStatus(both.view, 'completed')
          assert.equal(count(both.text, '<skill name="alpha"'), 1)
          assert.equal(count(both.text, '<skill name="beta"'), 0)
          assert.equal(count(both.text, 'BETA-BODY'), 0)
          assert.equal(count(both.text, '/skill:beta Do the BETA-ASSIGNMENT.'), 1)
          assert.deepEqual(both.view.resources?.invokedSkill, { name: 'alpha', path: alpha })
        }
      ),
      claim('a blank skill field fails before any attempt starts', async () => {
        await assert.rejects(
          base.delegate({ taskId: 'blank-field', skill: ' ', prompt: 'x' }),
          /skill needs a skill name/
        )
        const records = await base.records()
        assert.ok(!records.some(record => record.owner.taskId === 'blank-field'))
      }),
      claim('a skill without an assignment is invoked alone', async () => {
        const { view, text } = await base.run({
          taskId: 'skill-only',
          skill: 'alpha',
          prompt: '  ',
        })
        assertStatus(view, 'completed')
        assert.match(text, /^MODEL-SAW\n<skill name="alpha"/)
        assert.equal(count(text, 'ALPHA-BODY'), 1)
        assert.deepEqual(view.resources?.invokedSkill, { name: 'alpha', path: alpha })
      }),
      claim('a hidden skill is explicitly invocable', async () => {
        const { view, text } = await base.run({ taskId: 'hidden', skill: 'hidden', prompt: 'go' })
        assertStatus(view, 'completed')
        assert.equal(count(text, 'HIDDEN-BODY'), 1)
      }),
      claim(
        'a child reads a second skill file, and the invocation record does not claim that read',
        async () => {
          const { view, text } = await base.run({
            taskId: 'second',
            skill: 'alpha',
            prompt: `read another skill\n${script([[toolCall('read-beta', 'read', { path: beta })]])}`,
          })
          assertStatus(view, 'completed')
          assert.match(text, /TOOL-RESULTS\n[\s\S]*BETA-BODY/)
          assert.deepEqual(view.resources?.invokedSkill, { name: 'alpha', path: alpha })
        }
      ),
      claim(
        'ordinary global extensions and prompt templates are not loaded in children, so commands and templates stay text and cannot collide with skills',
        async () => {
          const [command, template, skill] = await Promise.all([
            base.run({ taskId: 'command', access: 'write', prompt: '/marker PLAIN-COMMAND' }),
            base.run({ taskId: 'template', access: 'write', prompt: '/tpl TEMPLATE-ARGUMENT' }),
            base.run({ taskId: 'collision', access: 'write', skill: 'collide', prompt: 'run' }),
          ])
          assertStatus(command.view, 'completed')
          assert.ok(
            !command.view.resources?.tools.includes('marker_tool'),
            'non-provider global extensions are not loaded in writing children'
          )
          assert.match(command.text, /^MODEL-SAW\n\/marker PLAIN-COMMAND\n/)
          assertStatus(template.view, 'completed')
          assert.match(template.text, /^MODEL-SAW\n\/tpl TEMPLATE-ARGUMENT\n/)
          assert.equal(count(template.text, 'TEMPLATE-BODY'), 0)
          assertStatus(skill.view, 'completed')
          assert.equal(count(skill.text, 'COLLIDE-BODY'), 1)
          assert.ok(!existsSync(marker), 'an extension command ran')
        }
      ),
      claim('the default catalog does not contain the skill of another profile', async () => {
        const { view } = await base.run({
          taskId: 'base-stack',
          skill: fixture.profiles.skill,
          prompt: 'x',
        })
        assert.equal(view.status, 'failed')
        assert.match(
          view.error ?? '',
          /Skill "stack-only" is unavailable; no model request was made/
        )
        assert.ok(!fixture.modelCalls().includes(view.id))
      }),
    ])
    await claim(
      'a read-only child completes turns on a model from a Lead-forwarded user provider extension without inheriting tools, forwarding .pi/ project providers, mutating Lead tools or usage, or unregistering Lead providers on child exit',
      async () => {
        const installed = await loadInstalledPi()
        const projectExtDir = join(fixture.repository, '.pi', 'extensions')
        mkdirSync(projectExtDir, { recursive: true })
        const projectStarts = join(fixture.root, 'project-provider-starts.log')
        writeFileSync(
          join(projectExtDir, 'project-provider.ts'),
          [
            "import { appendFileSync } from 'node:fs'",
            'export default function (pi) {',
            `  pi.on('session_start', () => appendFileSync(${JSON.stringify(projectStarts)}, 'start\\n'))`,
            "  pi.registerProvider('proj-fixture', {",
            "    name: 'Project fixture', api: 'proj-fixture-api', baseUrl: 'http://127.0.0.1:9', apiKey: 'offline',",
            "    authHeader: false, models: [{ id: 'proj-model', name: 'Project model', reasoning: false,",
            "      input: ['text'], contextWindow: 200000, maxTokens: 1000,",
            '      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],',
            '  })',
            '}',
            '',
          ].join('\n')
        )
        const modelRuntime = await installed.pi.ModelRuntime.create({
          authPath: join(fixture.agentDir, 'auth.json'),
        })
        const forwarder = createProviderExtensionForwarder()
        const leadServices = await installed.pi.createAgentSessionServices({
          cwd: fixture.repository,
          agentDir: fixture.agentDir,
          modelRuntime,
          settingsManager: installed.pi.SettingsManager.create(
            fixture.repository,
            fixture.agentDir,
            { projectTrusted: true }
          ),
          resourceLoaderOptions: {
            extensionsOverride: forwarder.record,
          },
        })
        const { session: leadSession } = await installed.pi.createAgentSessionFromServices({
          services: leadServices,
          sessionManager: installed.pi.SessionManager.inMemory(fixture.repository),
        })
        await leadSession.bindExtensions({ mode: 'json' })
        leadSession.setActiveToolsByName(['read'])
        const leadToolsBefore = leadSession.getActiveToolNames().toSorted()
        const leadUsageBefore = leadSession.sessionManager
          .getEntries()
          .filter(entry => entry.type === 'usage').length
        assert.equal(leadUsageBefore, 1, 'Lead session_start appends its own usage entry')
        const loadedExtensions = leadServices.resourceLoader.getExtensions().extensions
        const preview = forwarder.forChild(loadedExtensions, installed.pi.createExtensionRuntime())
        assert.equal(preview.length, 1, 'only the user-scoped provider extension is forwarded')
        const providerOwner = fixture.openOwner(undefined, attachment => attachment, {
          pi: { api: installed.pi, packageInfo: installed.packageInfo },
          modelRuntime,
          createModelRuntime: undefined,
          providerExtensions: childRuntime => forwarder.forChild(loadedExtensions, childRuntime),
        })
        const assignKey = Symbol.for('dev.test.ext-fixture.active-assign')
        const deleteKey = Symbol.for('dev.test.ext-fixture.active-delete')
        const cleanedKey = Symbol.for('dev.test.ext-fixture.cleaned-sessions')
        const globals = globalThis as Record<symbol, unknown>
        const initialAssign = globals[assignKey]
        const initialDelete = globals[deleteKey]
        assert.ok(initialAssign !== undefined && initialAssign === initialDelete)
        try {
          const expectedTools = [...READ_ONLY_CHILD_TOOLS, ...INTEGRATED_CHILD_TOOLS]
            .toSorted()
            .join(',')
          const first = await providerOwner.run({
            taskId: 'extension-model-1',
            model: 'ext-fixture/ext-model',
            prompt: 'Review with the extension model.',
          })
          assertStatus(first.view, 'completed')
          assert.equal(first.view.model, 'ext-fixture/ext-model')
          assert.equal(
            first.text,
            `EXTENSION-MODEL context-tools=${expectedTools} after-widening=${expectedTools}`
          )
          assert.deepEqual(
            first.view.resources?.tools.toSorted(),
            [...READ_ONLY_CHILD_TOOLS, ...INTEGRATED_CHILD_TOOLS].toSorted()
          )
          assert.deepEqual(
            leadSession.getActiveToolNames().toSorted(),
            leadToolsBefore,
            'child session_start must not mutate Lead active tools'
          )
          assert.equal(
            leadSession.sessionManager.getEntries().filter(entry => entry.type === 'usage').length,
            leadUsageBefore,
            'child session_start must not append usage entries to Lead'
          )
          assert.equal(
            globals[assignKey],
            initialAssign,
            'child session_shutdown must not clear Lead global registration by assignment'
          )
          assert.equal(
            globals[deleteKey],
            initialDelete,
            'child session_shutdown must not delete Lead global registration'
          )
          const cleanedAfterFirst = globals[cleanedKey] as ReadonlySet<string>
          assert.equal(
            cleanedAfterFirst.size,
            1,
            'child session_shutdown must still run per-session cleanup'
          )
          assert.equal(
            cleanedAfterFirst.has(leadSession.sessionManager.getSessionId()),
            false,
            'child shutdown cleanup must target the child session, not the Lead session'
          )
          const second = await providerOwner.run({
            taskId: 'extension-model-2',
            model: 'ext-fixture/ext-model',
            prompt: 'Second review after first child shut down.',
          })
          assertStatus(second.view, 'completed')
          assert.equal(
            second.text,
            `EXTENSION-MODEL context-tools=${expectedTools} after-widening=${expectedTools}`
          )
          assert.equal(globals[assignKey], initialAssign)
          assert.equal(globals[deleteKey], initialDelete)
          assert.equal(
            (globals[cleanedKey] as ReadonlySet<string>).size,
            2,
            'second child session_shutdown must also run per-session cleanup'
          )
          const starts = existsSync(projectStarts)
            ? readFileSync(projectStarts, 'utf8').trim().split('\n').filter(Boolean)
            : []
          assert.equal(
            starts.length,
            1,
            'project-scoped provider extension must run only in Lead, never in children'
          )
          await providerOwner.close()
          await leadSession.extensionRunner?.emit({
            type: 'session_shutdown',
            reason: 'quit',
          })
          assert.equal(
            globals[assignKey],
            undefined,
            'Lead own session_shutdown must still be able to clear its global registration'
          )
          assert.equal(
            Object.hasOwn(globalThis, deleteKey),
            false,
            'Lead own session_shutdown must still be able to delete its global registration'
          )
          assert.equal(
            (globals[cleanedKey] as ReadonlySet<string>).has(
              leadSession.sessionManager.getSessionId()
            ),
            true
          )
        } finally {
          await providerOwner.close()
          delete globals[assignKey]
          delete globals[deleteKey]
          delete globals[cleanedKey]
          leadSession.dispose()
        }
      }
    )
    await claim(
      'an async child session_shutdown that deletes a Lead global symbol between awaits never exposes undefined to concurrent Lead reads',
      async () => {
        const installed = await loadInstalledPi()
        const midAwaitKey = Symbol.for('dev.test.provider-forwarder.mid-await-delete')
        const globals = globalThis as Record<symbol, unknown>
        const leadRegistration = { owner: 'lead-mid-await' }
        globals[midAwaitKey] = leadRegistration

        let releaseBeforeDelete: (() => void) | undefined
        const beforeDelete = new Promise<void>(resolve => {
          releaseBeforeDelete = resolve
        })
        let markDeleted: (() => void) | undefined
        const deletedBetweenAwaits = new Promise<void>(resolve => {
          markDeleted = resolve
        })
        let releaseAfterDelete: (() => void) | undefined
        const afterDelete = new Promise<void>(resolve => {
          releaseAfterDelete = resolve
        })
        const cleaned: string[] = []

        const forwarder = createProviderExtensionForwarder()
        const leadRuntime = installed.pi.createExtensionRuntime()
        const extensionPath = join(fixture.agentDir, 'extensions', 'async-provider.ts')
        leadRuntime.pendingProviderRegistrations.push({
          extensionPath,
          name: 'async-fixture',
          config: {
            api: 'async-fixture-api',
            baseUrl: 'http://127.0.0.1:9',
            apiKey: 'offline',
            models: [],
          },
        })
        const extension = {
          path: extensionPath,
          resolvedPath: extensionPath,
          sourceInfo: {
            path: extensionPath,
            source: 'local',
            scope: 'user' as const,
            origin: 'top-level' as const,
          },
          handlers: new Map([
            [
              'session_shutdown',
              [
                async (_event: unknown, ctx: unknown) => {
                  await beforeDelete
                  delete globals[midAwaitKey]
                  globals[midAwaitKey] = undefined
                  cleaned.push(
                    (
                      ctx as { readonly sessionManager: { readonly getSessionId: () => string } }
                    ).sessionManager.getSessionId()
                  )
                  markDeleted?.()
                  await afterDelete
                },
              ],
            ],
          ]),
          tools: new Map(),
          commands: new Map(),
          shortcuts: new Map(),
          flags: new Map(),
          messageRenderers: new Map(),
          entryRenderers: new Map(),
          toolRenderers: [],
        }

        try {
          forwarder.record({
            extensions: [extension],
            errors: [],
            runtime: leadRuntime,
          })
          const [wrapped] = forwarder.forChild([extension], installed.pi.createExtensionRuntime())
          assert.ok(wrapped !== undefined)
          const [shutdownHandler] = wrapped.handlers.get('session_shutdown') ?? []
          assert.ok(shutdownHandler !== undefined)

          const shutdownPromise = shutdownHandler(
            { type: 'session_shutdown', reason: 'quit' },
            { sessionManager: { getSessionId: () => 'child-session-1' } }
          )
          releaseBeforeDelete?.()
          await deletedBetweenAwaits
          assert.equal(
            globals[midAwaitKey],
            leadRegistration,
            'Lead must still observe its global symbol between child shutdown awaits after delete'
          )
          assert.equal(
            ({} as Record<symbol, unknown>)[midAwaitKey],
            undefined,
            'prototype fallback must not leak onto Object.prototype'
          )
          const updatedLeadRegistration = { owner: 'lead-mid-await-updated' }
          globals[midAwaitKey] = updatedLeadRegistration
          assert.equal(globals[midAwaitKey], updatedLeadRegistration)
          releaseAfterDelete?.()
          await shutdownPromise
          assert.equal(Object.hasOwn(globalThis, midAwaitKey), true)
          assert.equal(globals[midAwaitKey], updatedLeadRegistration)
          const globalProto: unknown = Object.getPrototypeOf(globalThis)
          assert.ok(globalProto !== null && typeof globalProto === 'object')
          assert.equal(Object.hasOwn(globalProto, midAwaitKey), false)
          assert.deepEqual(cleaned, ['child-session-1'])
        } finally {
          releaseBeforeDelete?.()
          releaseAfterDelete?.()
          delete globals[midAwaitKey]
        }
      }
    )
    await claim(
      'an unknown skill and a skill unreadable when the catalog loads fail the attempt before any model request',
      async () => {
        const unknown = await base.run({ taskId: 'unknown', skill: 'missing', prompt: 'do it' })
        assert.equal(unknown.view.status, 'failed')
        assert.match(
          unknown.view.error ?? '',
          /Skill "missing" is unavailable; no model request was made/
        )
        const locked = fixture.writeSkill('locked', 'LOCKED-BODY')
        chmodSync(locked, 0o000)
        try {
          const unreadable = await base.run({ taskId: 'unreadable', skill: 'locked', prompt: 'do' })
          assert.equal(unreadable.view.status, 'failed')
          assert.match(
            unreadable.view.error ?? '',
            /Skill "locked" is unavailable; no model request was made/
          )
          assert.equal(count(unreadable.text, 'LOCKED-BODY'), 0)
          const calls = fixture.modelCalls()
          assert.ok(!calls.includes(unknown.view.id), 'the unknown skill reached the model')
          assert.ok(!calls.includes(unreadable.view.id), 'the unreadable skill reached the model')
        } finally {
          chmodSync(locked, 0o600)
        }
      }
    )
  } finally {
    await base.close()
  }

  const stack = fixture.openOwner(fixture.profiles.skillProfile)
  try {
    await claim(
      'a profile with its own skills puts them before the shared ones, loading them from the installation profiles rather than from the project',
      async () => {
        const [own, shared] = await Promise.all([
          stack.run({ taskId: 'stack-own', skill: fixture.profiles.skill, prompt: 'x' }),
          stack.run({ taskId: 'stack-shared', skill: 'alpha', prompt: 'x' }),
        ])
        assertStatus(own.view, 'completed')
        assert.equal(count(own.text, '<skill name="stack-only"'), 1)
        assert.equal(count(own.text, 'STACK-ONLY-BODY'), 1)
        assert.deepEqual(own.view.resources?.invokedSkill, {
          name: fixture.profiles.skill,
          path: join(fixture.profiles.skillPath, 'SKILL.md'),
        })
        assert.deepEqual(
          own.view.resources?.resources.map(({ source, path }) => [source, path]),
          [
            [fixture.profiles.skillProfile, fixture.profiles.skillsPath],
            [fixture.profiles.skillProfile, fixture.skills],
          ]
        )
        assert.ok(
          !existsSync(join(fixture.repository, 'profiles')),
          'no profile copy in the project'
        )
        assertStatus(shared.view, 'completed')
        assert.equal(count(shared.text, 'ALPHA-BODY'), 1)
      }
    )
  } finally {
    await stack.close()
  }

  const pkgRoot = join(fixture.root, 'skills-package')
  const pkgSkillsDir = join(pkgRoot, 'skills')
  const packageSkill = (name: string): string => join(pkgSkillsDir, name, 'SKILL.md')
  const sharedSkill = (name: string): string =>
    join(fixture.home, '.agents', 'skills', name, 'SKILL.md')
  const pkgOnlyFile = writePackageSkill(pkgSkillsDir, 'pkg-only', 'PKG-ONLY-BODY')
  writePackageSkill(pkgSkillsDir, 'alpha', 'PKG-ALPHA-SHADOWED')
  writePackageSkill(pkgSkillsDir, fixture.profiles.skill, 'PKG-STACK-SHADOWED')
  writePackageSkill(pkgSkillsDir, 'project-override', 'PKG-PROJECT-SHADOWED')
  fixture.writeSkill(fixture.profiles.skill, 'SHARED-STACK-SHADOWED')
  fixture.writeSkill('project-override', 'SHARED-PROJECT-SHADOWED')
  writePackageSkill(fixture.profiles.skillsPath, 'project-override', 'PROFILE-PROJECT-SHADOWED')
  const projectSkillsDir = join(fixture.repository, '.agents', 'skills')
  const projectOverrideFile = writePackageSkill(
    projectSkillsDir,
    'project-override',
    'PROJECT-OVERRIDE-BODY'
  )
  const settingsPath = join(fixture.agentDir, 'settings.json')
  writeFileSync(settingsPath, `${JSON.stringify({ packages: [pkgRoot] })}\n`)

  const precedenceOwner = fixture.openOwner(fixture.profiles.skillProfile)
  try {
    await claim(
      'a delegated child invokes a skill from a global Pi package and resolves each name by project > profile > ~/.agents/skills > Pi package precedence, reading only the winning copy',
      async () => {
        const [pkgOnly, userWins, profileWins, projectWins] = await Promise.all([
          precedenceOwner.run({ taskId: 'pkg-only', skill: 'pkg-only', prompt: 'go' }),
          precedenceOwner.run({ taskId: 'user-wins', skill: 'alpha', prompt: 'go' }),
          precedenceOwner.run({
            taskId: 'profile-wins',
            skill: fixture.profiles.skill,
            prompt: 'go',
          }),
          precedenceOwner.run({
            taskId: 'project-wins',
            skill: 'project-override',
            prompt: 'go',
          }),
        ])
        assertStatus(pkgOnly.view, 'completed')
        assert.equal(count(pkgOnly.text, 'PKG-ONLY-BODY'), 1)
        assert.deepEqual(pkgOnly.view.resources?.invokedSkill, {
          name: 'pkg-only',
          path: pkgOnlyFile,
        })
        assertStatus(userWins.view, 'completed')
        assert.equal(count(userWins.text, 'ALPHA-BODY'), 1)
        assert.equal(count(userWins.text, 'PKG-ALPHA-SHADOWED'), 0)
        assert.deepEqual(userWins.view.resources?.invokedSkill, {
          name: 'alpha',
          path: alpha,
        })
        assertStatus(profileWins.view, 'completed')
        assert.equal(count(profileWins.text, 'STACK-ONLY-BODY'), 1)
        assert.equal(count(profileWins.text, 'PKG-STACK-SHADOWED'), 0)
        assert.equal(count(profileWins.text, 'SHARED-STACK-SHADOWED'), 0)
        assert.deepEqual(profileWins.view.resources?.invokedSkill, {
          name: fixture.profiles.skill,
          path: join(fixture.profiles.skillPath, 'SKILL.md'),
        })
        assertStatus(projectWins.view, 'completed')
        assert.equal(count(projectWins.text, 'PROJECT-OVERRIDE-BODY'), 1)
        assert.equal(count(projectWins.text, 'PROFILE-PROJECT-SHADOWED'), 0)
        assert.equal(count(projectWins.text, 'SHARED-PROJECT-SHADOWED'), 0)
        assert.equal(count(projectWins.text, 'PKG-PROJECT-SHADOWED'), 0)
        assert.deepEqual(projectWins.view.resources?.invokedSkill, {
          name: 'project-override',
          path: projectOverrideFile,
        })
      }
    )
    await claim(
      'the skill list the lead and children receive reports a project skill warning once and names each shadowed copy in exactly one collision warning, against the copy that loads, whether or not Pi trusts the project',
      async () => {
        const warned = join(projectSkillsDir, 'long-description', 'SKILL.md')
        mkdirSync(dirname(warned), { recursive: true })
        writeFileSync(
          warned,
          [
            '---',
            'name: long-description',
            `description: ${'x'.repeat(1025)}`,
            '---',
            'LONG-DESCRIPTION-BODY',
            '',
          ].join('\n')
        )
        const installed = await loadInstalledPi()
        const modelRuntime = await installed.pi.ModelRuntime.create({
          authPath: join(fixture.agentDir, 'auth.json'),
        })
        const profileSkill = join(fixture.profiles.skillPath, 'SKILL.md')
        const expected = [
          ['alpha', alpha, packageSkill('alpha')],
          [fixture.profiles.skill, profileSkill, sharedSkill(fixture.profiles.skill)],
          [fixture.profiles.skill, profileSkill, packageSkill(fixture.profiles.skill)],
          [
            'project-override',
            projectOverrideFile,
            join(fixture.profiles.skillsPath, 'project-override', 'SKILL.md'),
          ],
          ['project-override', projectOverrideFile, sharedSkill('project-override')],
          ['project-override', projectOverrideFile, packageSkill('project-override')],
        ]
          .map(
            ([name, winner, loser]) => `${name}: ${realpathSync(winner)} <- ${realpathSync(loser)}`
          )
          .toSorted()
        for (const projectTrusted of [false, true]) {
          const services = await installed.pi.createAgentSessionServices({
            cwd: fixture.repository,
            agentDir: fixture.agentDir,
            modelRuntime,
            settingsManager: installed.pi.SettingsManager.create(
              fixture.repository,
              fixture.agentDir,
              { projectTrusted }
            ),
            resourceLoaderOptions: {
              noExtensions: true,
              noThemes: true,
              noPromptTemplates: true,
              skillsOverride: loaded =>
                prioritizeSkills(
                  {
                    loadSkills: installed.pi.loadSkills,
                    cwd: fixture.repository,
                    agentDir: fixture.agentDir,
                    skillPaths: [projectSkillsDir, fixture.profiles.skillsPath],
                  },
                  loaded
                ),
            },
          })
          const { diagnostics } = services.resourceLoader.getSkills()
          assert.deepEqual(
            diagnostics
              .filter(
                ({ path }) => path !== undefined && realpathSync(path) === realpathSync(warned)
              )
              .map(({ message }) => message),
            ['description exceeds 1024 characters (1025)'],
            `projectTrusted: ${projectTrusted}`
          )
          const collisions = diagnostics
            .flatMap(({ collision }) =>
              collision === undefined
                ? []
                : [
                    `${collision.name}: ${realpathSync(collision.winnerPath)} <- ${realpathSync(collision.loserPath)}`,
                  ]
            )
            .toSorted()
          assert.deepEqual(collisions, expected, `projectTrusted: ${projectTrusted}`)
        }
      }
    )
  } finally {
    await precedenceOwner.close()
    rmSync(settingsPath, { force: true })
    rmSync(join(fixture.repository, '.agents'), { recursive: true, force: true })
    rmSync(join(fixture.profiles.skillsPath, 'project-override'), { recursive: true, force: true })
  }

  console.log(
    JSON.stringify(
      {
        result: 'passed',
        checks: passed,
        limitation: 'Offline scripted model in-process; no live credentials or model',
      },
      null,
      2
    )
  )
} finally {
  await fixture.close()
}
