import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  renameSync,
  symlinkSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as Effect from 'effect/Effect'
import * as Stream from 'effect/Stream'
import {
  WorkspaceError,
  type WorkspaceExecution,
  type WorkspaceExecutionFact,
  type WorkspaceGrant,
  type WorkspaceOperation,
} from '../../src/workspace-domain.ts'
import { unsupportedAuthorityStorage, WorkspaceAuthority } from '../../src/workspace-authority.ts'
import { canonicalGitWorkspace } from '../../src/workspace-git.ts'
import { authorityPaths } from '../../src/workspace-authority-root.ts'
import { conversationRecord } from '../../src/workspace-attachment.ts'
import {
  acquireConversationPresence,
  acquirePathGates,
  releaseGates,
} from '../../src/workspace-gates.ts'
import { native } from '../../src/native.ts'
import { deferred, equalWith, makeClaims } from './workspace-check-support.ts'
import {
  faultInjector,
  openLifecycle,
  type TestAttachment,
  type TestLifecycle,
} from './workspace-test-lifecycle.ts'

const inside = (parent: string, path: string) => {
  const offset = relative(parent, path)
  return offset === '' || (!offset.startsWith('..') && !isAbsolute(offset))
}

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dev-workspace-authority-check-')))
const { claim, passed } = makeClaims()
const repo = join(sandbox, 'repo')
const root = join(sandbox, 'authority')
const moduleUrl = new URL('./workspace-test-lifecycle.ts', import.meta.url).href
const srcSpecifier = (module: string) =>
  JSON.stringify(new URL(`../../src/${module}`, import.meta.url).href)
mkdirSync(repo)
const git = (args: readonly string[], cwd = repo): string => {
  const result = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}
const initRepository = (path: string, file: string, content: string): string => {
  mkdirSync(path)
  git(['init', '--quiet', '-b', 'main'], path)
  git(['config', 'user.name', 'Workspace Authority Test'], path)
  git(['config', 'user.email', 'workspace-authority@example.invalid'], path)
  writeFileSync(join(path, file), content)
  git(['add', file], path)
  git(['commit', '--quiet', '-m', 'fixture'], path)
  return git(['rev-parse', 'HEAD'], path)
}
const conversation = (name: string) => {
  const dataHome = join(sandbox, `data-${name}`)
  mkdirSync(dataHome, { recursive: true })
  const sessionFile = join(dataHome, 'session.jsonl')
  writeFileSync(sessionFile, '{}\n', { mode: 0o600 })
  return { sessionId: `session-${name}`, sessionFile, dataHome }
}
const initializeSeparateRepository = (path: string, common: string) => {
  mkdirSync(path)
  git(['init', '--quiet', '-b', 'main', '--separate-git-dir', common], path)
  git(['config', 'user.name', 'Identity Replacement Test'], path)
  git(['config', 'user.email', 'identity-replacement@example.invalid'], path)
  writeFileSync(join(path, 'tracked.txt'), 'replacement fixture\n')
  git(['add', 'tracked.txt'], path)
  git(['commit', '--quiet', '-m', 'fixture'], path)
}
const authorizeRead = async (
  authorityRoot: string,
  path: string,
  session: ReturnType<typeof conversation>
) => {
  const owner = await openLifecycle({ root: authorityRoot })
  let attachment: TestAttachment | undefined
  try {
    attachment = await owner.attach({ conversation: session, cwd: path })
    return { outcome: (await attachment.authorize({ kind: 'read' })).kind }
  } catch (cause) {
    return {
      outcome: cause instanceof WorkspaceError ? cause.outcome : 'error',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  } finally {
    await attachment?.close()
    await owner.close()
  }
}
const replaceDirectoryAtSamePath = (path: string) => {
  const backup = `${path}.original`
  renameSync(path, backup)
  cpSync(backup, path, { recursive: true })
}
const expectWorkspaceError = async (
  promise: Promise<unknown>,
  outcome: WorkspaceError['outcome']
) => {
  await assert.rejects(
    promise,
    error => error instanceof WorkspaceError && error.outcome === outcome
  )
}
const switchStage = async (reader: TestLifecycle, operationId: string) =>
  (await reader.inspect({})).flatMap(view => view.pending).find(item => item.id === operationId)
    ?.stage

const children = new Set<ReturnType<typeof spawn>>()
process.on('exit', () => {
  for (const child of children) child.kill('SIGKILL')
})
const runChild = (code: string): Promise<string> =>
  new Promise((resolveOutput, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.add(child)
    child.once('close', () => children.delete(child))
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    child.once('error', reject)
    child.once('close', codeValue =>
      codeValue === 0
        ? resolveOutput(stdout.trim())
        : reject(new Error(`Child failed (${codeValue}): ${stderr}`))
    )
  })
const deviceObserver = join(sandbox, 'simulated-device.mjs')
writeFileSync(
  deviceObserver,
  `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { resolve, sep } from 'node:path'
import { native } from ${srcSpecifier('native.ts')}
const addon = native()
const applies = path => {
  const base = process.env.DEV_IDENTITY_PATH
  const resolved = resolve(String(path))
  return base !== undefined && (resolved === base || resolved.startsWith(base + sep))
}
const observe = original => (path, options) => {
  const result = original(path, options)
  if (result === undefined || result === null) return result
  if (!applies(path)) return result
  const device = process.env.DEV_IDENTITY_DEVICE
  return new Proxy(result, {
    get(target, property) {
      if (property === 'dev' && device !== undefined)
        return typeof target.dev === 'bigint' ? BigInt(device) : Number(device)
      return Reflect.get(target, property, target)
    }
  })
}
fs.statSync = observe(fs.statSync)
fs.lstatSync = observe(fs.lstatSync)
const behavior = () => {
  const control = process.env.DEV_IDENTITY_CONTROL
  if (control !== undefined && fs.existsSync(control)) return fs.readFileSync(control, 'utf8')
  return process.env.DEV_IDENTITY_BEHAVIOR ?? ''
}
const originalObservations = addon.observeDirectories
addon.observeDirectories = paths => {
  const observed = originalObservations(paths)
  if (!Array.isArray(observed)) return observed
  const result = []
  for (let index = 0; index < observed.length; index += 1) {
    const tuple = observed[index]
    const path = paths[index]
    if (!applies(path)) {
      result.push(tuple)
      continue
    }
    if (behavior() === 'fail') throw new Error('fixture volume UUID lookup failure')
    if (behavior() === 'replace') {
      const base = process.env.DEV_IDENTITY_PATH
      fs.renameSync(base, base + '.identity-original')
      fs.cpSync(base + '.identity-original', base, { recursive: true })
      const after = fs.lstatSync(path, { bigint: true })
      if (String(after.ino) !== tuple[1]) return { kind: 'changed', index }
    }
    result.push([process.env.DEV_IDENTITY_DEVICE ?? tuple[0], tuple[1], tuple[2]])
  }
  return result
}
syncBuiltinESMExports()
`
)
const simulatedDevice = (path: string, device: string, behavior = '', control = ''): string => `
  import { Worker } from 'node:worker_threads'
  const startWorker = (url, options) => new Worker(url, {
    ...options,
    env: { ...process.env, DEV_IDENTITY_PATH: ${JSON.stringify(path)}, DEV_IDENTITY_DEVICE: ${JSON.stringify(device)}, DEV_IDENTITY_BEHAVIOR: ${JSON.stringify(behavior)}, DEV_IDENTITY_CONTROL: ${JSON.stringify(control)} },
    execArgv: [...(options.execArgv ?? []), '--import', ${JSON.stringify(pathToFileURL(deviceObserver).href)}]
  })
`
const processExecution = (name: string): WorkspaceExecution => ({
  sessionId: `${name}-session`,
  taskKey: `${name}-task`,
  attemptId: `${name}-attempt`,
  generation: `${name}-generation`,
})
const foreignExecution = (attemptId: string): WorkspaceExecution => ({
  sessionId: 'delegated-session',
  taskKey: 'foreign',
  attemptId,
  generation: 'foreign',
})
const liveProcess = {
  pid: process.pid,
  parent: process.ppid,
  group: process.pid,
  birth: 'authority-check',
}
const startProcessUse = async (
  attachment: TestAttachment,
  grant: WorkspaceGrant,
  launched: WorkspaceExecution
) => {
  await attachment.reportExecution(grant, { kind: 'launch-intent', execution: launched })
  await attachment.reportExecution(grant, { kind: 'spawned', process: liveProcess })
  await attachment.reportExecution(grant, { kind: 'started' })
}
const endProcessUse = async (attachment: TestAttachment, grant: WorkspaceGrant) => {
  await attachment.reportExecution(grant, { kind: 'observed', processes: [] })
  await attachment.reportExecution(grant, {
    kind: 'quiescent',
    reason: 'fixture process family observed gone',
  })
}
const findUse = async (lifecycleValue: TestLifecycle, useId: string) =>
  (await lifecycleValue.inspect({})).flatMap(view => view.uses).find(use => use.id === useId)
const ready = (result: Awaited<ReturnType<TestAttachment['authorizeWriter']>>) => {
  if (result.kind !== 'ready') throw new Error(`Expected a ready grant, got ${result.kind}`)
  return result.grant
}
const refusedWithoutCommits = (checkout: string, holder: string | undefined) => ({
  outcome: 'blocked',
  message: `Checkout ${checkout} has no commits to create a worktree from. Another session is writing here or dev cannot confirm it stopped. The call did not run; retry once that session's work is confirmed stopped. ${
    holder === undefined
      ? "Once nothing that ended sessions started still works in this repository's pre-existing checkouts, the user may run dev workspace release pre-existing in this repository, which clears the records of ended sessions in all its pre-existing checkouts that no task keeps and keeps their files."
      : `Once nothing still works in any of the task's checkouts, the user may run dev workspace release ${holder}, which deletes all of that task's managed worktrees and artifacts.`
  }`,
})
const resolveDefaultRoot = (
  installation: URL,
  cwd: string,
  env: Readonly<Record<string, string>>
): string => {
  const resolver = new URL('src/workspace-authority-root.ts', installation).href
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { defaultAuthorityRoot } = await import(${JSON.stringify(resolver)})
      process.stdout.write(JSON.stringify(defaultAuthorityRoot()))`,
    ],
    { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 }
  )
  if (result.status !== 0 || result.stdout.length === 0)
    throw new Error(`The default root was not resolved (${result.status}): ${result.stderr}`)
  const resolved: unknown = JSON.parse(result.stdout)
  if (typeof resolved !== 'string') throw new Error('The resolver returned a non-string root')
  return resolved
}

try {
  git(['init', '--quiet', '-b', 'main'])
  git(['config', 'user.name', 'Workspace Authority Test'])
  git(['config', 'user.email', 'workspace-authority@example.invalid'])
  writeFileSync(join(repo, 'tracked.txt'), 'committed fixture\n')
  writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n')
  git(['add', 'tracked.txt', '.gitignore'])
  git(['commit', '--quiet', '-m', 'fixture'])
  const commit = git(['rev-parse', 'HEAD'])

  await claim(
    'a fresh attachment and a resumed conversation recognize the same checkout when its observed device number changes after reopening the authority',
    async () => {
      const identityRepo = join(sandbox, 'reboot-identity-repo')
      const identityRoot = join(sandbox, 'reboot-identity-authority')
      initRepository(identityRepo, 'tracked.txt', 'reboot identity fixture\n')
      const resumedConversation = conversation('reboot-identity-resume')
      const freshConversation = conversation('reboot-identity-fresh')
      const initial = JSON.parse(
        await runChild(`
          ${simulatedDevice(identityRepo, '16777234')}
          const { openLifecycle } = await import(${JSON.stringify(moduleUrl)})
          const lifecycle = await openLifecycle({ root: ${JSON.stringify(identityRoot)}, startWorker })
          let attachment
          let outcome
          try {
            attachment = await lifecycle.attach({ conversation: ${JSON.stringify(resumedConversation)}, cwd: ${JSON.stringify(identityRepo)} })
            outcome = (await attachment.authorize({ kind: 'read' })).kind
          } catch (error) {
            outcome = error.outcome ?? 'error'
          } finally {
            if (attachment) await attachment.close()
            await lifecycle.close()
          }
          console.log(JSON.stringify({ outcome }))
        `)
      ) as { outcome: string }
      assert.equal(initial.outcome, 'ready')
      const reopened = JSON.parse(
        await runChild(`
          ${simulatedDevice(identityRepo, '16777232')}
          const { openLifecycle } = await import(${JSON.stringify(moduleUrl)})
          const lifecycle = await openLifecycle({ root: ${JSON.stringify(identityRoot)}, startWorker })
          const attach = async conversation => {
            let attachment
            try {
              attachment = await lifecycle.attach({ conversation, cwd: ${JSON.stringify(identityRepo)} })
              return { outcome: (await attachment.authorize({ kind: 'read' })).kind }
            } catch (error) {
              return { outcome: error.outcome ?? 'error', message: error.message }
            } finally {
              if (attachment) await attachment.close()
            }
          }
          const fresh = await attach(${JSON.stringify(freshConversation)})
          const resumed = await attach(${JSON.stringify(resumedConversation)})
          await lifecycle.close()
          console.log(JSON.stringify({ fresh, resumed }))
        `)
      ) as {
        fresh: { outcome: string; message?: string }
        resumed: { outcome: string; message?: string }
      }
      assert.deepEqual(reopened, {
        fresh: { outcome: 'ready' },
        resumed: { outcome: 'ready' },
      })
    }
  )

  await claim(
    'native volume UUID lookup failures refuse without fallback and path replacement during lookup is detected',
    async () => {
      for (const behavior of ['fail', 'replace'] as const) {
        const path = join(sandbox, `resolver-${behavior}-repo`)
        const authorityRoot = join(sandbox, `resolver-${behavior}-authority`)
        initRepository(path, 'tracked.txt', `resolver ${behavior} fixture\\n`)
        const outcome = JSON.parse(
          await runChild(`
            ${simulatedDevice(path, '16777232', behavior)}
            const { openLifecycle } = await import(${JSON.stringify(moduleUrl)})
            const lifecycle = await openLifecycle({ root: ${JSON.stringify(authorityRoot)}, startWorker })
            let attachment
            let result
            let message
            try {
              attachment = await lifecycle.attach({ conversation: ${JSON.stringify(conversation(`resolver-${behavior}`))}, cwd: ${JSON.stringify(path)} })
              result = (await attachment.authorize({ kind: 'read' })).kind
            } catch (error) {
              result = error.outcome ?? 'error'
              message = error.message
            } finally {
              if (attachment) await attachment.close()
              await lifecycle.close()
            }
            console.log(JSON.stringify({ outcome: result, message }))
          `)
        ) as { outcome: string; message?: string }
        assert.equal(
          outcome.outcome,
          behavior === 'replace' ? 'review-required' : 'unavailable',
          JSON.stringify(outcome)
        )
        if (behavior !== 'replace')
          assert.match(outcome.message ?? '', /Cannot observe persistent filesystem identity/)
      }
    }
  )

  await claim(
    'one process looks up volume identity afresh under a non-ASCII path: a failing lookup refuses admission and a recovered lookup admits again',
    async () => {
      const path = join(sandbox, 'resolver-fresh-répertoire')
      const authorityRoot = join(sandbox, 'resolver-fresh-authority')
      const control = join(sandbox, 'resolver-fresh-control')
      initRepository(path, 'tracked.txt', 'resolver fresh fixture\n')
      const outcomes = JSON.parse(
        await runChild(`
          ${simulatedDevice(path, '16777232', '', control)}
          import { writeFileSync } from 'node:fs'
          const { openLifecycle } = await import(${JSON.stringify(moduleUrl)})
          const lifecycle = await openLifecycle({ root: ${JSON.stringify(authorityRoot)}, startWorker })
          const attachment = await lifecycle.attach({ conversation: ${JSON.stringify(conversation('resolver-fresh'))}, cwd: ${JSON.stringify(path)} })
          const outcomes = []
          try {
            for (const behavior of ['', 'fail', '']) {
              writeFileSync(${JSON.stringify(control)}, behavior)
              const started = performance.now()
              try {
                outcomes.push({ behavior, outcome: (await attachment.authorize({ kind: 'read' })).kind, ms: performance.now() - started })
              } catch (error) {
                outcomes.push({ behavior, outcome: error.outcome ?? 'error', ms: performance.now() - started })
              }
            }
          } finally {
            await attachment.close()
            await lifecycle.close()
          }
          console.log(JSON.stringify(outcomes))
        `)
      ) as { behavior: string; outcome: string; ms: number }[]
      assert.deepEqual(
        outcomes.map(({ behavior, outcome }) => ({ behavior, outcome })),
        [
          { behavior: '', outcome: 'ready' },
          { behavior: 'fail', outcome: 'review-required' },
          { behavior: '', outcome: 'ready' },
        ],
        JSON.stringify(outcomes)
      )
    }
  )

  await claim(
    'checkout, common-directory and Git-admin replacements at unchanged paths still refuse a resumed workspace',
    async () => {
      const checkoutPath = join(sandbox, 'replaced-checkout')
      const checkoutGitDir = join(sandbox, 'replaced-checkout-git')
      const checkoutAuthority = join(sandbox, 'replaced-checkout-authority')
      initializeSeparateRepository(checkoutPath, checkoutGitDir)
      const checkoutConversation = conversation('replaced-checkout')
      assert.deepEqual(await authorizeRead(checkoutAuthority, checkoutPath, checkoutConversation), {
        outcome: 'ready',
      })
      replaceDirectoryAtSamePath(checkoutPath)
      const checkoutResult = await authorizeRead(
        checkoutAuthority,
        checkoutPath,
        checkoutConversation
      )
      equalWith(checkoutResult.outcome, 'review-required', checkoutResult.message)

      const commonPath = join(sandbox, 'replaced-common-checkout')
      const commonGitDir = join(sandbox, 'replaced-common-git')
      const commonAuthority = join(sandbox, 'replaced-common-authority')
      initializeSeparateRepository(commonPath, commonGitDir)
      const commonConversation = conversation('replaced-common')
      assert.deepEqual(await authorizeRead(commonAuthority, commonPath, commonConversation), {
        outcome: 'ready',
      })
      replaceDirectoryAtSamePath(commonGitDir)
      const commonResult = await authorizeRead(commonAuthority, commonPath, commonConversation)
      equalWith(commonResult.outcome, 'review-required', commonResult.message)

      const sourcePath = join(sandbox, 'replaced-admin-source')
      const adminPath = join(sandbox, 'replaced-admin-worktree')
      const adminAuthority = join(sandbox, 'replaced-admin-authority')
      initRepository(sourcePath, 'tracked.txt', 'admin replacement fixture\n')
      git(['worktree', 'add', '--quiet', '--detach', adminPath, 'HEAD'], sourcePath)
      const adminDirectory = git(['rev-parse', '--path-format=absolute', '--git-dir'], adminPath)
      const adminConversation = conversation('replaced-admin')
      assert.deepEqual(await authorizeRead(adminAuthority, adminPath, adminConversation), {
        outcome: 'ready',
      })
      replaceDirectoryAtSamePath(adminDirectory)
      const adminResult = await authorizeRead(adminAuthority, adminPath, adminConversation)
      equalWith(adminResult.outcome, 'review-required', adminResult.message)
    }
  )

  const lifecycle = await openLifecycle({ root })
  const first = await lifecycle.attach({ conversation: conversation('first'), cwd: repo })
  const firstGrant = ready(await first.authorize({ kind: 'write' }))
  assert.equal(firstGrant.origin, 'pre-existing')
  assert.equal(firstGrant.checkout, realpathSync(repo))
  assert.ok(firstGrant.taskId && firstGrant.workspaceId && firstGrant.acquisitionId)
  writeFileSync(join(repo, 'tracked.txt'), 'staged working-tree edit\n')
  git(['add', 'tracked.txt'])
  writeFileSync(join(repo, 'untracked.txt'), 'untracked source data\n')
  writeFileSync(join(repo, 'ignored.txt'), 'ignored source data\n')

  await claim(
    'a reader in a second Node process coexists with the writer and is warned; a same-task duplicate writer is blocked',
    async () => {
      const childReaderConversation = conversation('subprocess-reader')
      const childWriterConversation = conversation('subprocess-writer')
      const subprocessEvidence = JSON.parse(
        await runChild(`
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(root)} })
        const reader = await lifecycle.attach({ conversation: ${JSON.stringify(childReaderConversation)}, cwd: ${JSON.stringify(repo)} })
        const read = await reader.authorize({ kind: 'read' })
        const attemptedWriter = await lifecycle.attach({ conversation: ${JSON.stringify(childWriterConversation)}, cwd: ${JSON.stringify(repo)},
          selection: { taskId: ${JSON.stringify(firstGrant.taskId)}, workspaceId: ${JSON.stringify(firstGrant.workspaceId)} } })
          .then(async attachment => {
            try { await attachment.authorize({ kind: 'write' }); return 'unexpected-ready' }
            catch (error) { return error.outcome ?? 'untyped-error' }
            finally { await attachment.close() }
          }, error => error.outcome ?? 'untyped-error')
        await reader.close()
        await lifecycle.close()
        console.log(JSON.stringify({ readerWarning: read.warning, attemptedWriter }))
      `)
      ) as { readerWarning?: string; attemptedWriter: string }
      assert.match(subprocessEvidence.readerWarning ?? '', /Another session can write here/)
      assert.equal(subprocessEvidence.attemptedWriter, 'blocked')
    }
  )

  const activeContender = await claim(
    'an active foreign writer isolates a contender into an exact-HEAD worktree without transferring staged, untracked or ignored data; the host callback can reenter attach',
    async () => {
      const activeContenderConversation = conversation('normal-active-contender')
      const contender = await lifecycle.attach({
        conversation: activeContenderConversation,
        cwd: repo,
      })
      const activeDecision = await contender.authorize({ kind: 'write' })
      if (activeDecision.kind !== 'handoff') throw new Error('Contended writer was not isolated')
      const activeTarget = activeDecision.handoff.target
      assert.equal(activeTarget.origin, 'managed')
      assert.equal(git(['rev-parse', 'HEAD'], activeTarget.checkout), commit)
      let callbackSawBinding = false
      await contender.handoff(activeDecision.handoff, async target => {
        const reentrant = await lifecycle.attach({
          conversation: activeContenderConversation,
          cwd: target.checkout,
          selection: { taskId: target.taskId!, workspaceId: target.workspaceId },
        })
        callbackSawBinding = reentrant.binding.workspaceId === target.workspaceId
        await reentrant.close()
        return 'confirmed'
      })
      assert.equal(callbackSawBinding, true)
      assert.equal(contender.binding.workspaceId, activeTarget.workspaceId)
      assert.equal(contender.binding.cwd, activeTarget.checkout)
      assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'staged working-tree edit\n')
      assert.equal(
        readFileSync(join(activeTarget.checkout, 'tracked.txt'), 'utf8'),
        'committed fixture\n'
      )
      assert.equal(readFileSync(join(repo, 'untracked.txt'), 'utf8'), 'untracked source data\n')
      assert.equal(readFileSync(join(repo, 'ignored.txt'), 'utf8'), 'ignored source data\n')
      assert.equal(existsSync(join(activeTarget.checkout, 'untracked.txt')), false)
      assert.equal(existsSync(join(activeTarget.checkout, 'ignored.txt')), false)
      const dirtySourceStatus = git(['status', '--short', '--ignored'], repo)
      assert.match(dirtySourceStatus, /M  tracked\.txt/)
      assert.match(dirtySourceStatus, /\?\? untracked\.txt/)
      assert.match(dirtySourceStatus, /!! ignored\.txt/)
      return contender
    }
  )

  const concurrentRepo = join(sandbox, 'concurrent-repo')
  const pausedCommit = initRepository(concurrentRepo, 'file.txt', 'fixture\n')
  const provisionProbe = (name: string) => {
    const conversationValue = conversation(name)
    return runChild(`
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(root)} })
        try {
          const attachment = await lifecycle.attach({ conversation: ${JSON.stringify(conversationValue)}, cwd: ${JSON.stringify(concurrentRepo)} })
          const result = await attachment.authorize({ kind: 'read' })
          await attachment.close()
          await lifecycle.close()
          console.log(JSON.stringify({ outcome: 'ready', repositoryId: result.grant.repositoryId, workspaceId: result.grant.workspaceId }))
        } catch (error) {
          await lifecycle.close()
          if (error.outcome !== 'blocked') throw error
          console.log(JSON.stringify({ outcome: 'blocked' }))
        }
      `).then(
      value =>
        JSON.parse(value) as {
          outcome: 'ready' | 'blocked'
          repositoryId?: string
          workspaceId?: string
        }
    )
  }
  await claim(
    'simultaneous cross-process repository provisioning converges on one identity',
    async () => {
      const provisioned = await Promise.all([
        provisionProbe('provision-one'),
        provisionProbe('provision-two'),
      ])
      assert.ok(provisioned.some(result => result.outcome === 'ready'))
      if (provisioned.some(result => result.outcome === 'blocked')) {
        const retryIndex = provisioned.findIndex(result => result.outcome === 'blocked')
        const name = retryIndex === 0 ? 'provision-one' : 'provision-two'
        provisioned[retryIndex] = await provisionProbe(name)
      }
      assert.equal(provisioned[0]?.outcome, 'ready')
      assert.equal(provisioned[1]?.outcome, 'ready')
      assert.equal(provisioned[1]?.repositoryId, provisioned[0]?.repositoryId)
      assert.equal(provisioned[0]?.workspaceId, provisioned[1]?.workspaceId)
    }
  )

  await claim(
    'a repository whose provisioning failed midway blocks no other repository, and its next attachment resumes it',
    async () => {
      const orphanRoot = join(sandbox, 'orphan-provisioning-authority')
      const orphans = await openLifecycle({ root: orphanRoot })
      const settledRepo = join(sandbox, 'orphan-settled-repo')
      const orphanRepo = join(sandbox, 'orphan-repo')
      initRepository(settledRepo, 'file.txt', 'settled\n')
      initRepository(orphanRepo, 'file.txt', 'orphan\n')
      const readIn = async (name: string, cwd: string) => {
        const attachment = await orphans.attach({ conversation: conversation(name), cwd })
        try {
          ready(await attachment.authorize({ kind: 'read' }))
        } finally {
          await attachment.close()
        }
      }
      try {
        await readIn('orphan-settled-first', settledRepo)
        const shards = join(orphanRoot, 'repos')
        chmodSync(shards, 0o500)
        try {
          await expectWorkspaceError(readIn('orphan-failed', orphanRepo), 'unavailable')
        } finally {
          chmodSync(shards, 0o700)
        }
        await readIn('orphan-settled-after', settledRepo)
        await readIn('orphan-resumed', orphanRepo)
      } finally {
        await orphans.close()
      }
    }
  )

  await claim(
    'a paused foreign reservation isolates a contender into an exact-HEAD worktree',
    async () => {
      const pausedOwner = await lifecycle.attach({
        conversation: conversation('paused-owner'),
        cwd: concurrentRepo,
      })
      ready(await pausedOwner.authorize({ kind: 'write' }))
      await pausedOwner.close()
      const pausedContender = await lifecycle.attach({
        conversation: conversation('paused-contender'),
        cwd: concurrentRepo,
      })
      const pausedDecision = await pausedContender.authorize({ kind: 'write' })
      if (pausedDecision.kind !== 'handoff') throw new Error('Paused reservation was not isolated')
      assert.equal(pausedDecision.handoff.target.origin, 'managed')
      assert.equal(git(['rev-parse', 'HEAD'], pausedDecision.handoff.target.checkout), pausedCommit)
      await pausedContender.handoff(pausedDecision.handoff, async () => 'confirmed')
      assert.equal(pausedContender.binding.workspaceId, pausedDecision.handoff.target.workspaceId)
      await pausedContender.close()
    }
  )

  const asks = await openLifecycle({ root: join(sandbox, 'ask-authority') })
  await claim(
    'a write that can ask, in a checkout a resumable task holds, is answered with that task, its head, changed files and last use and records nothing; joining then writes the same checkout for that task under a new acquisition, working separately is the exact-HEAD handoff, and a write that declares nothing isolates as before',
    async () => {
      const askRepo = join(sandbox, 'ask-repo')
      const askCommit = initRepository(askRepo, 'file.txt', 'fixture\n')
      git(['switch', '--quiet', '-c', 'feat/paused'], askRepo)
      writeFileSync(join(askRepo, 'file.txt'), 'changed\n')
      writeFileSync(join(askRepo, 'new.txt'), 'untracked\n')
      const startedAt = Date.now()
      const owner = await asks.attach({
        conversation: conversation('ask-owner'),
        cwd: askRepo,
      })
      const owned = ready(await owner.authorize({ kind: 'write' }))
      await owner.close()
      const recorded = async () => ({
        views: await asks.inspect({ cwd: askRepo }),
        worktrees: git(['worktree', 'list', '--porcelain'], askRepo),
      })
      const before = await recorded()

      const asking = await asks.attach({
        conversation: conversation('ask-joiner'),
        cwd: askRepo,
      })
      const asked = await asking.authorizeWriter({ kind: 'write' }, { kind: 'ask' })
      if (asked.kind !== 'paused') throw new Error(`The asking write was ${asked.kind}`)
      assert.equal(asked.task.taskId, owned.taskId)
      assert.equal(asked.task.workspaceId, owned.workspaceId)
      assert.equal(asked.task.reservationId, owned.reservationId)
      assert.equal(asked.task.path, askRepo)
      assert.deepEqual(asked.task.head, { kind: 'branch', name: 'feat/paused' })
      assert.equal(asked.task.changedFiles, 2)
      assert.ok(
        asked.task.lastUsedAt !== undefined &&
          asked.task.lastUsedAt >= startedAt &&
          asked.task.lastUsedAt <= Date.now(),
        String(asked.task.lastUsedAt)
      )
      assert.deepEqual(await recorded(), before, 'the question recorded nothing')
      assert.equal(asking.binding.taskId, undefined)
      assert.deepEqual(
        await asking.authorizeWriter({ kind: 'write' }, { kind: 'ask' }),
        asked,
        'asking again changes nothing'
      )

      const joined = ready(
        await asking.authorizeWriter(
          { kind: 'write' },
          {
            kind: 'join',
            taskId: asked.task.taskId,
            reservationId: asked.task.reservationId,
            reservationRevision: asked.task.reservationRevision,
          }
        )
      )
      assert.equal(joined.checkout, askRepo)
      assert.equal(joined.origin, 'pre-existing')
      assert.equal(joined.workspaceId, owned.workspaceId)
      assert.equal(joined.taskId, owned.taskId)
      assert.equal(joined.reservationId, owned.reservationId)
      assert.notEqual(joined.acquisitionId, owned.acquisitionId)
      assert.equal(asking.binding.taskId, owned.taskId)
      assert.equal(asking.binding.cwd, askRepo)
      assert.equal((await recorded()).worktrees, before.worktrees, 'joining allocated nothing')
      assert.equal(ready(await asking.authorize({ kind: 'write' })).useId, joined.useId)
      await asking.close()

      const separate = await asks.attach({
        conversation: conversation('ask-separate'),
        cwd: askRepo,
      })
      const again = await separate.authorizeWriter({ kind: 'write' }, { kind: 'ask' })
      if (again.kind !== 'paused') throw new Error(`The second asking write was ${again.kind}`)
      assert.notEqual(again.task.reservationRevision, asked.task.reservationRevision)
      const isolated = await separate.authorize({ kind: 'write' })
      if (isolated.kind !== 'handoff') throw new Error('Working separately did not isolate')
      assert.equal(isolated.handoff.target.origin, 'managed')
      assert.notEqual(isolated.handoff.target.taskId, owned.taskId)
      assert.equal(git(['rev-parse', 'HEAD'], isolated.handoff.target.checkout), askCommit)
      assert.ok(!existsSync(join(isolated.handoff.target.checkout, 'new.txt')))
      await separate.handoff(isolated.handoff, async () => 'confirmed')
      await separate.close()

      const silent = await asks.attach({
        conversation: conversation('ask-silent'),
        cwd: askRepo,
      })
      assert.equal((await silent.authorize({ kind: 'write' })).kind, 'handoff')
      await silent.close()
    }
  )

  await claim(
    'a live or unsettled use of the holder never yields the paused answer, and a join whose reservation was taken or released meanwhile attaches nothing: admission is evaluated afresh',
    async () => {
      const liveRepo = join(sandbox, 'ask-live-repo')
      initRepository(liveRepo, 'file.txt', 'fixture\n')
      const holder = await asks.attach({
        conversation: conversation('ask-live-holder'),
        cwd: liveRepo,
      })
      ready(await holder.authorize({ kind: 'write' }))
      const contender = await asks.attach({
        conversation: conversation('ask-live-contender'),
        cwd: liveRepo,
      })
      const whileLive = await contender.authorizeWriter({ kind: 'write' }, { kind: 'ask' })
      if (whileLive.kind !== 'handoff') throw new Error(`A live holder answered ${whileLive.kind}`)
      await contender.handoff(whileLive.handoff, async () => 'cancelled')
      await contender.close()

      const running = ready(
        await holder.authorize({ kind: 'write', execution: processExecution('ask-unsettled') })
      )
      await startProcessUse(holder, running, processExecution('ask-unsettled'))
      await holder.close()
      const afterUnsettled = await asks.attach({
        conversation: conversation('ask-unsettled-contender'),
        cwd: liveRepo,
      })
      const whileUnsettled = await afterUnsettled.authorizeWriter(
        { kind: 'write' },
        { kind: 'ask' }
      )
      if (whileUnsettled.kind !== 'handoff')
        throw new Error(`An unsettled holder answered ${whileUnsettled.kind}`)
      await afterUnsettled.handoff(whileUnsettled.handoff, async () => 'cancelled')
      await afterUnsettled.close()

      const takenRepo = join(sandbox, 'ask-taken-repo')
      initRepository(takenRepo, 'file.txt', 'fixture\n')
      const takenOwner = await asks.attach({
        conversation: conversation('ask-taken-owner'),
        cwd: takenRepo,
      })
      const takenGrant = ready(await takenOwner.authorize({ kind: 'write' }))
      if (takenGrant.taskId === undefined) throw new Error('The fixture write has no task')
      await takenOwner.close()
      const late = await asks.attach({
        conversation: conversation('ask-taken-late'),
        cwd: takenRepo,
      })
      const question = await late.authorizeWriter({ kind: 'write' }, { kind: 'ask' })
      if (question.kind !== 'paused') throw new Error(`The late write was ${question.kind}`)
      const answer = {
        kind: 'join',
        taskId: question.task.taskId,
        reservationId: question.task.reservationId,
        reservationRevision: question.task.reservationRevision,
      } as const

      const resumer = await asks.attach({
        conversation: conversation('ask-taken-resumer'),
        cwd: takenRepo,
        selection: { taskId: takenGrant.taskId, workspaceId: takenGrant.workspaceId },
      })
      ready(await resumer.authorize({ kind: 'write' }))
      const taken = await late.authorizeWriter({ kind: 'write' }, answer)
      if (taken.kind !== 'handoff') throw new Error(`A taken task answered ${taken.kind}`)
      assert.equal(late.binding.taskId, undefined, 'the join attached nothing')
      await late.handoff(taken.handoff, async () => 'cancelled')
      await resumer.close()

      const repaused = await late.authorizeWriter({ kind: 'write' }, answer)
      if (repaused.kind !== 'paused') throw new Error(`A re-paused task answered ${repaused.kind}`)
      assert.notEqual(repaused.task.reservationRevision, question.task.reservationRevision)
      assert.equal(late.binding.taskId, undefined, 'a stale answer attached nothing')

      assert.ok((await asks.release(takenGrant.taskId)).length > 0)
      const released = ready(await late.authorizeWriter({ kind: 'write' }, answer))
      assert.equal(released.checkout, takenRepo)
      assert.notEqual(released.taskId, takenGrant.taskId, 'the released task was not joined')
      await late.close()
    }
  )

  await claim(
    'a view carries the head of its checkout, the branch when attached and the commit with its subject when detached, for pre-existing and managed workspaces alike, with its last recorded use; a missing directory has no head',
    async () => {
      const headRepo = join(sandbox, 'head-repo')
      const headCommit = initRepository(headRepo, 'file.txt', 'fixture\n')
      const linked = join(sandbox, 'head-linked')
      git(['worktree', 'add', '--quiet', '--detach', linked, 'HEAD'], headRepo)
      const startedAt = Date.now()
      const main = await asks.attach({ conversation: conversation('head-main'), cwd: headRepo })
      const mainGrant = ready(await main.authorize({ kind: 'write' }))
      const managed = ready(await main.authorize({ kind: 'delegated-write' }))
      const detached = await asks.attach({ conversation: conversation('head-linked'), cwd: linked })
      const linkedGrant = ready(await detached.authorize({ kind: 'write' }))
      const branched = await asks.attach({
        conversation: conversation('head-branched'),
        cwd: headRepo,
      })
      const branchedGrant = ready(await branched.authorize({ kind: 'delegated-write' }))
      git(['switch', '--quiet', '-c', 'feat/managed'], branchedGrant.checkout)
      const viewOf = async (workspaceId: string) => {
        const view = (await asks.inspect({ cwd: headRepo })).find(
          candidate => candidate.workspaceId === workspaceId
        )
        if (view === undefined) throw new Error(`No view of workspace ${workspaceId}`)
        return view
      }
      assert.deepEqual((await viewOf(mainGrant.workspaceId)).head, { kind: 'branch', name: 'main' })
      assert.deepEqual((await viewOf(managed.workspaceId)).head, {
        kind: 'detached',
        commit: headCommit,
        subject: 'fixture',
      })
      git(['commit', '--quiet', '--allow-empty', '-m', 'Resume the parser\n\nbody line'], linked)
      const linkedCommit = git(['rev-parse', 'HEAD'], linked)
      assert.deepEqual((await viewOf(linkedGrant.workspaceId)).head, {
        kind: 'detached',
        commit: linkedCommit,
        subject: 'Resume the parser',
      })
      assert.deepEqual((await viewOf(branchedGrant.workspaceId)).head, {
        kind: 'branch',
        name: 'feat/managed',
      })
      for (const grant of [mainGrant, managed, linkedGrant, branchedGrant]) {
        const used = (await viewOf(grant.workspaceId)).lastUsedAt
        assert.ok(used !== undefined && used >= startedAt && used <= Date.now(), String(used))
      }
      assert.deepEqual(
        (await asks.inspect({ taskId: linkedGrant.taskId })).map(view => view.head),
        [{ kind: 'detached', commit: linkedCommit, subject: 'Resume the parser' }],
        'an exact-task inspection carries the same head'
      )
      await detached.close()
      await branched.close()
      await main.close()
      rmSync(linked, { recursive: true, force: true })
      rmSync(managed.checkout, { recursive: true, force: true })
      const gone = await viewOf(linkedGrant.workspaceId)
      assert.equal(gone.directoryMissing, true)
      assert.equal(gone.head, undefined)
      assert.equal((await viewOf(managed.workspaceId)).head, undefined)
      assert.deepEqual((await viewOf(mainGrant.workspaceId)).head, { kind: 'branch', name: 'main' })
    }
  )
  await asks.close()

  await claim(
    'in a repository with no commits a paused foreign reservation does not isolate: the next conversation writes the same checkout under its own task and the release names the admission, and a resumed conversation takes it back; a contender of a live or killed writer is refused with the release command and a delegated writer with the first commit, without a sweep',
    async () => {
      const unbornRepo = join(sandbox, 'unborn-repo')
      mkdirSync(unbornRepo)
      git(['init', '--quiet', '-b', 'main'], unbornRepo)
      const leaving = await lifecycle.attach({
        conversation: conversation('unborn-leaving'),
        cwd: unbornRepo,
      })
      const left = ready(await leaving.authorize({ kind: 'write' }))
      await leaving.close()

      const arriving = await lifecycle.attach({
        conversation: conversation('unborn-arriving'),
        cwd: unbornRepo,
      })
      const taken = ready(await arriving.authorize({ kind: 'write' }))
      assert.equal(taken.checkout, unbornRepo)
      assert.equal(taken.workspaceId, left.workspaceId)
      assert.notEqual(taken.taskId, left.taskId)
      assert.deepEqual(
        (await lifecycle.inspect({ cwd: unbornRepo })).map(view => view.taskId),
        [taken.taskId],
        'the arriving task is the only one reserving the checkout'
      )
      const release = (await lifecycle.inspect({ taskId: left.taskId })).find(
        view => view.workspaceId === left.workspaceId
      )
      assert.equal(release?.outcome, 'released')
      assert.ok(
        release?.reason.startsWith('By allowing a write before the first commit'),
        release?.reason
      )

      const contender = await lifecycle.attach({
        conversation: conversation('unborn-contender'),
        cwd: unbornRepo,
      })
      await assert.rejects(
        contender.authorize({ kind: 'write' }),
        refusedWithoutCommits(unbornRepo, taken.taskId)
      )
      await contender.close()

      await assert.rejects(arriving.authorize({ kind: 'delegated-write' }), {
        message: `Checkout ${unbornRepo} has no commits yet, so no worktree can start from it. Make a first commit there, then retry.`,
      })
      ready(await arriving.authorize({ kind: 'write' }))
      const closing = arriving.close()
      assert.deepEqual(
        await Effect.runPromise(Stream.runCollect(arriving.effect.sweeps)),
        [],
        'no allocation was attempted, so no sweep ran'
      )
      await closing

      const returning = await lifecycle.attach({
        conversation: conversation('unborn-leaving'),
        cwd: unbornRepo,
      })
      const retaken = ready(await returning.authorize({ kind: 'write' }))
      assert.equal(retaken.taskId, left.taskId, 'a resumed conversation takes it back as its task')
      assert.equal(retaken.checkout, unbornRepo)
      await returning.close()

      await runChild(`
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(root)} })
        const attachment = await lifecycle.attach({ conversation: ${JSON.stringify(conversation('unborn-crashed'))}, cwd: ${JSON.stringify(unbornRepo)} })
        await attachment.authorize({ kind: 'write' })
        process.kill(process.pid, 'SIGKILL')
      `).then(
        () => assert.fail('the crashing child must not exit cleanly'),
        () => undefined
      )
      const crashedTask = (await lifecycle.inspect({ cwd: unbornRepo }))[0]?.taskId
      assert.ok(crashedTask !== undefined && crashedTask !== left.taskId)
      const afterCrash = await lifecycle.attach({
        conversation: conversation('unborn-after-crash'),
        cwd: unbornRepo,
      })
      await assert.rejects(
        afterCrash.authorize({ kind: 'write' }),
        refusedWithoutCommits(unbornRepo, crashedTask)
      )
      await afterCrash.close()
      assert.deepEqual(
        (await lifecycle.inspect({ cwd: unbornRepo })).map(view => view.taskId),
        [crashedTask],
        'the write use a killed session left keeps its reservation'
      )
    }
  )

  await claim(
    'a native write into another repository with no commits takes the checkout from a paused foreign reservation, while the next writer is refused with the release command as long as that one lives',
    async () => {
      const home = join(sandbox, 'unborn-foreign-home')
      initRepository(home, 'file.txt', 'fixture\n')
      const unbornForeign = join(sandbox, 'unborn-foreign-repo')
      mkdirSync(unbornForeign)
      git(['init', '--quiet', '-b', 'main'], unbornForeign)
      const scoped = await openLifecycle({ root: join(sandbox, 'unborn-foreign-authority') })
      const writeFrom = async (name: string) => {
        const attachment = await scoped.attach({ conversation: conversation(name), cwd: home })
        return {
          attachment,
          write: () => attachment.authorize({ kind: 'foreign-write', cwd: unbornForeign }),
        }
      }
      const leaving = await writeFrom('unborn-foreign-leaving')
      const left = ready(await leaving.write())
      await leaving.attachment.close()

      const arriving = await writeFrom('unborn-foreign-arriving')
      const taken = ready(await arriving.write())
      assert.equal(taken.checkout, unbornForeign)
      assert.equal(taken.workspaceId, left.workspaceId)
      assert.notEqual(taken.taskId, left.taskId)

      const contender = await writeFrom('unborn-foreign-contender')
      await assert.rejects(contender.write(), refusedWithoutCommits(unbornForeign, taken.taskId))
      await contender.attachment.close()
      await arriving.attachment.close()
      await scoped.close()
    }
  )

  await claim(
    "a worktree allocation that fails after its Git effect started requires review with Git's failure leading the reason: that conversation is refused the same way from then on, the pending operation stays listed, and the conversation can still close",
    async () => {
      const unfinishedRepo = join(sandbox, 'unfinished-allocation-repo')
      initRepository(unfinishedRepo, 'file.txt', 'fixture\n')
      const unfinished = await openLifecycle({ root: join(sandbox, 'unfinished-authority') })
      const owner = await unfinished.attach({
        conversation: conversation('unfinished-owner'),
        cwd: unfinishedRepo,
      })
      ready(await owner.authorize({ kind: 'write' }))
      await owner.close()
      writeFileSync(join(unfinishedRepo, '.git', 'worktrees'), 'not a directory\n')
      const contender = await unfinished.attach({
        conversation: conversation('unfinished-contender'),
        cwd: unfinishedRepo,
      })
      const refusal = await contender.authorize({ kind: 'write' }).then(
        () => assert.fail('the allocation must not succeed'),
        (error: unknown) => error
      )
      assert.ok(refusal instanceof WorkspaceError)
      assert.equal(refusal.outcome, 'review-required')
      const pendingViews = (await unfinished.inspect({ cwd: unfinishedRepo })).filter(
        view => view.pending.length > 0
      )
      const pending = pendingViews.flatMap(view => view.pending)
      const unfinishedTask = pendingViews[0]?.taskId
      assert.ok(unfinishedTask !== undefined)
      assert.deepEqual(
        pending.map(operation => [operation.kind, operation.stage]),
        [['allocation', 'review-required']]
      )
      assert.ok(
        refusal.message.startsWith('Worktree creation did not finish: Git worktree failed: ') &&
          refusal.message.includes(
            "No more operations can start in this session; ask the user to quit it. Once nothing still works in any of the task's checkouts,"
          ) &&
          refusal.message.endsWith(
            `dev workspace release ${unfinishedTask}, which deletes all of that task's managed worktrees and artifacts.`
          ),
        refusal.message
      )
      assert.ok(
        !refusal.message.includes('hint:'),
        `the refusal gives the Git error without advice: ${refusal.message}`
      )
      await assert.rejects(contender.authorize({ kind: 'read' }), {
        outcome: 'review-required',
        message: refusal.message,
      })
      await contender.close()
      rmSync(join(unfinishedRepo, '.git', 'worktrees'))
      const delegating = await unfinished.attach({
        conversation: conversation('unfinished-delegating'),
        cwd: unfinishedRepo,
      })
      const child = ready(await delegating.authorize({ kind: 'delegated-write' }))
      await delegating.close()
      await unfinished.release(child.taskId!)
      assert.equal(
        existsSync(join(child.checkout, '..')),
        false,
        'removing the last worktree of the repository removed their common directory'
      )
      const cleared = await unfinished.release(unfinishedTask)
      assert.deepEqual(
        cleared.map(result => result.outcome),
        ['removed'],
        `release clears an allocation of which Git created nothing, even without that directory: ${JSON.stringify(cleared)}`
      )
      assert.deepEqual(
        (await unfinished.inspect({ cwd: unfinishedRepo })).flatMap(view => view.pending),
        []
      )
      await unfinished.close()
    }
  )

  const { readerOne, readerTwo, delegated, delegatedGrant } = await claim(
    'readers share the live checkout; each delegated writer gets a distinct detached exact-commit worktree',
    async () => {
      const firstReader = await lifecycle.attach({
        conversation: conversation('reader-one'),
        cwd: repo,
      })
      const readerOneResult = await firstReader.authorize({ kind: 'read' })
      assert.equal(readerOneResult.kind, 'ready')
      assert.match(readerOneResult.warning ?? '', /Another session can write here/)
      const secondReader = await lifecycle.attach({
        conversation: conversation('reader-two'),
        cwd: repo,
      })
      assert.equal((await secondReader.authorize({ kind: 'read' })).kind, 'ready')

      const delegating = await lifecycle.attach({
        conversation: conversation('delegated'),
        cwd: repo,
      })
      const [delegatedResult, secondDelegated] = (
        await Promise.all([
          delegating.authorize({ kind: 'delegated-write' }),
          delegating.authorize({ kind: 'delegated-write' }),
        ])
      ).map(ready)
      assert.equal(delegatedResult.origin, 'managed')
      assert.notEqual(delegatedResult.checkout, firstGrant.checkout)
      assert.equal(git(['rev-parse', 'HEAD'], delegatedResult.checkout), commit)
      assert.notEqual(delegatedResult.workspaceId, firstGrant.workspaceId)
      assert.notEqual(secondDelegated.workspaceId, delegatedResult.workspaceId)
      assert.equal(git(['rev-parse', 'HEAD'], secondDelegated.checkout), commit)
      for (const worktree of [delegatedResult, secondDelegated])
        assert.throws(
          () => acquirePathGates(authorityPaths(root), worktree.checkout, 'writer'),
          /Write lock is busy/,
          'each delegated worktree keeps its writer lock after a sibling worktree is allocated'
        )
      return {
        readerOne: firstReader,
        readerTwo: secondReader,
        delegated: delegating,
        delegatedGrant: delegatedResult,
      }
    }
  )

  const foreignRepo = join(sandbox, 'foreign-repo')
  const foreignCommit = initRepository(foreignRepo, 'foreign.txt', 'foreign fixture\n')
  writeFileSync(join(foreignRepo, 'untracked.txt'), 'dirty foreign data\n')
  const foreignGrant = await claim(
    "a delegated write with a cwd in another checkout allocates a worktree from that checkout's HEAD, registers it and one task per conversation in that repository, copies no dirty file, admits a read-only child on the checkout itself, and refuses directories outside any checkout, inside the authority or inside managed worktrees; process writes and plain reads stay bound",
    async () => {
      const boundBefore = delegated.binding
      const elsewhere = ready(
        await delegated.authorize({
          kind: 'delegated-write',
          cwd: foreignRepo,
          execution: foreignExecution('foreign-one'),
        })
      )
      assert.deepEqual([elsewhere.origin, elsewhere.access], ['managed', 'write'])
      assert.notEqual(elsewhere.repositoryId, delegatedGrant.repositoryId)
      assert.notEqual(elsewhere.taskId, delegatedGrant.taskId)
      assert.ok(inside(root, elsewhere.checkout), elsewhere.checkout)
      assert.equal(elsewhere.cwd, elsewhere.checkout)
      assert.equal(git(['rev-parse', 'HEAD'], elsewhere.checkout), foreignCommit)
      assert.equal(
        readFileSync(join(elsewhere.checkout, 'foreign.txt'), 'utf8'),
        'foreign fixture\n'
      )
      assert.equal(existsSync(join(elsewhere.checkout, 'untracked.txt')), false)
      assert.equal(readFileSync(join(foreignRepo, 'untracked.txt'), 'utf8'), 'dirty foreign data\n')
      assert.deepEqual(delegated.binding, boundBefore, 'the lead stays bound to its own checkout')
      const second = ready(
        await delegated.authorize({ kind: 'delegated-write', cwd: join(foreignRepo, '.') })
      )
      assert.equal(
        second.taskId,
        elsewhere.taskId,
        'one foreign task per conversation and checkout'
      )
      assert.notEqual(second.workspaceId, elsewhere.workspaceId)
      assert.doesNotThrow(
        () => releaseGates(acquirePathGates(authorityPaths(root), foreignRepo, 'removal')),
        'allocating a foreign worktree releases its temporary lock on the source checkout'
      )
      const views = await lifecycle.inspect({ cwd: foreignRepo })
      for (const grant of [elsewhere, second])
        assert.ok(
          views.some(
            view =>
              view.workspaceId === grant.workspaceId &&
              view.repositoryId === grant.repositoryId &&
              view.taskId === grant.taskId &&
              view.origin === 'managed'
          ),
          JSON.stringify(views)
        )
      assert.ok(
        views.some(view => view.path === foreignRepo && view.origin === 'pre-existing'),
        JSON.stringify(views)
      )
      assert.ok(
        !(await lifecycle.inspect({ cwd: repo })).some(
          view => view.workspaceId === elsewhere.workspaceId
        ),
        'the foreign worktree is not recorded in the bound repository'
      )
      const reader = ready(
        await delegated.authorize({
          kind: 'read',
          cwd: foreignRepo,
          execution: foreignExecution('foreign-reader'),
        })
      )
      assert.deepEqual(
        [reader.access, reader.origin, reader.checkout, reader.cwd, reader.taskId],
        ['read', 'pre-existing', foreignRepo, foreignRepo, elsewhere.taskId]
      )
      const plain = join(sandbox, 'not-a-checkout')
      mkdirSync(plain)
      const otherConversationWorktree = activeContender.binding.cwd
      assert.ok(
        inside(root, otherConversationWorktree) &&
          otherConversationWorktree !== elsewhere.checkout &&
          activeContender.binding.conversation.sessionId !==
            delegated.binding.conversation.sessionId,
        'the contender is bound to a managed worktree of another conversation'
      )
      for (const cwd of [plain, root, elsewhere.checkout, otherConversationWorktree])
        await expectWorkspaceError(delegated.authorize({ kind: 'delegated-write', cwd }), 'invalid')
      await expectWorkspaceError(
        delegated.authorize({ kind: 'write', cwd: foreignRepo }),
        'invalid'
      )
      await expectWorkspaceError(delegated.authorize({ kind: 'read', cwd: foreignRepo }), 'invalid')
      return elsewhere
    }
  )

  await claim(
    "with another task reserving the foreign checkout, a foreign delegation still gets an isolated worktree from that checkout's HEAD and the reserving task's files stay untouched",
    async () => {
      const reserving = await lifecycle.attach({
        conversation: conversation('foreign-owner'),
        cwd: foreignRepo,
      })
      const reservation = ready(await reserving.authorize({ kind: 'write' }))
      assert.equal(reservation.checkout, foreignRepo)
      writeFileSync(join(foreignRepo, 'foreign.txt'), 'owner working-tree edit\n')
      const isolated = ready(
        await delegated.authorize({ kind: 'delegated-write', cwd: foreignRepo })
      )
      assert.equal(isolated.origin, 'managed')
      assert.equal(isolated.taskId, foreignGrant.taskId)
      assert.notEqual(isolated.taskId, reservation.taskId)
      assert.equal(git(['rev-parse', 'HEAD'], isolated.checkout), foreignCommit)
      assert.equal(
        readFileSync(join(isolated.checkout, 'foreign.txt'), 'utf8'),
        'foreign fixture\n'
      )
      assert.equal(
        readFileSync(join(foreignRepo, 'foreign.txt'), 'utf8'),
        'owner working-tree edit\n'
      )
      assert.equal(
        ready(await reserving.authorize({ kind: 'write' })).workspaceId,
        reservation.workspaceId,
        'the reserving writer keeps its checkout'
      )
      await reserving.close()
    }
  )

  await claim(
    "a lead native write into another repository reserves that checkout for the conversation's foreign task without a worktree or handoff, reuses its grant, admits a scoped write within it, and is refused with the delegation remedy while another task reserves the checkout",
    async () => {
      await assert.rejects(
        delegated.authorize({ kind: 'foreign-write', cwd: foreignRepo }),
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'blocked' &&
          /Another task is keeping .*; delegate the change with work delegate/.test(error.message)
      )
      const leadRepo = join(sandbox, 'lead-write-repo')
      initRepository(leadRepo, 'lead.txt', 'lead fixture\n')
      const boundBefore = delegated.binding
      const grant = ready(await delegated.authorize({ kind: 'foreign-write', cwd: leadRepo }))
      assert.deepEqual(
        [grant.origin, grant.access, grant.checkout, grant.cwd],
        ['pre-existing', 'write', leadRepo, leadRepo]
      )
      assert.notEqual(grant.repositoryId, delegatedGrant.repositoryId)
      assert.ok(grant.reservationId !== undefined && grant.taskId !== undefined)
      assert.deepEqual(delegated.binding, boundBefore, 'the lead stays bound to its own checkout')
      const again = ready(
        await delegated.authorize({ kind: 'foreign-write', cwd: join(leadRepo, '.') })
      )
      assert.equal(again.useId, grant.useId, 'one foreign write grant per checkout')
      const scoped = ready(
        await delegated.authorize({
          kind: 'native-file-write',
          within: grant,
          path: join(leadRepo, 'lead.txt'),
          cwd: leadRepo,
        })
      )
      assert.equal(scoped.path, join(leadRepo, 'lead.txt'))
      await delegated.reportExecution(scoped, { kind: 'operation-started' })
      await delegated.reportExecution(scoped, { kind: 'operation-completed' })
      const views = await lifecycle.inspect({ cwd: leadRepo })
      assert.ok(
        views.every(view => view.origin === 'pre-existing'),
        `no worktree was allocated: ${JSON.stringify(views)}`
      )
      assert.ok(
        views.some(
          view =>
            view.path === leadRepo &&
            view.taskId === grant.taskId &&
            view.reservationId === grant.reservationId
        ),
        JSON.stringify(views)
      )
      await expectWorkspaceError(
        delegated.authorize({ kind: 'foreign-write', cwd: delegated.binding.cwd }),
        'invalid'
      )
    }
  )

  await claim(
    'managed nested native admission requires the caller attachment and a live writer grant; metadata, another managed workspace, forged and read-only callers stay refused with a next step',
    async () => {
      const scoped = await openLifecycle({ root: join(sandbox, 'native-scope-authority') })
      const owner = await scoped.attach({ conversation: conversation('native-scope'), cwd: repo })
      const stranger = await scoped.attach({
        conversation: conversation('native-stranger'),
        cwd: repo,
      })
      try {
        const caller = ready(await owner.authorize({ kind: 'delegated-write' }))
        const other = ready(await owner.authorize({ kind: 'delegated-write' }))
        const reader = ready(await owner.authorize({ kind: 'read' }))
        const nested = join(caller.checkout, 'nested')
        const otherNested = join(other.checkout, 'nested')
        initRepository(nested, 'file.txt', 'nested\n')
        initRepository(otherNested, 'file.txt', 'other nested\n')
        for (const [cwd, grant, reason] of [
          [
            nested,
            undefined,
            /No permission to write in .*Ask the conversation using that checkout/,
          ],
          [
            otherNested,
            caller,
            /No permission to write in .*Ask the conversation using that checkout/,
          ],
          [
            nested,
            reader,
            /No permission to write; ask a conversation or delegated agent with write access/,
          ],
          [caller.checkout, caller, /destination is in the caller's repository.*write the file/],
          [scoped.effect.root, caller, /Dev private storage.*Select a project checkout/],
        ] as const)
          await assert.rejects(
            owner.authorize({
              kind: 'foreign-write',
              cwd,
              ...(grant === undefined ? {} : { caller: grant }),
            }),
            reason
          )
        await assert.rejects(
          stranger.authorize({ kind: 'foreign-write', cwd: nested, caller }),
          /Permission changed; retry from the current checkout/
        )
        await assert.rejects(
          owner.authorize({
            kind: 'foreign-write',
            cwd: otherNested,
            caller: { ...caller, checkout: other.checkout },
          }),
          /No current permission in this conversation/
        )
        const metadata = join(caller.checkout, '.dev', 'coordination')
        mkdirSync(metadata, { recursive: true })
        await assert.rejects(
          owner.authorize({ kind: 'foreign-write', cwd: metadata, caller }),
          /Dev private storage.*Choose a project file/
        )
        await assert.rejects(
          owner.authorize({ kind: 'delegated-write', cwd: nested }),
          /Cannot delegate into dev private storage.*Choose a checkout outside it/
        )
        const execution = processExecution('native-scope-child')
        const unstarted = ready(await owner.authorize({ kind: 'delegated-write', execution }))
        const childNested = join(unstarted.checkout, 'nested')
        initRepository(childNested, 'file.txt', 'child nested\n')
        await assert.rejects(
          owner.authorize({ kind: 'foreign-write', cwd: childNested, caller: unstarted }),
          /Checkout access ended; retry from the current checkout/
        )
        await startProcessUse(owner, unstarted, execution)
        const childGrant = ready(
          await owner.authorize({ kind: 'foreign-write', cwd: childNested, caller: unstarted })
        )
        assert.equal(childGrant.checkout, childNested)
        await endProcessUse(owner, unstarted)
        await assert.rejects(
          owner.authorize({ kind: 'foreign-write', cwd: childNested, caller: unstarted }),
          /Checkout access ended|No current permission in this conversation/
        )
        const admitted = ready(
          await owner.authorize({ kind: 'foreign-write', cwd: nested, caller })
        )
        assert.equal(admitted.checkout, nested)
        assert.equal(admitted.origin, 'pre-existing')
        assert.notEqual(admitted.taskId, caller.taskId)
        assert.equal((await scoped.inspect({ cwd: nested })).length, 1)
      } finally {
        await stranger.close()
        await owner.close()
        await scoped.close()
      }
    }
  )

  await claim(
    'workspace switch refusals distinguish lead-shell recovery from work cancellation, even when a work task is named lead-shell',
    async () => {
      const guidanceRoot = await openLifecycle({ root: join(sandbox, 'guidance-authority') })
      const attachment = await guidanceRoot.attach({
        conversation: conversation('guidance'),
        cwd: repo,
      })
      try {
        const writer = ready(await attachment.authorize({ kind: 'write' }))
        const { taskId } = writer
        assert.ok(taskId, 'the writer has a task to select')
        for (const [taskKey, generation, guidance] of [
          [
            'lead-shell',
            'lead',
            'Wait for it, or ask the user to stop it; work cancel stops only background runs.',
          ],
          [
            'work-task',
            'work-generation',
            'Wait for it to finish, or call work cancel with that id.',
          ],
          [
            'lead-shell',
            'work-generation',
            'Wait for it to finish, or call work cancel with that id.',
          ],
        ]) {
          const execution = { ...processExecution(taskKey), taskKey, generation }
          const use = ready(
            await attachment.authorize({ kind: 'opaque', within: writer, execution })
          )
          await startProcessUse(attachment, use, execution)
          await attachment.reportExecution(use, { kind: 'observed', processes: [liveProcess] })
          await assert.rejects(
            attachment.select({ taskId }),
            error =>
              error instanceof WorkspaceError &&
              error.outcome === 'blocked' &&
              error.message ===
                `Cannot be switched while ${generation === 'lead' ? 'a bash command' : `run ${execution.attemptId}`} may still be running here. ${guidance}`
          )
          await endProcessUse(attachment, use)
        }
        assert.equal((await attachment.select({ taskId })).target.workspaceId, writer.workspaceId)
      } finally {
        await attachment.close()
        await guidanceRoot.close()
      }
    }
  )

  const isolatedAuthorityPath = join(sandbox, 'isolated-authority')
  const isolatedExecution = (attemptId: string) => ({
    sessionId: 'isolated-session',
    taskKey: 'isolated-task',
    attemptId,
    generation: attemptId,
    logs: join(sandbox, `${attemptId}.log`),
  })
  await claim(
    'a process use settles only when never released or after an observed empty family; a started use closed by its host is recorded unknown',
    async () => {
      const isolatedRoot = await openLifecycle({ root: isolatedAuthorityPath })
      assert.deepEqual(await isolatedRoot.inspect({}), [])
      const isolatedAttachment = await isolatedRoot.attach({
        conversation: conversation('isolated-root'),
        cwd: repo,
      })
      const isolatedRead = ready(await isolatedAttachment.authorize({ kind: 'read' }))
      assert.notEqual(isolatedRead.repositoryId, firstGrant.repositoryId)
      const isolatedWrite = ready(await isolatedAttachment.authorize({ kind: 'write' }))
      const failedSpawn = ready(
        await isolatedAttachment.authorize({
          kind: 'write',
          execution: isolatedExecution('failed-spawn'),
        })
      )
      assert.equal(failedSpawn.acquisitionId, isolatedWrite.acquisitionId)
      await isolatedAttachment.reportExecution(failedSpawn, {
        kind: 'launch-failed',
        reason: 'fork error',
      })
      const controlled = ready(
        await isolatedAttachment.authorize({
          kind: 'write',
          execution: isolatedExecution('controlled-exit'),
        })
      )
      await isolatedAttachment.reportExecution(controlled, {
        kind: 'launch-intent',
        execution: isolatedExecution('controlled-exit'),
      })
      await isolatedAttachment.reportExecution(controlled, {
        kind: 'spawned',
        process: { pid: 41002, parent: 40000, group: 41002, birth: 'fixture-birth-2' },
      })
      await isolatedAttachment.reportExecution(controlled, { kind: 'started' })
      await expectWorkspaceError(
        isolatedAttachment.reportExecution(controlled, {
          kind: 'quiescent',
          reason: 'process exited, family never observed',
        }),
        'review-required'
      )
      await isolatedAttachment.reportExecution(controlled, {
        kind: 'observed',
        processes: [{ pid: 41004, parent: 41002, group: 41002, birth: 'fixture-descendant' }],
      })
      await expectWorkspaceError(
        isolatedAttachment.reportExecution(controlled, {
          kind: 'quiescent',
          reason: 'a descendant was still observed',
        }),
        'review-required'
      )
      await isolatedAttachment.reportExecution(controlled, { kind: 'observed', processes: [] })
      await isolatedAttachment.reportExecution(controlled, {
        kind: 'quiescent',
        reason: 'process family observed gone',
      })
      const settled = (await isolatedRoot.inspect({ taskId: isolatedWrite.taskId })).flatMap(
        view => view.uses
      )
      assert.equal(settled.find(use => use.id === failedSpawn.useId)?.stage, 'quiescent')
      assert.equal(settled.find(use => use.id === controlled.useId)?.stage, 'quiescent')
      const uncertainAtClose = ready(
        await isolatedAttachment.authorize({
          kind: 'write',
          execution: isolatedExecution('host-close'),
        })
      )
      await isolatedAttachment.reportExecution(uncertainAtClose, {
        kind: 'launch-intent',
        execution: isolatedExecution('host-close'),
      })
      await isolatedAttachment.reportExecution(uncertainAtClose, {
        kind: 'spawned',
        process: { pid: 41003, parent: 40000, group: 41003, birth: 'fixture-birth-3' },
      })
      await isolatedAttachment.reportExecution(uncertainAtClose, { kind: 'started' })
      await isolatedAttachment.close()
      const isolatedObservation = await isolatedRoot.inspect({ taskId: isolatedWrite.taskId })
      assert.equal(
        isolatedObservation
          .flatMap(view => view.uses)
          .find(use => use.id === uncertainAtClose.useId)?.stage,
        'unknown'
      )
      await isolatedRoot.close()
    }
  )

  await claim('a checkout whose path contains a newline is refused', async () => {
    const newlineRepo = join(sandbox, 'line\nbreak')
    initRepository(newlineRepo, 'tracked.txt', 'tracked\n')
    const newlineLifecycle = await openLifecycle({ root: join(sandbox, 'newline-authority') })
    try {
      await assert.rejects(
        newlineLifecycle.attach({ conversation: conversation('newline'), cwd: newlineRepo }),
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'blocked' &&
          error.message.includes('Git checkout paths containing a newline are not supported')
      )
    } finally {
      await newlineLifecycle.close()
    }
  })

  await claim('non-private and symlinked authority roots are rejected', async () => {
    chmodSync(isolatedAuthorityPath, 0o755)
    const unsafeAuthority = await openLifecycle({ root: isolatedAuthorityPath })
    await expectWorkspaceError(unsafeAuthority.inspect({}), 'unavailable')
    await unsafeAuthority.close()
    const authorityAlias = join(sandbox, 'authority-symlink')
    symlinkSync(isolatedAuthorityPath, authorityAlias, 'dir')
    const aliasInspector = await openLifecycle({ root: authorityAlias })
    await expectWorkspaceError(aliasInspector.inspect({}), 'unavailable')
    await aliasInspector.close()
  })

  await claim(
    'known unsupported authority storage is refused: synchronized folders, network mounts and non-APFS/HFS volumes',
    () => {
      const home = '/Users/fixture'
      const localApfs = { type: 'apfs', local: true, mountPoint: '/System/Volumes/Data' }
      const storage = (path: string, filesystem = localApfs) =>
        unsupportedAuthorityStorage({ path, home, filesystem })
      assert.equal(
        storage(`${home}/Library/Application Support/dev/workspace-authority`),
        undefined
      )
      assert.match(
        storage(`${home}/Library/Mobile Documents/com~apple~CloudDocs/a`) ?? '',
        /synced folder/
      )
      assert.match(storage(`${home}/Library/CloudStorage/Dropbox/authority`) ?? '', /synced folder/)
      assert.equal(
        storage('/Volumes/HFS/authority', { type: 'hfs', local: true, mountPoint: '/Volumes/HFS' }),
        undefined
      )
      assert.match(
        storage('/Volumes/Shared Work/authority', {
          type: 'smbfs',
          local: false,
          mountPoint: '/Volumes/Shared Work',
        }) ?? '',
        /local storage.*smbfs/
      )
      assert.match(
        storage('/Volumes/USB/authority', {
          type: 'exfat',
          local: true,
          mountPoint: '/Volumes/USB',
        }) ?? '',
        /does not support exfat/
      )
    }
  )

  const execution = {
    sessionId: 'session-first',
    taskKey: 'task-first',
    attemptId: 'attempt-1',
    generation: 'generation-1',
    logs: join(sandbox, 'logs-first'),
  }
  const executionGrant = ready(await first.authorize({ kind: 'write', execution }))
  await claim(
    "a child's validation accepts the parent's live grant and refuses a malformed grant as invalid and a moved one for review",
    async () => {
      assert.notEqual(executionGrant.useId, firstGrant.useId)
      assert.equal(executionGrant.acquisitionId, firstGrant.acquisitionId)
      await lifecycle.validate(executionGrant)
      await expectWorkspaceError(
        lifecycle.validate({ ...executionGrant, cwd: sandbox }),
        'review-required'
      )
      await expectWorkspaceError(
        lifecycle.validate({
          ...firstGrant,
          workspaceId: 'not-a-uuid',
        } as unknown as WorkspaceGrant),
        'invalid'
      )
    }
  )

  await claim(
    'an unknown process use absorbs every later observation and quiescence report',
    async () => {
      await expectWorkspaceError(
        first.reportExecution(executionGrant, {
          kind: 'surprise',
        } as unknown as WorkspaceExecutionFact),
        'invalid'
      )
      await first.reportExecution(executionGrant, { kind: 'launch-intent', execution })
      await first.reportExecution(executionGrant, {
        kind: 'spawned',
        process: { pid: 41001, parent: 40000, group: 41001, birth: 'fixture-birth-1' },
      })
      await first.reportExecution(executionGrant, { kind: 'started' })
      await first.reportExecution(executionGrant, {
        kind: 'unknown',
        reason: 'observation-lost',
      })
      await expectWorkspaceError(
        first.reportExecution(executionGrant, { kind: 'observed', processes: [] }),
        'review-required'
      )
      await expectWorkspaceError(
        first.reportExecution(executionGrant, { kind: 'quiescent', reason: 'empty-process-list' }),
        'review-required'
      )
      assert.equal((await findUse(lifecycle, executionGrant.useId))?.stage, 'unknown')
    }
  )

  await claim(
    'an unknown use blocks its checkout, isolating a contender instead of admitting it; inspection is read-only',
    async () => {
      const beforeClose = await lifecycle.inspect({ taskId: firstGrant.taskId })
      assert.ok(
        beforeClose.some(
          view => view.workspaceId === firstGrant.workspaceId && view.outcome === 'blocked'
        )
      )
      const unresolvedContender = await lifecycle.attach({
        conversation: conversation('uncertain-effect-contender'),
        cwd: repo,
      })
      const unresolvedDecision = await unresolvedContender.authorize({ kind: 'write' })
      if (unresolvedDecision.kind !== 'handoff')
        throw new Error('A writer contending with an unknown use was not isolated')
      assert.equal(git(['rev-parse', 'HEAD'], unresolvedDecision.handoff.target.checkout), commit)
      await unresolvedContender.handoff(unresolvedDecision.handoff, async () => 'cancelled')
      await unresolvedContender.close()
      assert.deepEqual(await lifecycle.inspect({ taskId: firstGrant.taskId }), beforeClose)
    }
  )
  await Promise.all([
    first.close(),
    readerOne.close(),
    readerTwo.close(),
    delegated.close(),
    activeContender.close(),
  ])
  await lifecycle.close()

  await claim(
    'uncertainty and reservations survive close/reopen; a new conversation does not auto-select a task; resume requires an exact selection and a fresh acquisition; a pending handoff reopens only at its target',
    async () => {
      const reopened = await openLifecycle({ root })
      const afterRestart = await reopened.inspect({ taskId: firstGrant.taskId })
      assert.ok(
        afterRestart.some(
          view => view.workspaceId === firstGrant.workspaceId && view.outcome === 'blocked'
        )
      )
      const retained = await reopened.inspect({ taskId: delegatedGrant.taskId })
      assert.ok(
        retained.some(
          view => view.workspaceId === delegatedGrant.workspaceId && view.outcome === 'paused'
        )
      )
      const freshSession = await reopened.attach({
        conversation: conversation('fresh-session'),
        cwd: repo,
      })
      assert.equal(freshSession.binding.workspaceId, firstGrant.workspaceId)
      assert.notEqual(freshSession.binding.workspaceId, delegatedGrant.workspaceId)
      await freshSession.close()
      await expectWorkspaceError(
        reopened.attach({
          conversation: conversation('first'),
          cwd: repo,
          selection: { taskId: firstGrant.taskId!, workspaceId: firstGrant.workspaceId },
        }),
        'blocked'
      )
      const resumed = await reopened.attach({
        conversation: conversation('delegated'),
        cwd: repo,
        selection: {
          taskId: delegatedGrant.taskId!,
          workspaceId: delegatedGrant.workspaceId,
        },
      })
      const resumedGrant = ready(await resumed.authorize({ kind: 'write' }))
      assert.equal(resumedGrant.workspaceId, delegatedGrant.workspaceId)
      assert.equal(resumedGrant.checkout, delegatedGrant.checkout)
      assert.notEqual(resumedGrant.acquisitionId, delegatedGrant.acquisitionId)
      await expectWorkspaceError(reopened.validate(delegatedGrant), 'review-required')
      await resumed.close()
      const handoffSession = await reopened.attach({
        conversation: conversation('handoff-session'),
        cwd: repo,
      })
      const transition = await handoffSession.select({
        taskId: delegatedGrant.taskId!,
        workspaceId: delegatedGrant.workspaceId,
      })
      assert.equal(
        transition.reason,
        'Using the selected checkout and its files. Nothing is copied'
      )
      await handoffSession.close()
      const reopenedHandoff = await reopened.attach({
        conversation: conversation('handoff-session'),
        cwd: transition.target.checkout,
        selection: {
          taskId: transition.target.taskId!,
          workspaceId: transition.target.workspaceId,
        },
      })
      assert.equal(reopenedHandoff.binding.workspaceId, transition.target.workspaceId)
      await reopenedHandoff.handoff(transition, async () => 'confirmed')
      assert.equal(reopenedHandoff.binding.workspaceId, delegatedGrant.workspaceId)
      await reopenedHandoff.close()
      assert.equal(
        (await reopened.inspect({})).filter(
          view => view.origin === 'managed' && view.repositoryId !== foreignGrant.repositoryId
        ).length,
        5
      )
      await reopened.close()
    }
  )

  await claim('corrupt use and catalog payloads are reported, not reinitialized', async () => {
    const corruptLifecycle = await openLifecycle({ root: join(sandbox, 'corrupt-authority') })
    const corruptAttachment = await corruptLifecycle.attach({
      conversation: conversation('corrupt'),
      cwd: repo,
    })
    const corruptGrant = ready(await corruptAttachment.authorize({ kind: 'read' }))
    const shardPath = join(
      sandbox,
      'corrupt-authority',
      'repos',
      corruptGrant.repositoryId,
      'records.sqlite'
    )
    await corruptAttachment.close()
    await corruptLifecycle.close()
    const shard = new DatabaseSync(shardPath)
    let originalUsePayload = ''
    try {
      const payload = shard
        .prepare('SELECT payload FROM uses WHERE id=?')
        .get(corruptGrant.useId)?.payload
      if (typeof payload !== 'string') throw new Error('Corruption fixture use payload missing')
      originalUsePayload = payload
      shard.prepare('UPDATE uses SET payload=? WHERE id=?').run('[]', corruptGrant.useId)
    } finally {
      shard.close()
    }
    const corruptInspector = await openLifecycle({ root: join(sandbox, 'corrupt-authority') })
    await expectWorkspaceError(corruptInspector.inspect({}), 'review-required')
    await corruptInspector.close()
    const repairedShard = new DatabaseSync(shardPath)
    repairedShard
      .prepare('UPDATE uses SET payload=? WHERE id=?')
      .run(originalUsePayload, corruptGrant.useId)
    repairedShard.close()
    const catalogPath = join(sandbox, 'corrupt-authority', 'catalog.sqlite')
    const catalog = new DatabaseSync(catalogPath)
    catalog
      .prepare('UPDATE repositories SET payload=? WHERE id=?')
      .run('[]', corruptGrant.repositoryId)
    catalog.close()
    const corruptCatalogInspector = await openLifecycle({
      root: join(sandbox, 'corrupt-authority'),
    })
    await expectWorkspaceError(corruptCatalogInspector.inspect({}), 'review-required')
    await corruptCatalogInspector.close()
  })

  await claim(
    'a retained authority connection does not outlive its shard file: a moved shard is refused, and restoring it admits again',
    async () => {
      const shardRoot = join(sandbox, 'retained-shard-authority')
      const shardLifecycle = await openLifecycle({ root: shardRoot })
      const attachment = await shardLifecycle.attach({
        conversation: conversation('retained-shard'),
        cwd: repo,
      })
      try {
        const grant = ready(await attachment.authorize({ kind: 'read' }))
        const shardPath = join(shardRoot, 'repos', grant.repositoryId, 'records.sqlite')
        const moved = `${shardPath}.moved`
        renameSync(shardPath, moved)
        try {
          await expectWorkspaceError(attachment.authorize({ kind: 'read' }), 'review-required')
        } finally {
          renameSync(moved, shardPath)
        }
        ready(await attachment.authorize({ kind: 'read' }))
      } finally {
        await attachment.close()
        await shardLifecycle.close()
      }
    }
  )

  await claim(
    'the authority reuses its catalog and shard connections across operations and drops a catalog connection whose file moved',
    () => {
      const authority = new WorkspaceAuthority(join(sandbox, 'retained-reuse-authority'))
      const { close } = DatabaseSync.prototype
      let closes = 0
      DatabaseSync.prototype.close = function (this: DatabaseSync) {
        closes += 1
        close.call(this)
      }
      try {
        const repositoryId = authority.registerRepository(canonicalGitWorkspace(repo))
        const registered = closes
        for (let operation = 0; operation < 3; operation += 1) {
          assert.equal(authority.listRepositories().length, 1)
          authority.inShard(repositoryId, db =>
            db.prepare('SELECT count(*) AS uses FROM uses').get()
          )
        }
        assert.equal(closes, registered, 'later operations reuse the retained connections')
        const { catalog } = authority.paths
        renameSync(catalog, `${catalog}.moved`)
        try {
          assert.throws(
            () => authority.listRepositories(),
            (cause: unknown) => cause instanceof WorkspaceError && cause.outcome === 'unavailable'
          )
        } finally {
          renameSync(`${catalog}.moved`, catalog)
        }
        assert.ok(closes > registered, 'the connection to the moved catalog was closed')
        assert.equal(authority.listRepositories().length, 1)
      } finally {
        DatabaseSync.prototype.close = close
        authority.close()
      }
    }
  )

  const failureRepo = join(sandbox, 'failure-repo')
  initRepository(failureRepo, 'file.txt', 'durable failure fixture\n')

  await claim(
    'worker death and a lost commit acknowledgment preserve the durable authorized use',
    async () => {
      const deathRoot = join(sandbox, 'worker-death-authority')
      const death = faultInjector()
      const deathLifecycle = await openLifecycle({
        root: deathRoot,
        startWorker: death.startWorker,
      })
      const deathAttachment = await deathLifecycle.attach({
        conversation: conversation('worker-death'),
        cwd: failureRepo,
      })
      const deathGrant = ready(await deathAttachment.authorize({ kind: 'write' }))
      await death.worker().terminate()
      await expectWorkspaceError(deathLifecycle.inspect({}), 'unavailable')
      await deathLifecycle.close()
      const deathRecovery = await openLifecycle({ root: deathRoot })
      assert.equal((await findUse(deathRecovery, deathGrant.useId))?.stage, 'authorized')
      await deathRecovery.close()

      const lostAckRoot = join(sandbox, 'lost-ack-authority')
      const lostAck = faultInjector()
      const lostAckLifecycle = await openLifecycle({
        root: lostAckRoot,
        startWorker: lostAck.startWorker,
      })
      const lostAckAttachment = await lostAckLifecycle.attach({
        conversation: conversation('lost-ack'),
        cwd: failureRepo,
      })
      lostAck.dropNextAcknowledgment('authorize')
      await expectWorkspaceError(lostAckAttachment.authorize({ kind: 'write' }), 'unavailable')
      assert.deepEqual(lostAck.dropped, ['authorize'], 'the authorize acknowledgment was dropped')
      const lostAckBinding = lostAckAttachment.binding
      await lostAckLifecycle.close()
      const lostAckRecovery = await openLifecycle({ root: lostAckRoot })
      const lostAckViews = await lostAckRecovery.inspect({})
      assert.ok(
        lostAckViews.some(
          view =>
            view.workspaceId === lostAckBinding.workspaceId &&
            view.uses.some(use => use.stage === 'authorized')
        )
      )
      await lostAckRecovery.close()
    }
  )

  const scopedRepo = join(sandbox, 'scoped-repo')
  const linkedRepo = join(sandbox, 'linked-repo')
  const scopedCommit = initRepository(scopedRepo, 'tracked.txt', 'before scoped operation\n')
  git(['worktree', 'add', '--quiet', '-b', 'linked-scope', linkedRepo, scopedCommit], scopedRepo)

  const scopedRoot = join(sandbox, 'scoped-authority')
  const scopedLifecycle = await openLifecycle({ root: scopedRoot })
  const scopedPrimary = await scopedLifecycle.attach({
    conversation: conversation('scoped-primary'),
    cwd: scopedRepo,
  })
  const scopedSibling = await scopedLifecycle.attach({
    conversation: conversation('scoped-sibling'),
    cwd: linkedRepo,
  })
  const primaryGrant = ready(await scopedPrimary.authorize({ kind: 'write' }))
  const siblingGrant = ready(await scopedSibling.authorize({ kind: 'write' }))
  assert.notEqual(primaryGrant.workspaceId, siblingGrant.workspaceId)
  assert.equal(primaryGrant.repositoryId, siblingGrant.repositoryId)

  const nativeWrite = ready(
    await scopedPrimary.authorize({
      kind: 'native-file-write',
      within: primaryGrant,
      path: 'tracked.txt',
    })
  )
  await scopedPrimary.reportExecution(nativeWrite, { kind: 'operation-started' })
  await claim(
    'a live native write in one worktree fences neither a shell nor an allocation in a linked worktree of the same repository',
    async () => {
      assert.equal((await findUse(scopedLifecycle, nativeWrite.useId))?.stage, 'operation-started')
      const siblingShellExecution = processExecution('sibling-shell')
      const siblingShell = ready(
        await scopedSibling.authorize({
          kind: 'opaque',
          within: siblingGrant,
          execution: siblingShellExecution,
        })
      )
      await startProcessUse(scopedSibling, siblingShell, siblingShellExecution)
      const concurrentAllocation = ready(await scopedSibling.authorize({ kind: 'delegated-write' }))
      assert.equal(concurrentAllocation.origin, 'managed')
      assert.equal(git(['rev-parse', 'HEAD'], concurrentAllocation.checkout), scopedCommit)
      await endProcessUse(scopedSibling, siblingShell)
    }
  )

  await claim(
    'native operations record exact start/completion facts, and a stale report cannot release a later use',
    async () => {
      await expectWorkspaceError(
        scopedPrimary.reportExecution(nativeWrite, { kind: 'operation-started' }),
        'review-required'
      )
      writeFileSync(join(scopedRepo, 'tracked.txt'), 'exact admitted native edit\n')
      await scopedPrimary.reportExecution(nativeWrite, { kind: 'operation-completed' })
      await expectWorkspaceError(
        scopedPrimary.reportExecution(nativeWrite, { kind: 'operation-started' }),
        'review-required'
      )
      const laterNativeWrite = ready(
        await scopedPrimary.authorize({
          kind: 'native-file-write',
          within: primaryGrant,
          path: 'tracked.txt',
        })
      )
      assert.notEqual(laterNativeWrite.useId, nativeWrite.useId)
      await scopedPrimary.reportExecution(laterNativeWrite, { kind: 'operation-started' })
      await expectWorkspaceError(
        scopedPrimary.reportExecution(nativeWrite, {
          kind: 'unknown',
          reason: 'stale-report-must-not-affect-later-use',
        }),
        'review-required'
      )
      assert.equal(
        (await findUse(scopedLifecycle, laterNativeWrite.useId))?.stage,
        'operation-started'
      )
      await scopedPrimary.reportExecution(laterNativeWrite, { kind: 'operation-completed' })
      const completedNative = await findUse(scopedLifecycle, nativeWrite.useId)
      assert.equal(completedNative?.stage, 'quiescent')
      assert.equal(completedNative?.path, join(scopedRepo, 'tracked.txt'))
    }
  )

  await claim(
    'a write admission continued into a scoped operation answers in one request with the writer grant and the scoped use a separate request would record, and returns a scoped refusal as an outcome while the writer stays ready',
    async () => {
      const comparable = async (useId: string) => {
        const use = await findUse(scopedLifecycle, useId)
        assert.ok(use !== undefined)
        const { id: _id, ...rest } = use
        return rest
      }
      const continued = await scopedPrimary.authorize({
        kind: 'write',
        scoped: { kind: 'native-file-write', path: 'tracked.txt' },
      })
      assert.equal(continued.kind, 'ready')
      if (continued.kind !== 'ready') return
      assert.deepEqual(continued.grant, primaryGrant, 'the writer grant is the one already held')
      assert.equal(continued.scoped?.kind, 'ready')
      if (continued.scoped?.kind !== 'ready') return
      const separate = ready(
        await scopedPrimary.authorize({
          kind: 'native-file-write',
          within: primaryGrant,
          path: 'tracked.txt',
        })
      )
      const { useId: continuedUse, ...continuedGrant } = continued.scoped.grant
      const { useId: separateUse, ...separateGrant } = separate
      assert.notEqual(continuedUse, separateUse)
      assert.deepEqual(continuedGrant, separateGrant)
      assert.deepEqual(await comparable(continuedUse), await comparable(separateUse))
      for (const grant of [continued.scoped.grant, separate]) {
        await scopedPrimary.reportExecution(grant, { kind: 'operation-started' })
        await scopedPrimary.reportExecution(grant, { kind: 'operation-completed' })
        assert.equal((await findUse(scopedLifecycle, grant.useId))?.stage, 'quiescent')
      }

      const outside = { kind: 'native-file-write', path: '../outside.txt' } as const
      const separateRefusal = await scopedPrimary
        .authorize({ ...outside, within: primaryGrant })
        .then(
          () => undefined,
          (cause: unknown) => cause
        )
      assert.ok(separateRefusal instanceof WorkspaceError)
      const refused = await scopedPrimary.authorize({ kind: 'write', scoped: outside })
      assert.equal(refused.kind, 'ready')
      if (refused.kind !== 'ready') return
      assert.deepEqual(refused.grant, primaryGrant, 'the writer stays ready')
      assert.deepEqual(refused.scoped, {
        kind: 'refused',
        outcome: separateRefusal.outcome,
        message: separateRefusal.message,
      })

      const shell = await scopedPrimary.authorize({
        kind: 'write',
        scoped: { kind: 'opaque', execution: processExecution('continued-shell') },
      })
      assert.equal(shell.kind, 'ready')
      if (shell.kind !== 'ready' || shell.scoped?.kind !== 'ready') {
        assert.fail('the opaque continuation was not admitted')
      }
      const shellUse = await findUse(scopedLifecycle, shell.scoped.grant.useId)
      assert.equal(shellUse?.effect, 'opaque')
      assert.equal(shellUse?.stage, 'authorized')
      await scopedPrimary.reportExecution(shell.scoped.grant, {
        kind: 'launch-failed',
        reason: 'the check launches nothing',
      })
      const unscoped = await scopedPrimary.authorize({ kind: 'write' })
      assert.equal(unscoped.kind === 'ready' ? unscoped.scoped : 'not ready', undefined)
    }
  )

  await claim(
    'scoped operations are admitted only within an ordinary grant, and the worker refuses a shell without process identity or a relative cwd and keeps serving',
    async () => {
      const nativeInsideNative = ready(
        await scopedPrimary.authorize({
          kind: 'native-file-write',
          within: primaryGrant,
          path: 'outer.txt',
        })
      )
      await expectWorkspaceError(
        scopedPrimary.authorize({
          kind: 'native-file-write',
          within: nativeInsideNative,
          path: 'inner.txt',
        }),
        'invalid'
      )
      await scopedPrimary.reportExecution(nativeInsideNative, { kind: 'operation-completed' })
      const primaryExecution = processExecution('primary-agent')
      const primaryAgent = ready(
        await scopedPrimary.authorize({ kind: 'write', execution: primaryExecution })
      )
      await expectWorkspaceError(
        scopedPrimary.authorize({
          kind: 'opaque',
          within: primaryAgent,
          execution: processExecution('nested-in-agent'),
        }),
        'invalid'
      )
      await scopedPrimary.reportExecution(primaryAgent, {
        kind: 'launch-failed',
        reason: 'not launched',
      })
      await expectWorkspaceError(
        scopedPrimary.authorize({
          kind: 'opaque',
          within: primaryGrant,
        } as unknown as WorkspaceOperation),
        'invalid'
      )
      await expectWorkspaceError(
        scopedPrimary.authorize({ kind: 'read', cwd: 'tracked' }),
        'invalid'
      )
      assert.equal((await scopedPrimary.authorize({ kind: 'read' })).kind, 'ready')
    }
  )

  const primaryShell = await claim(
    'the checkout writer keeps its grant, native writes and readers beside its own live shell, and may run concurrent shells',
    async () => {
      const primaryShellExecution = processExecution('primary-shell')
      const shell = ready(
        await scopedPrimary.authorize({
          kind: 'opaque',
          within: primaryGrant,
          execution: primaryShellExecution,
        })
      )
      assert.equal(
        ready(await scopedPrimary.authorize({ kind: 'write' })).useId,
        primaryGrant.useId
      )
      const besideShell = ready(
        await scopedPrimary.authorize({
          kind: 'native-file-write',
          within: primaryGrant,
          path: 'tracked.txt',
        })
      )
      await scopedPrimary.reportExecution(besideShell, { kind: 'operation-started' })
      await scopedPrimary.reportExecution(besideShell, { kind: 'operation-completed' })
      const ownRead = await scopedPrimary.authorize({ kind: 'read' })
      assert.equal(ownRead.kind === 'ready' ? ownRead.warning : 'handoff', undefined)
      const shellReader = await scopedLifecycle.attach({
        conversation: conversation('shell-reader'),
        cwd: scopedRepo,
      })
      const shellReaderResult = await shellReader.authorize({ kind: 'read' })
      assert.equal(shellReaderResult.kind, 'ready')
      assert.match(
        shellReaderResult.kind === 'ready' ? (shellReaderResult.warning ?? '') : '',
        /Another session can write here/
      )
      await shellReader.close()
      await startProcessUse(scopedPrimary, shell, primaryShellExecution)
      const secondShellExecution = processExecution('second-primary-shell')
      const secondShell = ready(
        await scopedPrimary.authorize({
          kind: 'opaque',
          within: primaryGrant,
          execution: secondShellExecution,
        })
      )
      await startProcessUse(scopedPrimary, secondShell, secondShellExecution)
      await endProcessUse(scopedPrimary, secondShell)
      await scopedPrimary.reportExecution(shell, {
        kind: 'unknown',
        reason: 'test-shell-observation-lost',
      })
      await expectWorkspaceError(
        scopedPrimary.reportExecution(shell, { kind: 'observed', processes: [] }),
        'review-required'
      )
      return shell
    }
  )
  await scopedPrimary.close()
  await scopedSibling.close()
  await scopedLifecycle.close()

  await claim(
    'an unknown shell survives reopen and blocks only its own checkout: a contender there is isolated, while a linked worktree resumes, runs a shell and allocates',
    async () => {
      const scopedRecovery = await openLifecycle({ root: scopedRoot })
      const unknownShell = await findUse(scopedRecovery, primaryShell.useId)
      assert.equal(unknownShell?.stage, 'unknown')
      assert.equal(unknownShell?.reason, 'test-shell-observation-lost')
      const shellContender = await scopedRecovery.attach({
        conversation: conversation('shell-contender'),
        cwd: scopedRepo,
      })
      const shellContention = await shellContender.authorize({ kind: 'write' })
      if (shellContention.kind !== 'handoff')
        throw new Error('A writer contending with an unknown shell was not isolated')
      assert.equal(
        git(['rev-parse', 'HEAD'], shellContention.handoff.target.checkout),
        scopedCommit
      )
      await shellContender.handoff(shellContention.handoff, async () => 'cancelled')
      await shellContender.close()
      const linkedResume = await scopedRecovery.attach({
        conversation: conversation('linked-resume'),
        cwd: linkedRepo,
        selection: { taskId: siblingGrant.taskId!, workspaceId: siblingGrant.workspaceId },
      })
      const linkedWrite = ready(await linkedResume.authorize({ kind: 'write' }))
      const linkedShellExecution = processExecution('linked-shell')
      const linkedShell = ready(
        await linkedResume.authorize({
          kind: 'opaque',
          within: linkedWrite,
          execution: linkedShellExecution,
        })
      )
      await startProcessUse(linkedResume, linkedShell, linkedShellExecution)
      await endProcessUse(linkedResume, linkedShell)
      assert.equal(
        ready(await linkedResume.authorize({ kind: 'delegated-write' })).origin,
        'managed'
      )
      await linkedResume.close()
      await scopedRecovery.close()
    }
  )

  await claim(
    "the repository structure gate serializes dev's own worktree allocation, not shell operations",
    async () => {
      const structureRoot = join(sandbox, 'structure-authority')
      const structureLifecycle = await openLifecycle({ root: structureRoot })
      const structureAttachment = await structureLifecycle.attach({
        conversation: conversation('structure'),
        cwd: linkedRepo,
      })
      const structureWrite = ready(await structureAttachment.authorize({ kind: 'write' }))
      const structuralLock = native().flockAcquire(
        join(structureRoot, 'gates', 'repos', structureWrite.repositoryId, 'structure.lock'),
        false,
        0,
        false
      )
      assert.equal(structuralLock.ok, true)
      try {
        const structureShellExecution = processExecution('structure-shell')
        const structureShell = ready(
          await structureAttachment.authorize({
            kind: 'opaque',
            within: structureWrite,
            execution: structureShellExecution,
          })
        )
        await startProcessUse(structureAttachment, structureShell, structureShellExecution)
        await endProcessUse(structureAttachment, structureShell)
        await expectWorkspaceError(
          structureAttachment.authorize({ kind: 'delegated-write' }),
          'blocked'
        )
        ready(await structureAttachment.authorize({ kind: 'read' }))
        assert.equal(
          ready(await structureAttachment.authorize({ kind: 'write' })).useId,
          structureWrite.useId,
          'an allocation refused before any Git effect leaves the conversation admitted'
        )
      } finally {
        native().flockRelease(structuralLock.fd)
      }
      await structureAttachment.close()
      await structureLifecycle.close()
    }
  )

  const traversalRepo = join(sandbox, 'traversal-repo')
  const traversalOutside = join(sandbox, 'traversal-outside')
  mkdirSync(join(traversalOutside, 'inner'), { recursive: true })
  initRepository(traversalRepo, 'tracked.txt', 'traversal fixture\n')
  symlinkSync(join(traversalOutside, 'inner'), join(traversalRepo, 'link'))
  const traversalLifecycle = await openLifecycle({ root: join(sandbox, 'traversal-authority') })
  const traversalAttachment = await traversalLifecycle.attach({
    conversation: conversation('traversal'),
    cwd: traversalRepo,
  })
  const traversalParent = ready(await traversalAttachment.authorize({ kind: 'write' }))
  const nativeWriteTo = (path: string) =>
    traversalAttachment.authorize({
      kind: 'native-file-write',
      within: traversalParent,
      path,
    })
  await claim(
    'raw parent traversal, Pi path shorthand and a destination inside a nested repository are refused, as at the child tool boundary; an admitted native write carries its exact destination',
    async () => {
      for (const requested of [
        'link/../escape.txt',
        './link/../escape.txt',
        'link/../inner/escape.txt',
        'link/../../escape.txt',
        '~/escape.txt',
        '~',
        '@/escape.txt',
        `@${join(traversalOutside, 'escape.txt')}`,
        `file://${join(traversalOutside, 'escape.txt')}`,
        '\u00a0alias/escape.txt',
      ])
        await expectWorkspaceError(nativeWriteTo(requested), 'invalid')
      assert.ok(!existsSync(join(traversalOutside, 'escape.txt')))
      assert.ok(!existsSync(join(traversalOutside, 'inner', 'escape.txt')))
      mkdirSync(join(traversalRepo, 'vendor', '.git'), { recursive: true })
      await expectWorkspaceError(nativeWriteTo('vendor/escape.txt'), 'invalid')
      const traversalAdmitted = ready(await nativeWriteTo('tracked.txt'))
      assert.equal(traversalAdmitted.path, join(traversalRepo, 'tracked.txt'))
      await traversalAttachment.reportExecution(traversalAdmitted, { kind: 'operation-started' })
      await traversalAttachment.reportExecution(traversalAdmitted, { kind: 'operation-completed' })
    }
  )
  await claim('a directory link inside the checkout resolves to its real destination', async () => {
    mkdirSync(join(traversalRepo, 'sub'))
    symlinkSync(join(traversalRepo, 'sub'), join(traversalRepo, 'inlink'))
    const insideLink = ready(await nativeWriteTo('inlink/new.txt'))
    assert.equal(insideLink.path, join(traversalRepo, 'sub', 'new.txt'))
    await traversalAttachment.reportExecution(insideLink, { kind: 'operation-completed' })
    assert.equal((await findUse(traversalLifecycle, insideLink.useId))?.stage, 'quiescent')
  })
  await claim(
    'a destination or any ancestor directory replaced by a link after authorization is refused at the start boundary',
    async () => {
      const swapTarget = ready(await nativeWriteTo('swap.txt'))
      writeFileSync(join(traversalOutside, 'inner', 'captured.txt'), 'must not be overwritten\n')
      symlinkSync(join(traversalOutside, 'inner', 'captured.txt'), join(traversalRepo, 'swap.txt'))
      await expectWorkspaceError(
        traversalAttachment.reportExecution(swapTarget, { kind: 'operation-started' }),
        'blocked'
      )
      assert.equal(
        readFileSync(join(traversalOutside, 'inner', 'captured.txt'), 'utf8'),
        'must not be overwritten\n'
      )
      for (const outsideFileExists of [true, false]) {
        const outsideFile = join(traversalOutside, 'inner', 'ancestor.txt')
        rmSync(join(traversalRepo, 'ancestor'), { recursive: true, force: true })
        mkdirSync(join(traversalRepo, 'ancestor'))
        writeFileSync(join(traversalRepo, 'ancestor', 'ancestor.txt'), 'inside\n')
        if (outsideFileExists) writeFileSync(outsideFile, 'outside\n')
        else rmSync(outsideFile, { force: true })
        const ancestorTarget = ready(await nativeWriteTo('ancestor/ancestor.txt'))
        assert.equal(ancestorTarget.path, join(traversalRepo, 'ancestor', 'ancestor.txt'))
        rmSync(join(traversalRepo, 'ancestor'), { recursive: true })
        symlinkSync(join(traversalOutside, 'inner'), join(traversalRepo, 'ancestor'))
        await expectWorkspaceError(
          traversalAttachment.reportExecution(ancestorTarget, { kind: 'operation-started' }),
          'blocked'
        )
        await traversalAttachment.reportExecution(ancestorTarget, {
          kind: 'unknown',
          reason: 'destination changed before start',
        })
        rmSync(join(traversalRepo, 'ancestor'))
      }
    }
  )
  await traversalAttachment.close()
  await traversalLifecycle.close()

  const fenceRepo = join(sandbox, 'fence-repo')
  const fenceLinked = join(sandbox, 'fence-linked')
  const fenceCommit = initRepository(fenceRepo, 'tracked.txt', 'fence fixture\n')
  git(['worktree', 'add', '--quiet', '-b', 'fence-linked', fenceLinked, fenceCommit], fenceRepo)

  await claim(
    'a live ordinary write execution isolates a contender from its checkout and fences nothing in a linked worktree, in-process or from another process',
    async () => {
      const fenceRoot = join(sandbox, 'fence-authority')
      const fenceLifecycle = await openLifecycle({ root: fenceRoot })
      const fencePrimary = await fenceLifecycle.attach({
        conversation: conversation('fence-primary'),
        cwd: fenceRepo,
      })
      ready(await fencePrimary.authorize({ kind: 'write' }))
      const fenceAgentExecution = processExecution('fence-agent')
      const fenceAgent = ready(
        await fencePrimary.authorize({ kind: 'write', execution: fenceAgentExecution })
      )
      await startProcessUse(fencePrimary, fenceAgent, fenceAgentExecution)
      const fenceContender = await fenceLifecycle.attach({
        conversation: conversation('fence-contender'),
        cwd: fenceRepo,
      })
      const fenceContention = await fenceContender.authorize({ kind: 'write' })
      if (fenceContention.kind !== 'handoff')
        throw new Error('A live write execution did not isolate a contender')
      await fenceContender.handoff(fenceContention.handoff, async () => 'cancelled')
      await fenceContender.close()
      const fenceSibling = await fenceLifecycle.attach({
        conversation: conversation('fence-sibling'),
        cwd: fenceLinked,
      })
      const fenceSiblingWrite = ready(await fenceSibling.authorize({ kind: 'write' }))
      const fenceSiblingShellExecution = processExecution('fence-sibling-shell')
      const fenceSiblingShell = ready(
        await fenceSibling.authorize({
          kind: 'opaque',
          within: fenceSiblingWrite,
          execution: fenceSiblingShellExecution,
        })
      )
      await startProcessUse(fenceSibling, fenceSiblingShell, fenceSiblingShellExecution)
      await endProcessUse(fenceSibling, fenceSiblingShell)
      await fenceSibling.close()
      const fenceCrossProcess = await runChild(`
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(fenceRoot)} })
        const attachment = await lifecycle.attach({
          conversation: ${JSON.stringify(conversation('fence-cross-process'))},
          cwd: ${JSON.stringify(fenceLinked)},
          selection: ${JSON.stringify({ taskId: fenceSiblingWrite.taskId, workspaceId: fenceSiblingWrite.workspaceId })},
        })
        const write = await attachment.authorize({ kind: 'write' })
        const shell = await attachment.authorize({
          kind: 'opaque', within: write.grant,
          execution: ${JSON.stringify(processExecution('fence-cross-process'))},
        })
        await attachment.reportExecution(shell.grant, { kind: 'launch-failed', reason: 'not launched' })
        await attachment.close()
        await lifecycle.close()
        console.log(shell.kind)
      `)
      assert.equal(fenceCrossProcess, 'ready')
      await endProcessUse(fencePrimary, fenceAgent)
      await fencePrimary.close()
      await fenceLifecycle.close()
    }
  )

  await claim(
    'closing with a live dependent records both it and its parent unknown, not quiescent, so the checkout is reported blocked',
    async () => {
      const closeRoot = join(sandbox, 'close-nesting-authority')
      const closeLifecycle = await openLifecycle({ root: closeRoot })
      const closeAttachment = await closeLifecycle.attach({
        conversation: conversation('close-nesting'),
        cwd: fenceRepo,
      })
      const closeParent = ready(await closeAttachment.authorize({ kind: 'write' }))
      const closeDependent = ready(
        await closeAttachment.authorize({
          kind: 'native-file-write',
          within: closeParent,
          path: 'tracked.txt',
        })
      )
      await closeAttachment.reportExecution(closeDependent, { kind: 'operation-started' })
      await closeAttachment.close()
      await closeLifecycle.close()
      const closeRecovery = await openLifecycle({ root: closeRoot })
      assert.equal((await findUse(closeRecovery, closeDependent.useId))?.stage, 'unknown')
      assert.equal((await findUse(closeRecovery, closeParent.useId))?.stage, 'unknown')
      assert.equal(
        (await closeRecovery.inspect({})).find(view => view.workspaceId === closeParent.workspaceId)
          ?.outcome,
        'blocked'
      )
      await closeRecovery.close()
    }
  )

  await claim(
    'a confirmed host transition keeps an unknown dependent and its parent unknown, so the old checkout still isolates contenders while a linked worktree writes',
    async () => {
      const launderRoot = join(sandbox, 'launder-authority')
      const launderLifecycle = await openLifecycle({ root: launderRoot })
      const launderMain = await launderLifecycle.attach({
        conversation: conversation('launder-main'),
        cwd: fenceRepo,
      })
      const launderParent = ready(await launderMain.authorize({ kind: 'write' }))
      const launderAllocator = await launderLifecycle.attach({
        conversation: conversation('launder-allocator'),
        cwd: fenceRepo,
      })
      const launderTarget = ready(await launderAllocator.authorize({ kind: 'delegated-write' }))
      await launderAllocator.close()
      const launderScoped = ready(
        await launderMain.authorize({
          kind: 'native-file-write',
          within: launderParent,
          path: 'tracked.txt',
        })
      )
      await launderMain.reportExecution(launderScoped, {
        kind: 'unknown',
        reason: 'test-native-write-outcome-unknown',
      })
      const launderTransition = await launderMain.select({
        taskId: launderTarget.taskId!,
        workspaceId: launderTarget.workspaceId,
      })
      await launderMain.handoff(launderTransition, async () => 'confirmed')
      assert.equal(launderMain.binding.workspaceId, launderTarget.workspaceId)
      const launderedUse = await findUse(launderLifecycle, launderScoped.useId)
      assert.equal(launderedUse?.stage, 'unknown')
      assert.equal(launderedUse?.reason, 'test-native-write-outcome-unknown')
      assert.equal((await findUse(launderLifecycle, launderParent.useId))?.stage, 'unknown')
      const launderContender = await launderLifecycle.attach({
        conversation: conversation('launder-contender'),
        cwd: fenceRepo,
      })
      const launderContention = await launderContender.authorize({ kind: 'write' })
      if (launderContention.kind !== 'handoff')
        throw new Error('The old checkout admitted a contender beside unknown uses')
      await launderContender.handoff(launderContention.handoff, async () => 'cancelled')
      await launderContender.close()
      const launderLinked = await launderLifecycle.attach({
        conversation: conversation('launder-linked'),
        cwd: fenceLinked,
      })
      ready(await launderLinked.authorize({ kind: 'write' }))
      await launderLinked.close()
      await launderMain.close()
      await launderLifecycle.close()
    }
  )

  await claim(
    'a conversation whose bound workspace was removed is refused explicitly, without recreating the workspace or touching the conversation file',
    async () => {
      const removedRoot = join(sandbox, 'removed-workspace-authority')
      const removedLifecycle = await openLifecycle({ root: removedRoot })
      const removedConversation = conversation('removed-workspace')
      const removedAttachment = await removedLifecycle.attach({
        conversation: removedConversation,
        cwd: fenceRepo,
      })
      const removedAllocator = await removedLifecycle.attach({
        conversation: conversation('removed-allocator'),
        cwd: fenceRepo,
      })
      const removedTarget = ready(await removedAllocator.authorize({ kind: 'delegated-write' }))
      await removedAllocator.close()
      await removedAttachment.handoff(
        await removedAttachment.select({
          taskId: removedTarget.taskId!,
          workspaceId: removedTarget.workspaceId,
        }),
        async () => 'confirmed'
      )
      await removedAttachment.close()
      const sessionBefore = readFileSync(removedConversation.sessionFile, 'utf8')
      rmSync(removedTarget.checkout, { recursive: true, force: true })
      await assert.rejects(
        removedLifecycle.attach({ conversation: removedConversation, cwd: fenceRepo }),
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'review-required' &&
          /gone and will not be recreated/.test(error.message)
      )
      assert.equal(readFileSync(removedConversation.sessionFile, 'utf8'), sessionBefore)
      assert.ok(!existsSync(removedTarget.checkout))
      await removedLifecycle.close()
    }
  )

  await claim(
    'a conversation with a live process cannot start a switch; once the process is observed gone a switch can be withdrawn and later confirmed',
    async () => {
      const transitionRoot = join(sandbox, 'transition-authority')
      const transitionLifecycle = await openLifecycle({ root: transitionRoot })
      const transitionAttachment = await transitionLifecycle.attach({
        conversation: conversation('transition'),
        cwd: fenceRepo,
      })
      const transitionParent = ready(await transitionAttachment.authorize({ kind: 'write' }))
      const transitionAllocator = await transitionLifecycle.attach({
        conversation: conversation('transition-allocator'),
        cwd: fenceRepo,
      })
      const transitionTarget = ready(
        await transitionAllocator.authorize({ kind: 'delegated-write' })
      )
      await transitionAllocator.close()
      const transitionExecution = processExecution('transition-process')
      const transitionProcess = ready(
        await transitionAttachment.authorize({ kind: 'write', execution: transitionExecution })
      )
      await startProcessUse(transitionAttachment, transitionProcess, transitionExecution)
      const transitionSelection = {
        taskId: transitionTarget.taskId!,
        workspaceId: transitionTarget.workspaceId,
      }
      await expectWorkspaceError(transitionAttachment.select(transitionSelection), 'blocked')
      ready(await transitionAttachment.authorize({ kind: 'read' }))
      assert.equal(
        (await findUse(transitionLifecycle, transitionParent.useId))?.stage,
        'authorized'
      )
      await endProcessUse(transitionAttachment, transitionProcess)
      const withdrawn = await transitionAttachment.select(transitionSelection)
      await transitionAttachment.handoff(withdrawn, async () => 'cancelled')
      ready(await transitionAttachment.authorize({ kind: 'write' }))
      const transitionHandoff = await transitionAttachment.select(transitionSelection)
      await transitionAttachment.handoff(transitionHandoff, async () => 'confirmed')
      assert.equal(transitionAttachment.binding.workspaceId, transitionTarget.workspaceId)
      assert.equal((await findUse(transitionLifecycle, transitionParent.useId))?.stage, 'quiescent')
      await transitionAttachment.close()
      await transitionLifecycle.close()
    }
  )

  await claim(
    'a live process whose use record vanished from the database requires review before a switch, and the conversation can still close',
    async () => {
      const vanishedRoot = join(sandbox, 'vanished-use-authority')
      const vanishedLifecycle = await openLifecycle({ root: vanishedRoot })
      const vanishedAttachment = await vanishedLifecycle.attach({
        conversation: conversation('vanished-use'),
        cwd: fenceRepo,
      })
      const vanishedAllocator = await vanishedLifecycle.attach({
        conversation: conversation('vanished-use-allocator'),
        cwd: fenceRepo,
      })
      const vanishedTarget = ready(await vanishedAllocator.authorize({ kind: 'delegated-write' }))
      await vanishedAllocator.close()
      const vanishedExecution = processExecution('vanished-use-process')
      const vanishedProcess = ready(
        await vanishedAttachment.authorize({ kind: 'write', execution: vanishedExecution })
      )
      await startProcessUse(vanishedAttachment, vanishedProcess, vanishedExecution)
      const shard = new DatabaseSync(
        join(vanishedRoot, 'repos', vanishedProcess.repositoryId, 'records.sqlite')
      )
      try {
        assert.equal(
          shard.prepare('DELETE FROM uses WHERE id=?').run(vanishedProcess.useId).changes,
          1
        )
      } finally {
        shard.close()
      }
      await assert.rejects(
        vanishedAttachment.select({
          taskId: vanishedTarget.taskId!,
          workspaceId: vanishedTarget.workspaceId,
        }),
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'review-required' &&
          error.message.includes(vanishedProcess.useId)
      )
      await vanishedAttachment.close()
      await vanishedLifecycle.close()
    }
  )

  await claim(
    'a contended write is refused, not isolated, while the same conversation still runs a process in the checkout it would leave, and the conversation stays admitted',
    async () => {
      const readerAgentRoot = join(sandbox, 'reader-agent-authority')
      const readerAgentLifecycle = await openLifecycle({ root: readerAgentRoot })
      const readerOwner = await readerAgentLifecycle.attach({
        conversation: conversation('reader-owner'),
        cwd: fenceRepo,
      })
      ready(await readerOwner.authorize({ kind: 'write' }))
      const readerAgent = await readerAgentLifecycle.attach({
        conversation: conversation('reader-agent'),
        cwd: fenceRepo,
      })
      const readerAgentExecution = processExecution('reader-agent')
      const readerAgentUse = ready(
        await readerAgent.authorize({ kind: 'read', execution: readerAgentExecution })
      )
      await startProcessUse(readerAgent, readerAgentUse, readerAgentExecution)
      await expectWorkspaceError(readerAgent.authorize({ kind: 'write' }), 'blocked')
      ready(await readerAgent.authorize({ kind: 'read' }))
      await endProcessUse(readerAgent, readerAgentUse)
      assert.equal((await readerAgent.authorize({ kind: 'write' })).kind, 'handoff')
      await readerAgent.close()
      await readerOwner.close()
      await readerAgentLifecycle.close()
    }
  )

  const spelled = conversation('case-spelling')
  const respelledHome = join(sandbox, 'DATA-CASE-SPELLING')
  const respelled = {
    ...spelled,
    sessionFile: join(respelledHome, 'SESSION.JSONL'),
    dataHome: respelledHome,
  }
  if (existsSync(respelled.sessionFile))
    await claim(
      'on a volume that ignores case, a live conversation named in another case is the same conversation: its attach is refused, and once free it keeps the stored spelling',
      async () => {
        const caseRoot = join(sandbox, 'case-spelling-authority')
        const holder = await openLifecycle({ root: caseRoot })
        const other = await openLifecycle({ root: caseRoot })
        try {
          const holding = await holder.attach({ conversation: spelled, cwd: fenceRepo })
          const { conversation: stored } = holding.binding
          await expectWorkspaceError(
            other.attach({ conversation: respelled, cwd: fenceRepo }),
            'blocked'
          )
          await holding.close()
          const reopened = await other.attach({ conversation: respelled, cwd: fenceRepo })
          assert.equal(reopened.binding.conversation.sessionFile, stored.sessionFile)
          assert.equal(reopened.binding.conversation.dataHome, stored.dataHome)
          await reopened.close()
        } finally {
          await holder.close()
          await other.close()
        }
      }
    )
  await claim(
    "an attach waits out another connection's momentary hold of its conversation, such as cleanup's in-use probe, instead of reporting the conversation open in another dev session",
    async () => {
      const briefRoot = join(sandbox, 'brief-hold-authority')
      const briefConversation = conversation('brief-hold')
      const briefLifecycle = await openLifecycle({ root: briefRoot })
      try {
        await (
          await briefLifecycle.attach({ conversation: briefConversation, cwd: fenceRepo })
        ).close()
        const probe = acquireConversationPresence(
          authorityPaths(briefRoot),
          conversationRecord(briefConversation).identity,
          0
        )
        setTimeout(probe.release, 50)
        await (
          await briefLifecycle.attach({ conversation: briefConversation, cwd: fenceRepo })
        ).close()
      } finally {
        await briefLifecycle.close()
      }
    }
  )
  await claim(
    'while a conversation is live, an attach from another lifecycle on the same authority is refused, with or without a selection, under another data home, and after its host closed its last attachment with the switch pending, and its switch stays with the live host; once the host is gone, any attach withdraws the switch that never reached it, keeping the last confirmed workspace or binding the selected one, and frees the unused target',
    async () => {
      const recoveryRoot = join(sandbox, 'unstarted-recovery-authority')
      const recoveryConversation = conversation('unstarted-recovery')
      const recoveryLifecycle = await openLifecycle({ root: recoveryRoot })
      const recoveryAllocator = await recoveryLifecycle.attach({
        conversation: conversation('unstarted-recovery-allocator'),
        cwd: fenceRepo,
      })
      const recoveryTarget = ready(await recoveryAllocator.authorize({ kind: 'delegated-write' }))
      await recoveryAllocator.close()
      writeFileSync(
        join(recoveryTarget.checkout, 'unfinished.txt'),
        'kept by the allocation sweep\n'
      )
      const otherAllocator = await recoveryLifecycle.attach({
        conversation: conversation('unstarted-recovery-other-allocator'),
        cwd: fenceRepo,
      })
      const otherTarget = ready(await otherAllocator.authorize({ kind: 'delegated-write' }))
      await otherAllocator.close()
      const recoveryAttachment = await recoveryLifecycle.attach({
        conversation: recoveryConversation,
        cwd: fenceRepo,
      })
      const pendingSwitch = await recoveryAttachment.select({
        taskId: recoveryTarget.taskId!,
        workspaceId: recoveryTarget.workspaceId,
      })
      const sourceWorkspaceId = recoveryAttachment.binding.workspaceId

      const otherInstallation = await openLifecycle({ root: recoveryRoot })
      const otherSelection = { taskId: otherTarget.taskId!, workspaceId: otherTarget.workspaceId }
      await expectWorkspaceError(
        otherInstallation.attach({ conversation: recoveryConversation, cwd: fenceRepo }),
        'blocked'
      )
      await expectWorkspaceError(
        otherInstallation.attach({
          conversation: recoveryConversation,
          cwd: otherTarget.cwd,
          selection: otherSelection,
        }),
        'blocked'
      )
      assert.equal(
        await switchStage(otherInstallation, pendingSwitch.operationId),
        'intent',
        'an attach refused while the conversation is live elsewhere leaves its switch to that host'
      )
      const otherDataHome = join(sandbox, 'other-installation-data')
      mkdirSync(otherDataHome, { recursive: true })
      await expectWorkspaceError(
        otherInstallation.attach({
          conversation: { ...recoveryConversation, dataHome: otherDataHome },
          cwd: fenceRepo,
        }),
        'blocked'
      )

      await recoveryAttachment.close()
      await expectWorkspaceError(
        otherInstallation.attach({ conversation: recoveryConversation, cwd: fenceRepo }),
        'blocked'
      )
      assert.equal(await switchStage(otherInstallation, pendingSwitch.operationId), 'intent')
      await otherInstallation.close()
      await recoveryLifecycle.close()
      const recoveryReopened = await openLifecycle({ root: recoveryRoot })
      const resumedAtSource = await recoveryReopened.attach({
        conversation: recoveryConversation,
        cwd: fenceRepo,
      })
      assert.equal(resumedAtSource.binding.workspaceId, sourceWorkspaceId)
      assert.equal(
        await switchStage(recoveryReopened, pendingSwitch.operationId),
        undefined,
        'the unstarted switch was withdrawn, so it is no longer pending'
      )
      assert.equal(
        ready(await resumedAtSource.authorize({ kind: 'write' })).workspaceId,
        sourceWorkspaceId
      )
      await resumedAtSource.close()
      const targetOwner = await recoveryReopened.attach({
        conversation: conversation('unstarted-recovery-target'),
        cwd: fenceRepo,
        selection: { taskId: recoveryTarget.taskId!, workspaceId: recoveryTarget.workspaceId },
      })
      assert.equal(
        ready(await targetOwner.authorize({ kind: 'write' })).workspaceId,
        recoveryTarget.workspaceId
      )
      await targetOwner.close()
      await recoveryReopened.close()

      const selectingConversation = conversation('unstarted-selection')
      const selectingLifecycle = await openLifecycle({ root: recoveryRoot })
      const selecting = await selectingLifecycle.attach({
        conversation: selectingConversation,
        cwd: fenceRepo,
      })
      const selectingSwitch = await selecting.select({
        taskId: recoveryTarget.taskId!,
        workspaceId: recoveryTarget.workspaceId,
      })
      await selectingLifecycle.close()
      const selectingReopened = await openLifecycle({ root: recoveryRoot })
      const selected = await selectingReopened.attach({
        conversation: selectingConversation,
        cwd: otherTarget.cwd,
        selection: otherSelection,
      })
      assert.equal(selected.binding.workspaceId, otherTarget.workspaceId)
      assert.equal(
        await switchStage(selectingReopened, selectingSwitch.operationId),
        undefined,
        'a selection after the host died withdraws the switch instead of orphaning it'
      )
      await selected.close()
      await selectingReopened.close()
    }
  )

  await claim(
    'inspect names the use of a killed writer as left by an ended session, even while a live reader shares its checkout and after the same conversation is resumed, and a live writer stays active',
    async () => {
      const crashRoot = join(sandbox, 'crash-authority')
      const crashConversation = conversation('crashed-writer')
      await runChild(`
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(crashRoot)} })
        const attachment = await lifecycle.attach({ conversation: ${JSON.stringify(crashConversation)}, cwd: ${JSON.stringify(failureRepo)} })
        await attachment.authorize({ kind: 'write' })
        process.kill(process.pid, 'SIGKILL')
      `).then(
        () => assert.fail('the crashing child must not exit cleanly'),
        () => undefined
      )
      const crashLifecycle = await openLifecycle({ root: crashRoot })
      const liveWriter = await crashLifecycle.attach({
        conversation: conversation('live-writer'),
        cwd: scopedRepo,
      })
      ready(await liveWriter.authorize({ kind: 'write' }))
      const coPresentReader = await crashLifecycle.attach({
        conversation: conversation('co-present-reader'),
        cwd: failureRepo,
      })
      const coPresentRead = ready(await coPresentReader.authorize({ kind: 'read' }))
      const crashViews = await crashLifecycle.inspect({})
      const abandoned = crashViews.find(view => view.path === realpathSync(failureRepo))
      const crashedUse = abandoned?.uses.find(use => use.access === 'write')
      assert.ok(crashedUse)
      assert.equal(abandoned?.outcome, 'blocked', 'a live reader does not hide the dead writer')
      assert.ok(abandoned?.reason?.includes(crashedUse.id))
      assert.ok(!abandoned?.reason?.includes(coPresentRead.useId))
      assert.equal(
        crashViews.find(view => view.path === realpathSync(scopedRepo))?.outcome,
        'active'
      )
      const resumed = await crashLifecycle.attach({
        conversation: crashConversation,
        cwd: failureRepo,
      })
      const resumedView = (await crashLifecycle.inspect({})).find(
        view => view.path === realpathSync(failureRepo)
      )
      assert.equal(
        resumedView?.outcome,
        'blocked',
        'resuming the conversation does not revive its dead use'
      )
      assert.ok(resumedView?.reason?.includes(crashedUse.id))
      await resumed.close()
      await coPresentReader.close()
      await liveWriter.close()
      await crashLifecycle.close()
    }
  )

  await claim(
    'a managed allocation refused for checkout filters before any Git effect keeps the binding and admission, runs no filter and leaves no pending operation',
    async () => {
      const filteredRepo = join(sandbox, 'filtered-repo')
      mkdirSync(filteredRepo)
      git(['init', '--quiet', '-b', 'main'], filteredRepo)
      writeFileSync(join(filteredRepo, 'AGENTS.md'), 'fixture\n')
      writeFileSync(join(filteredRepo, '.gitattributes'), 'AGENTS.md filter=fixture\n')
      git(['add', '.'], filteredRepo)
      git(
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-qm',
          'x',
        ],
        filteredRepo
      )
      const smudged = join(sandbox, 'filtered-smudge-ran')
      git(['config', 'filter.fixture.smudge', `touch ${smudged}`], filteredRepo)
      const filteredRoot = join(sandbox, 'filtered-authority')
      const filteredLifecycle = await openLifecycle({ root: filteredRoot })
      const filteredOwner = await filteredLifecycle.attach({
        conversation: conversation('filtered-owner'),
        cwd: filteredRepo,
      })
      ready(await filteredOwner.authorize({ kind: 'write' }))
      const filteredContender = await filteredLifecycle.attach({
        conversation: conversation('filtered-contender'),
        cwd: filteredRepo,
      })
      const boundBefore = filteredContender.binding
      await expectWorkspaceError(filteredContender.authorize({ kind: 'write' }), 'blocked')
      assert.ok(!existsSync(smudged), 'no checkout filter ran')
      assert.deepEqual(filteredContender.binding, boundBefore)
      assert.equal(
        ready(await filteredContender.authorize({ kind: 'read' })).workspaceId,
        boundBefore.workspaceId,
        'the refusal left admission open'
      )
      assert.deepEqual(
        (await filteredLifecycle.inspect({})).flatMap(view => view.pending),
        [],
        'the refused allocation leaves no pending operation'
      )
      await filteredContender.close()
      await filteredOwner.close()
      await filteredLifecycle.close()
    }
  )

  await claim(
    'the default authority root, resolved from this checkout and from a copied second installation, is the same account-derived path regardless of launch directory, DEV_DATA_HOME or HOME',
    () => {
      const devRoot = new URL('../..', import.meta.url)
      const secondInstallation = join(sandbox, 'second-installation')
      cpSync(new URL('src', devRoot), join(secondInstallation, 'src'), { recursive: true })
      cpSync(new URL('package.json', devRoot), join(secondInstallation, 'package.json'))
      const elsewhere = join(sandbox, 'elsewhere')
      const otherHome = join(sandbox, 'other-home')
      mkdirSync(elsewhere)
      mkdirSync(otherHome)
      const fromFirst = resolveDefaultRoot(devRoot, repo, {
        DEV_DATA_HOME: join(sandbox, 'data-first-installation'),
      })
      const fromSecond = resolveDefaultRoot(pathToFileURL(`${secondInstallation}/`), elsewhere, {
        DEV_DATA_HOME: join(sandbox, 'data-second-installation'),
        HOME: otherHome,
      })
      const accountRoot = join(
        userInfo().homedir,
        'Library',
        'Application Support',
        'dev',
        'workspace-authority'
      )
      assert.equal(fromFirst, accountRoot, 'the default root derives from the OS account')
      assert.equal(fromSecond, fromFirst, 'a second installation resolves the same default root')
      for (const excluded of [
        fileURLToPath(devRoot),
        secondInstallation,
        repo,
        elsewhere,
        otherHome,
      ])
        assert.ok(!inside(excluded, fromFirst), `the default root is not under ${excluded}`)
    }
  )

  const raceRoot = join(sandbox, 'incarnation-race')
  const raceToken = join(sandbox, 'incarnation-race-token')
  const raceDone = join(sandbox, 'incarnation-race-done')
  await claim(
    'inspection probing an incarnation from other processes while its owner acquires and releases it writes nothing to the authority and never makes the release fail',
    async () => {
      mkdirSync(raceRoot, { mode: 0o700 })
      await runChild(`
        import { WorkspaceAuthority } from ${srcSpecifier('workspace-authority.ts')}
        new WorkspaceAuthority(${JSON.stringify(raceRoot)}).initialize()
      `)
      const owner = runChild(`
        import { renameSync, writeFileSync } from 'node:fs'
        import { authorityPaths } from ${srcSpecifier('workspace-authority-root.ts')}
        import { acquireConversationPresence } from ${srcSpecifier('workspace-gates.ts')}
        const paths = authorityPaths(${JSON.stringify(raceRoot)})
        const errors = []
        for (let cycle = 0; cycle < 600; cycle += 1) {
          try {
            const presence = acquireConversationPresence(paths, 'race-' + (cycle % 4))
            writeFileSync(${JSON.stringify(`${raceToken}.next`)}, presence.incarnation)
            renameSync(${JSON.stringify(`${raceToken}.next`)}, ${JSON.stringify(raceToken)})
            const until = performance.now() + 1
            while (performance.now() < until) {}
            presence.release()
          } catch (error) {
            errors.push(String(error.message))
          }
        }
        writeFileSync(${JSON.stringify(raceDone)}, '')
        console.log(JSON.stringify({ errors: errors.slice(0, 5), failed: errors.length }))
      `)
      const inspector = () =>
        runChild(`
          import { existsSync, readFileSync } from 'node:fs'
          import { authorityPaths } from ${srcSpecifier('workspace-authority-root.ts')}
          import { incarnationHeld } from ${srcSpecifier('workspace-gates.ts')}
          const paths = authorityPaths(${JSON.stringify(raceRoot)})
          const errors = []
          let held = 0
          while (!existsSync(${JSON.stringify(raceDone)})) {
            if (!existsSync(${JSON.stringify(raceToken)})) continue
            try {
              if (incarnationHeld(paths, readFileSync(${JSON.stringify(raceToken)}, 'utf8'))) held += 1
            } catch (error) {
              errors.push(String(error.message))
            }
          }
          console.log(JSON.stringify({ errors: errors.slice(0, 5), failed: errors.length, held }))
        `)
      const [ownerResult, ...inspectorResults] = (
        await Promise.all([owner, inspector(), inspector()])
      ).map(
        output =>
          JSON.parse(output) as {
            readonly errors: readonly string[]
            readonly failed: number
            readonly held?: number
          }
      )
      assert.deepEqual(ownerResult, { errors: [], failed: 0 }, 'every release succeeded')
      for (const result of inspectorResults) {
        assert.deepEqual([result.failed, result.errors], [0, []], 'every probe answered')
        assert.ok((result.held ?? 0) > 0, 'the probes observed a live incarnation')
      }
      const incarnations = join(raceRoot, 'gates', 'incarnations')
      assert.deepEqual(
        existsSync(incarnations) ? readdirSync(incarnations) : [],
        [],
        'no incarnation gate was left or recreated'
      )
    }
  )

  await claim(
    'an inspection racing a conversation that closes cleanly never reports its settled uses as left by an ended session',
    async () => {
      const closingRepo = join(sandbox, 'clean-close-repo')
      initRepository(closingRepo, 'tracked.txt', 'clean close fixture\n')
      const closingDone = join(sandbox, 'clean-close-done')
      const closing = conversation('clean-close')
      const registering = await openLifecycle({ root })
      await (await registering.attach({ conversation: closing, cwd: closingRepo })).close()
      await registering.close()
      const owner = runChild(`
        import { writeFileSync } from 'node:fs'
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(root)} })
        const conversation = ${JSON.stringify(closing)}
        for (let cycle = 0; cycle < 150; cycle += 1) {
          const attachment = await lifecycle.attach({ conversation, cwd: ${JSON.stringify(closingRepo)} })
          await attachment.authorize({ kind: 'write' })
          await attachment.close()
        }
        await lifecycle.close()
        writeFileSync(${JSON.stringify(closingDone)}, '')
      `)
      const inspector = () =>
        runChild(`
          import { existsSync } from 'node:fs'
          import { openLifecycle } from ${JSON.stringify(moduleUrl)}
          const lifecycle = await openLifecycle({ root: ${JSON.stringify(root)} })
          const abandoned = []
          let inspections = 0
          while (!existsSync(${JSON.stringify(closingDone)})) {
            for (const view of await lifecycle.inspect({ cwd: ${JSON.stringify(closingRepo)} }))
              if (view.reason.includes('of ended sessions may still be running')) abandoned.push(view.reason)
            inspections += 1
          }
          await lifecycle.close()
          console.log(JSON.stringify({ abandoned: abandoned.slice(0, 3), inspections }))
        `)
      const [, ...inspected] = await Promise.all([owner, inspector(), inspector()])
      for (const output of inspected) {
        const result = JSON.parse(output) as {
          readonly abandoned: readonly string[]
          readonly inspections: number
        }
        assert.deepEqual(result.abandoned, [], 'no settled use was reported as abandoned')
        assert.ok(result.inspections > 0, 'the inspector raced the closing conversation')
      }
    }
  )

  await claim(
    'a second handoff of a switch already under way, as a quit would send, is refused for review instead of recording the switch as cancelled, and the switch still completes',
    async () => {
      const switchingRepo = join(sandbox, 'double-handoff-repo')
      initRepository(switchingRepo, 'tracked.txt', 'double handoff fixture\n')
      const switching = await openLifecycle({ root })
      const holder = await switching.attach({
        conversation: conversation('double-handoff-holder'),
        cwd: switchingRepo,
      })
      assert.equal((await holder.authorize({ kind: 'write' })).kind, 'ready')
      const mover = await switching.attach({
        conversation: conversation('double-handoff-mover'),
        cwd: switchingRepo,
      })
      const admission = await mover.authorize({ kind: 'write' })
      if (admission.kind !== 'handoff') throw new Error('The contended writer was not isolated')
      const { handoff } = admission
      const stage = async () =>
        (await switching.inspect({ cwd: switchingRepo }))
          .flatMap(view => view.pending)
          .find(item => item.id === handoff.operationId)?.stage
      const hostReached = deferred<void>()
      const switchFinished = deferred<'confirmed'>()
      const firstSwitch = mover.handoff(handoff, () => {
        hostReached.resolve()
        return switchFinished.promise
      })
      await hostReached.promise
      await expectWorkspaceError(
        mover.handoff(handoff, async () => 'cancelled'),
        'review-required'
      )
      assert.equal(await stage(), 'started', 'the switch is still recorded as started')
      switchFinished.resolve('confirmed')
      await firstSwitch
      assert.equal(mover.binding.workspaceId, handoff.target.workspaceId)
      assert.equal(await stage(), undefined, 'the confirmed switch is no longer pending')
      await mover.close()
      await holder.close()
      await switching.close()
    }
  )

  await claim(
    'a non-canonical store layout is refused with the discard steps, never migrated, and stays byte-identical',
    async () => {
      const invalidRoot = join(sandbox, 'non-canonical-authority')
      const invalidRepo = join(sandbox, 'non-canonical-repo')
      initRepository(invalidRepo, 'tracked.txt', 'non-canonical schema fixture\n')
      const creating = await openLifecycle({ root: invalidRoot })
      const owner = await creating.attach({
        conversation: conversation('non-canonical-schema'),
        cwd: invalidRepo,
      })
      await owner.close()
      await creating.close()
      const catalog = join(invalidRoot, 'catalog.sqlite')
      const altered = new DatabaseSync(catalog)
      altered.exec('CREATE TABLE unexpected(value TEXT NOT NULL) STRICT')
      altered.close()
      const before = readFileSync(catalog)
      const refused = openLifecycle({ root: invalidRoot }).then(async reopened => {
        try {
          return await reopened.inspect({ cwd: invalidRepo })
        } finally {
          await reopened.close()
        }
      })
      await assert.rejects(
        refused,
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'unavailable' &&
          error.message.includes('wrong schema') &&
          error.message.includes('Quit all dev sessions')
      )
      assert.deepEqual(readFileSync(catalog), before)
    }
  )

  for (const kind of ['catalog', 'shard'] as const) {
    await claim(`unknown ${kind} metadata is refused without changing its bytes`, async () => {
      const invalidRoot = join(sandbox, `unknown-${kind}-authority`)
      const invalidRepo = join(sandbox, `unknown-${kind}-repo`)
      initRepository(invalidRepo, 'tracked.txt', 'unknown metadata fixture\n')
      const creating = await openLifecycle({ root: invalidRoot })
      const owner = await creating.attach({
        conversation: conversation(`unknown-${kind}`),
        cwd: invalidRepo,
      })
      const { repositoryId } = ready(await owner.authorize({ kind: 'read' }))
      await owner.close()
      await creating.close()
      const path =
        kind === 'catalog'
          ? join(invalidRoot, 'catalog.sqlite')
          : join(invalidRoot, 'repos', repositoryId, 'records.sqlite')
      const altered = new DatabaseSync(path)
      altered.prepare(`INSERT INTO ${kind}_meta(key, value) VALUES(?, ?)`).run('unknown_key', '1')
      altered.close()
      const before = readFileSync(path)
      const refused = openLifecycle({ root: invalidRoot }).then(async reopened => {
        try {
          return await reopened.inspect({ cwd: invalidRepo })
        } finally {
          await reopened.close()
        }
      })
      await expectWorkspaceError(refused, 'review-required')
      assert.deepEqual(readFileSync(path), before)
    })
  }

  await claim(
    'a retained authority detects external catalog, repository cache and shard commits via PRAGMA data_version and revalidates',
    async () => {
      for (const target of ['catalog-meta', 'catalog-repo', 'shard-meta'] as const) {
        const dvRoot = join(sandbox, `dv-${target}-authority`)
        const dvRepo = join(sandbox, `dv-${target}-repo`)
        initRepository(dvRepo, 'tracked.txt', `dv ${target} fixture\n`)
        const live = await openLifecycle({ root: dvRoot })
        const attachment = await live.attach({
          conversation: conversation(`dv-${target}`),
          cwd: dvRepo,
        })
        try {
          const { repositoryId } = ready(await attachment.authorize({ kind: 'read' }))
          assert.equal((await live.inspect({ cwd: dvRepo })).length, 1)
          const dbPath =
            target === 'shard-meta'
              ? join(dvRoot, 'repos', repositoryId, 'records.sqlite')
              : join(dvRoot, 'catalog.sqlite')
          const external = new DatabaseSync(dbPath)
          if (target === 'catalog-meta')
            external
              .prepare('INSERT INTO catalog_meta(key, value) VALUES(?, ?)')
              .run('external_unknown', '1')
          else if (target === 'catalog-repo')
            external
              .prepare('UPDATE repositories SET common_path = ? WHERE id = ?')
              .run(join(sandbox, 'moved-externally'), repositoryId)
          else
            external
              .prepare('INSERT INTO shard_meta(key, value) VALUES(?, ?)')
              .run('external_unknown', '1')
          external.close()
          await expectWorkspaceError(
            target === 'catalog-repo'
              ? attachment.authorize({ kind: 'read' })
              : live.inspect({ cwd: dvRepo }),
            'review-required'
          )
        } finally {
          await attachment.close().catch(() => undefined)
          await live.close()
        }
      }
    }
  )

  await claim(
    'missing or superseded catalog lookup rows recover by scanning shards and backfilling the catalog index',
    async () => {
      const lagRoot = join(sandbox, 'catalog-lag-authority')
      const lagRepo = join(sandbox, 'catalog-lag-repo')
      const otherRepo = join(sandbox, 'catalog-lag-other-repo')
      initRepository(lagRepo, 'tracked.txt', 'catalog lag fixture\n')
      initRepository(otherRepo, 'other.txt', 'catalog lag other fixture\n')
      const session = conversation('catalog-lag')
      const otherSession = conversation('catalog-lag-other')
      const initial = await openLifecycle({ root: lagRoot })
      const attached = await initial.attach({ conversation: session, cwd: lagRepo })
      const grant = ready(await attached.authorize({ kind: 'write' }))
      assert.ok(grant.taskId !== undefined)
      const otherAttached = await initial.attach({ conversation: otherSession, cwd: otherRepo })
      const otherGrant = ready(await otherAttached.authorize({ kind: 'read' }))
      await otherAttached.close()
      await attached.close()
      await initial.close()

      const catalog = new DatabaseSync(join(lagRoot, 'catalog.sqlite'))
      const initialBindingRow = catalog
        .prepare('SELECT conversation_key FROM binding_repos WHERE repository_id = ?')
        .get(grant.repositoryId) as { conversation_key: string } | undefined
      assert.ok(initialBindingRow !== undefined)
      const bindingKey = initialBindingRow.conversation_key
      catalog.exec(
        'DELETE FROM binding_repos; DELETE FROM workspace_repos; DELETE FROM task_repos;'
      )
      catalog.close()

      const second = await openLifecycle({ root: lagRoot })
      const locker = new DatabaseSync(join(lagRoot, 'catalog.sqlite'))
      try {
        locker.exec('BEGIN IMMEDIATE')
        try {
          const underBusy = await second.attach({ conversation: session, cwd: lagRepo })
          assert.equal(underBusy.binding.workspaceId, grant.workspaceId)
          assert.equal(underBusy.binding.taskId, grant.taskId)
          await underBusy.close()
        } finally {
          locker.exec('ROLLBACK')
          locker.close()
        }

        const resumed = await second.attach({ conversation: session, cwd: lagRepo })
        assert.equal(resumed.binding.workspaceId, grant.workspaceId)
        assert.equal(resumed.binding.taskId, grant.taskId)
        await resumed.close()

        const views = await second.inspect({ taskId: grant.taskId })
        assert.equal(views.length, 1)
        assert.equal(views[0]?.workspaceId, grant.workspaceId)

        const verify = new DatabaseSync(join(lagRoot, 'catalog.sqlite'))
        try {
          const indexedBinding = verify
            .prepare('SELECT repository_id FROM binding_repos WHERE conversation_key = ?')
            .get(bindingKey) as { repository_id: string } | undefined
          assert.equal(indexedBinding?.repository_id, grant.repositoryId)

          verify
            .prepare(
              'INSERT OR REPLACE INTO binding_repos(conversation_key, repository_id) VALUES(?, ?)'
            )
            .run(bindingKey, otherGrant.repositoryId)
        } finally {
          verify.close()
        }

        const recovered = await second.attach({ conversation: session, cwd: lagRepo })
        assert.equal(recovered.binding.workspaceId, grant.workspaceId)
        assert.equal(recovered.binding.taskId, grant.taskId)
        await recovered.close()

        const released = await second.release(grant.taskId)
        assert.equal(released.length, 1)
        assert.equal(released[0]?.outcome, 'released')

        const rechecked = new DatabaseSync(join(lagRoot, 'catalog.sqlite'))
        try {
          const updatedBinding = rechecked
            .prepare('SELECT repository_id FROM binding_repos WHERE conversation_key = ?')
            .get(bindingKey) as { repository_id: string } | undefined
          assert.equal(updatedBinding?.repository_id, grant.repositoryId)
          const indexedTask = rechecked
            .prepare('SELECT repository_id FROM task_repos WHERE task_id = ?')
            .get(grant.taskId) as { repository_id: string } | undefined
          assert.equal(indexedTask?.repository_id, grant.repositoryId)
        } finally {
          rechecked.close()
        }
      } finally {
        await second.close()
      }
    }
  )

  await claim(
    'cached kqueue-watched authority connections detect sidecar chmod, protocol.lock chmod, shard chmod and close during withHandles',
    async () => {
      const watchRoot = join(sandbox, 'kqueue-tamper-authority')
      const authority = new WorkspaceAuthority(watchRoot)
      try {
        const ns = authority.initialize()
        assert.equal(authority.existingNamespaceId(), ns)
        const walPath = `${authority.paths.catalog}-wal`
        assert.ok(existsSync(walPath), 'catalog WAL sidecar exists after initialization')
        chmodSync(walPath, 0o644)
        assert.throws(
          () => authority.existingNamespaceId(),
          error =>
            error instanceof WorkspaceError && /Unsafe SQLite companion file:/.test(error.message)
        )
        if (existsSync(walPath)) chmodSync(walPath, 0o600)
        assert.equal(authority.existingNamespaceId(), ns)
        chmodSync(authority.paths.protocol, 0o644)
        assert.throws(
          () => authority.existingNamespaceId(),
          error =>
            error instanceof WorkspaceError &&
            /Dev storage file is not private to this account:/.test(error.message)
        )
        chmodSync(authority.paths.protocol, 0o600)
        assert.equal(authority.existingNamespaceId(), ns)
        const repoId = authority.registerRepository(canonicalGitWorkspace(repo))
        authority.inShard(repoId, () => undefined)
        const shardPath = authority.shardPath(repoId)
        chmodSync(shardPath, 0o644)
        assert.throws(
          () => authority.inShard(repoId, () => undefined),
          error =>
            error instanceof WorkspaceError &&
            /Dev storage file is not private to this account:/.test(error.message)
        )
        chmodSync(shardPath, 0o600)
        authority.inShard(repoId, () => undefined)
        authority.withHandles(() => {
          authority.close()
        })
        assert.throws(
          () => authority.existingNamespaceId(),
          error =>
            error instanceof WorkspaceError && /Dev checkout service is closed/.test(error.message)
        )
      } finally {
        authority.close()
      }
    }
  )

  await claim(
    'incomplete or missing authority storage ID names missing files and direct reset commands during initialize and inspectExisting',
    async () => {
      const cases = [
        {
          name: "incomplete it's protocol",
          missing: ['protocol.lock'],
          summary: '(protocol.lock is missing)',
          reset: `Run: rm -rf -- '${sandbox}/incomplete it'\\''s protocol'`,
        },
        {
          name: 'incomplete-catalog',
          missing: ['catalog.sqlite'],
          summary: '(catalog.sqlite is missing)',
          reset: `Run: rm -rf -- '${sandbox}/incomplete-catalog'`,
        },
        {
          name: 'incomplete-both',
          missing: ['protocol.lock', 'catalog.sqlite'],
          summary: '(protocol.lock and catalog.sqlite are missing)',
          reset: `Run: rm -rf -- '${sandbox}/incomplete-both'`,
        },
      ] as const
      for (const scenario of cases) {
        const incompleteRoot = join(sandbox, scenario.name)
        const setupAuthority = new WorkspaceAuthority(incompleteRoot)
        try {
          setupAuthority.initialize()
          if (scenario.missing.length === 2)
            writeFileSync(join(setupAuthority.paths.repos, 'orphan'), 'data\n')
        } finally {
          setupAuthority.close()
        }
        for (const file of scenario.missing) rmSync(join(incompleteRoot, file))
        const expected = (error: unknown): boolean =>
          error instanceof WorkspaceError &&
          error.outcome === 'review-required' &&
          error.message.includes(`${scenario.summary}: ${incompleteRoot}`) &&
          error.message.includes(scenario.reset) &&
          error.message.includes('Run: git worktree prune')
        const inspector = new WorkspaceAuthority(incompleteRoot)
        try {
          assert.throws(() => inspector.inspectExisting(), expected)
          assert.throws(() => inspector.initialize(), expected)
        } finally {
          inspector.close()
        }
      }
    }
  )

  console.log(
    JSON.stringify(
      { result: 'passed', checks: passed, authorityRoot: root, fixtureRepository: repo },
      null,
      2
    )
  )
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}
