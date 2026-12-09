import { execFile } from 'node:child_process'
import { constants, realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import * as NodeChildProcessSpawner from '@effect/platform-node/NodeChildProcessSpawner'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import { commandRunner, type RunCommand } from '../core/command.ts'
import { errorText } from '../core/error-text.ts'
import { resumeCandidates, checkoutInspectionFailedText } from './command.ts'
import { authorityPaths, taskArtifactsPath } from './authority-root.ts'
import type {
  IsolateTarget,
  PublicationReference,
  PublicationRoot,
  WorkspaceView,
} from './domain.ts'
import { SWITCH_REQUESTED, switchNotRequested } from './model-text.ts'
import { agentNextText } from './labels.ts'
import { GIT_TIMEOUT_MS, gitArguments, gitEnvironment } from './git-env.ts'
import { readDirectHeadCommit } from './git-metadata.ts'
import { gitExecutable } from './git.ts'
import {
  hasErrorCode,
  isWithin,
  newId,
  privateDirectory,
  sensitiveName,
  sha256Hex,
} from './platform.ts'
import {
  PublicationDestinations,
  WorkspaceToolError,
  WorkspaceToolInputSchema,
  type WorkspaceToolInput,
  type WorkspaceToolOptions,
} from './tool.ts'

const decodeInput = Schema.decodeUnknownEffect(WorkspaceToolInputSchema)
const refuse = (message: string) => new WorkspaceToolError({ message })

const BodyPayload = Schema.Struct({
  body: Schema.NullOr(Schema.String),
  html_url: Schema.String,
  issue_url: Schema.optional(Schema.String),
})
const decodeBody = Schema.decodeUnknownResult(Schema.fromJsonString(BodyPayload))
const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024

const readDestinationBodyWith = (
  run: RunCommand,
  repository: string,
  number: number,
  commentId: number | undefined
) =>
  Effect.suspend(() =>
    run(
      'gh',
      [
        'api',
        commentId === undefined
          ? `repos/${repository}/issues/${number}`
          : `repos/${repository}/issues/comments/${commentId}`,
      ],
      {
        timeout: 30_000,
        maxOutputLength: 16 * 1024 * 1024,
        env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      }
    )
  ).pipe(
    Effect.mapError(error =>
      refuse(`Could not read the issue, PR or comment: ${errorText(error)}`)
    ),
    Effect.flatMap(({ stdout }) => {
      const payload = decodeBody(stdout)
      if (!Result.isSuccess(payload))
        return Effect.fail(refuse(`Unexpected GitHub response: ${errorText(payload.failure)}`))
      if (
        commentId !== undefined &&
        payload.success.issue_url !== undefined &&
        !payload.success.issue_url.endsWith(`/issues/${number}`) &&
        !payload.success.issue_url.endsWith(`/pulls/${number}`)
      )
        return Effect.fail(
          refuse(`Comment ${commentId} does not belong to ${repository}#${number}`)
        )
      return Effect.succeed({ body: payload.success.body ?? '', url: payload.success.html_url })
    })
  )

const destinationSpawnerLayer = NodeChildProcessSpawner.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
)

export const readDestinationBody = (
  repository: string,
  number: number,
  commentId: number | undefined
): Effect.Effect<{ readonly body: string; readonly url: string }, WorkspaceToolError> =>
  commandRunner.pipe(
    Effect.flatMap(run => readDestinationBodyWith(run, repository, number, commentId)),
    Effect.provide(destinationSpawnerLayer)
  )

export const readAttachment = (url: string) =>
  Effect.tryPromise({
    try: async signal => {
      const response = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`)
      const lengthHeader = response.headers.get('content-length')
      const expected = lengthHeader === null ? undefined : Number(lengthHeader)
      if (expected !== undefined && Number.isFinite(expected) && expected > MAX_ATTACHMENT_BYTES)
        throw new Error(`Image exceeds ${MAX_ATTACHMENT_BYTES} bytes: ${url}`)
      if (response.body === null) return new Uint8Array(0)
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        for (;;) {
          const next = await reader.read()
          if (next.done) break
          total += next.value.byteLength
          if (total > MAX_ATTACHMENT_BYTES)
            throw new Error(`Image exceeds ${MAX_ATTACHMENT_BYTES} bytes: ${url}`)
          chunks.push(next.value)
        }
      } finally {
        reader.releaseLock()
      }
      const combined = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        combined.set(chunk, offset)
        offset += chunk.byteLength
      }
      return combined
    },
    catch: cause => refuse(`Could not download ${url}: ${errorText(cause)}`),
  })

const readHead = (cwd: string): Effect.Effect<string, WorkspaceToolError> =>
  Effect.suspend(() => {
    const direct = readDirectHeadCommit(cwd)
    if (direct !== undefined) return Effect.succeed(direct)
    return Effect.callback<string, WorkspaceToolError>((resume, signal) => {
      execFile(
        gitExecutable(),
        gitArguments(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']),
        { cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, env: gitEnvironment(), signal },
        (error, stdout) => {
          if (error === null) resume(Effect.succeed(stdout.trim()))
          else if (error.code === 1) resume(Effect.succeed(''))
          else resume(Effect.fail(refuse(`Could not read checkout HEAD: ${errorText(error)}`)))
        }
      )
    })
  })

const ATTACHMENT_CONCURRENCY = 4

const ATTACHMENT_URL =
  /https:\/\/(?:github\.com\/(?:user-attachments\/assets|[^\s/]+\/[^\s/]+\/assets)\/[^\s)"'<>]+|user-images\.githubusercontent\.com\/[^\s)"'<>]+|private-user-images\.githubusercontent\.com\/[^\s)"'<>]+)/g

const containsWholeLines = (body: string, text: string): boolean => {
  const normalizedBody = body.replaceAll('\r\n', '\n')
  const normalizedText = text.replaceAll('\r\n', '\n').replace(/\n$/, '')
  if (normalizedText.trim().length === 0) return false
  let from = 0
  for (;;) {
    const at = normalizedBody.indexOf(normalizedText, from)
    if (at === -1) return false
    const before = at === 0 || normalizedBody[at - 1] === '\n'
    const end = at + normalizedText.length
    const after = end === normalizedBody.length || normalizedBody[end] === '\n'
    if (before && after) return true
    from = at + 1
  }
}

const viewText = (view: WorkspaceView): string =>
  `${view.workspaceId} at ${view.path} is ${view.outcome}: ${view.reason} ${agentNextText(view.nextAction)}`

const utf8Text = (bytes: Uint8Array): string | undefined => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

interface ToolReply {
  readonly value: object
  readonly model: object
  readonly terminate: boolean
}

const selectedArtifactUnreadableText = (path: string, cause: unknown): string =>
  `Selected artifact is unreadable: ${path} (${errorText(cause)})`

export const executeWorkspaceTool = async (
  options: WorkspaceToolOptions,
  input: unknown,
  signal: AbortSignal | undefined,
  context: ExtensionContext
) => {
  const resume = Effect.fnUntraced(function* (
    decoded: Extract<WorkspaceToolInput, { readonly action: 'resume' }>
  ) {
    const attachment = options.attachment()
    const views = yield* options.lifecycle
      .inspect({ taskId: decoded.taskId })
      .pipe(Effect.mapError(error => refuse(checkoutInspectionFailedText(error.message))))
    const declined = options.declinedSwitch(attachment)
    if (declined !== undefined) return yield* refuse(switchNotRequested(declined))
    const candidates = resumeCandidates(views, decoded.taskId)
    const candidate =
      decoded.workspaceId === undefined
        ? candidates.find(() => candidates.length === 1)
        : candidates.find(entry => entry.view.workspaceId === decoded.workspaceId)
    if (candidate === undefined) {
      const resumable = candidates.map(entry => viewText(entry.view)).join(' | ')
      if (candidates.length === 0)
        return yield* refuse(
          `Task ${decoded.taskId} has no checkout you can resume: ${views.map(viewText).join(' | ') || 'no saved checkouts'}`
        )
      if (decoded.workspaceId === undefined)
        return yield* refuse(
          `Task ${decoded.taskId} has several paused checkouts; pass one workspaceId: ${resumable}`
        )
      const selected = views.filter(view => view.workspaceId === decoded.workspaceId).map(viewText)
      return yield* refuse(
        `Checkout ${decoded.workspaceId} is not resumable for task ${decoded.taskId}: ${selected.join(' | ') || 'checkout not found'}. Resumable: ${resumable}`
      )
    }
    const { binding } = attachment
    if (candidate.view.workspaceId === binding.workspaceId && binding.taskId === decoded.taskId) {
      const value = {
        resumed: 'already-here',
        taskId: decoded.taskId,
        workspaceId: binding.workspaceId,
      }
      return { value, model: value, terminate: false }
    }
    const handoff = yield* attachment
      .select(candidate.selection)
      .pipe(Effect.mapError(error => refuse(`Could not switch checkouts: ${error.message}`)))
    const request = options.requestSwitch(handoff, 'tool-resume', attachment, context)
    if (request !== 'requested') return yield* refuse(switchNotRequested(request))
    const value = {
      resumed: 'requested',
      taskId: decoded.taskId,
      workspaceId: candidate.view.workspaceId,
      path: candidate.view.path,
    }
    return {
      value,
      model: {
        ...value,
        note: `${SWITCH_REQUESTED} No other calls run meanwhile.`,
      },
      terminate: true,
    }
  })

  const isolate = Effect.fnUntraced(function* (
    decoded: Extract<WorkspaceToolInput, { readonly action: 'isolate' }>
  ) {
    const attachment = options.attachment()
    const declined = options.declinedSwitch(attachment)
    if (declined !== undefined) return yield* refuse(switchNotRequested(declined))
    const target: IsolateTarget = {
      ...(decoded.branch === undefined ? {} : { branch: decoded.branch }),
      ...(decoded.newBranch === undefined ? {} : { newBranch: decoded.newBranch }),
      ...(decoded.from === undefined ? {} : { from: decoded.from }),
    }
    const result = yield* attachment
      .isolate(Object.keys(target).length === 0 ? undefined : target)
      .pipe(Effect.mapError(error => refuse(`Could not isolate checkout: ${error.message}`)))
    if (result.kind === 'already-isolated') {
      const value = {
        isolated: 'already-isolated',
        path: result.path,
        ...(result.head === undefined ? {} : { head: result.head }),
      }
      return {
        value,
        model: {
          ...value,
          note: 'This conversation already uses its own isolated worktree; run git switch here directly if you need another branch.',
        },
        terminate: false,
      }
    }
    const request = options.requestSwitch(result.handoff, 'tool-isolate', attachment, context)
    if (request !== 'requested') return yield* refuse(switchNotRequested(request))
    const value = {
      isolated: 'requested',
      workspaceId: result.handoff.target.workspaceId,
      path: result.handoff.target.cwd,
      ...(result.handoff.head === undefined ? {} : { head: result.handoff.head }),
    }
    return {
      value,
      model: {
        ...value,
        note: `${SWITCH_REQUESTED} No other calls run meanwhile.`,
      },
      terminate: true,
    }
  })

  const artifacts = Effect.fnUntraced(function* () {
    const attachment = options.attachment()
    const admitted = yield* attachment
      .authorize({ kind: 'write', cwd: attachment.binding.cwd })
      .pipe(Effect.mapError(error => refuse(`No permission to write: ${error.message}`)))
    if (admitted.kind === 'handoff') {
      const request = options.requestSwitch(admitted.handoff, 'tool-artifacts', attachment, context)
      if (request !== 'requested')
        return yield* refuse(
          `No directory was created: ${admitted.handoff.reason}. ${switchNotRequested(request)}`
        )
      const value = { artifacts: 'switch-requested', reason: admitted.handoff.reason }
      return {
        value,
        model: {
          ...value,
          note: `${SWITCH_REQUESTED} Dev creates the task folder once the switch completes and reports its path there.`,
        },
        terminate: true,
      }
    }
    const { taskId } = admitted.grant
    if (taskId === undefined) return yield* refuse('Dev could not find a task for this write')
    const paths = authorityPaths(options.lifecycle.root)
    const path = taskArtifactsPath(paths, taskId)
    yield* Effect.try({
      try: () => {
        privateDirectory(paths.artifacts, true)
        privateDirectory(path, true)
      },
      catch: cause => refuse(`Could not create the task folder: ${errorText(cause)}`),
    })
    return {
      value: { artifacts: 'ready', taskId, path },
      model: { artifacts: 'ready', path },
      terminate: false,
    }
  })

  const setTarget = Effect.fnUntraced(function* (
    decoded: Extract<WorkspaceToolInput, { readonly action: 'set-target' }>
  ) {
    const { binding } = options.attachment()
    const taskId = decoded.taskId ?? binding.taskId
    if (taskId === undefined)
      return yield* refuse(
        'This conversation gets a task when dev first allows a write. Pass taskId to select another task.'
      )
    yield* options.lifecycle
      .recordTarget({ taskId, target: decoded.target })
      .pipe(
        Effect.mapError(error => refuse(`Could not save the destination branch: ${error.message}`))
      )
    const value = { recorded: 'target', taskId, target: decoded.target }
    return { value, model: value, terminate: false }
  })

  const recordPublication = Effect.fnUntraced(function* (
    decoded: Extract<WorkspaceToolInput, { readonly action: 'record-publication' }>
  ) {
    const { binding } = options.attachment()
    const taskId = decoded.taskId ?? binding.taskId
    if (taskId === undefined)
      return yield* refuse(
        'This conversation gets a task when dev first allows a write. Pass taskId to select another task.'
      )
    const views = yield* options.lifecycle
      .inspect({ taskId })
      .pipe(Effect.mapError(error => refuse(checkoutInspectionFailedText(error.message))))
    const view = views.find(item => item.workspaceId === binding.workspaceId)
    if (view === undefined)
      return yield* refuse(
        `Checkout ${binding.workspaceId} is not held for task ${taskId}. Use a checkout of that task.`
      )
    let root: PublicationRoot = 'workspace'
    let relativePath = decoded.path
    let absolute = join(view.path, decoded.path)
    if (isAbsolute(decoded.path)) {
      const artifactsDirectory = taskArtifactsPath(authorityPaths(options.lifecycle.root), taskId)
      absolute = resolve(decoded.path)
      if (absolute === artifactsDirectory || !isWithin(artifactsDirectory, absolute))
        return yield* refuse(
          `An absolute path must name a file inside the task folder ${artifactsDirectory}: ${decoded.path}`
        )
      const canonical = yield* Effect.try({
        try: () => realpathSync.native(absolute),
        catch: cause => refuse(selectedArtifactUnreadableText(decoded.path, cause)),
      })
      if (canonical !== absolute)
        return yield* refuse(
          `Selected artifact must be reached without links inside the task folder: ${decoded.path}`
        )
      root = 'artifacts'
      relativePath = relative(artifactsDirectory, absolute)
    } else {
      const canonicalRoot = yield* Effect.try({
        try: () => realpathSync.native(view.path),
        catch: cause => refuse(selectedArtifactUnreadableText(decoded.path, cause)),
      })
      const canonical = yield* Effect.try({
        try: () => realpathSync.native(absolute),
        catch: cause => refuse(selectedArtifactUnreadableText(decoded.path, cause)),
      })
      if (canonical === canonicalRoot || !isWithin(canonicalRoot, canonical))
        return yield* refuse(
          `Selected artifact must be reached without links outside the checkout: ${decoded.path}`
        )
    }
    if (sensitiveName(relativePath))
      return yield* refuse(
        `File name looks sensitive; dev won't mark it safe to delete: ${decoded.path}`
      )
    const bytes = yield* Effect.tryPromise({
      try: async abortSignal => {
        const handle = await open(
          absolute,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        )
        try {
          const info = await handle.stat()
          if (!info.isFile() || info.nlink !== 1)
            throw refuse(`Selected artifact must be a regular file without links: ${decoded.path}`)
          if (info.size > MAX_ATTACHMENT_BYTES)
            throw refuse(
              `Selected artifact is larger than the ${MAX_ATTACHMENT_BYTES} byte limit: ${decoded.path}`
            )
          const chunks: Buffer[] = []
          let total = 0
          const chunk = Buffer.allocUnsafe(64 * 1024)
          for (;;) {
            if (abortSignal.aborted) throw refuse('The tool call was cancelled')
            const remaining = MAX_ATTACHMENT_BYTES + 1 - total
            const toRead = Math.min(chunk.byteLength, remaining)
            const { bytesRead } = await handle.read(chunk, 0, toRead, total)
            if (bytesRead === 0) break
            total += bytesRead
            if (total > MAX_ATTACHMENT_BYTES)
              throw refuse(
                `Selected artifact is larger than the ${MAX_ATTACHMENT_BYTES} byte limit: ${decoded.path}`
              )
            chunks.push(Buffer.from(chunk.subarray(0, bytesRead)))
          }
          return Buffer.concat(chunks, total)
        } finally {
          try {
            await handle.close()
          } catch {}
        }
      },
      catch: cause => {
        if (cause instanceof WorkspaceToolError) return cause
        if (hasErrorCode(cause, 'ELOOP'))
          return refuse(`Selected artifact must be a regular file without links: ${decoded.path}`)
        return refuse(`Selected artifact could not be read: ${errorText(cause)}`)
      },
    })
    const digest = sha256Hex(bytes)
    const destinations = yield* PublicationDestinations
    const [destination, headExit] = yield* Effect.all(
      [
        destinations.body(
          decoded.destination.repository,
          decoded.destination.number,
          decoded.destination.commentId
        ),
        Effect.exit(readHead(view.path)),
      ],
      { concurrency: 2 }
    )
    const text = utf8Text(bytes)
    let readBack: PublicationReference['destination']['readBack'] | undefined
    if (text !== undefined && containsWholeLines(destination.body, text)) readBack = 'text-in-body'
    else {
      const urls = [...new Set(destination.body.match(ATTACHMENT_URL) ?? [])]
      const [firstUrl] = urls
      if (firstUrl !== undefined) {
        const match = (url: string) =>
          destinations.attachment(url).pipe(
            Effect.mapError(() => 'no-match' as const),
            Effect.flatMap(fetched =>
              sha256Hex(fetched) === digest
                ? Effect.succeed('attachment-sha256' as const)
                : Effect.fail('no-match' as const)
            )
          )
        if (urls.length === 1) {
          readBack = yield* match(firstUrl).pipe(Effect.orElseSucceed(() => undefined))
        } else {
          const permits = yield* Semaphore.make(ATTACHMENT_CONCURRENCY)
          readBack = yield* Effect.raceAll(
            urls.map(url => permits.withPermits(1)(match(url)))
          ).pipe(Effect.orElseSucceed(() => undefined))
        }
      }
    }
    if (readBack === undefined)
      return yield* refuse(
        `${destination.url} lacks the complete text or exact uploaded file for ${decoded.path} (${bytes.byteLength} bytes, SHA-256 ${digest.slice(0, 12)}). Publish the file there first; dev uploads nothing.`
      )
    const head = yield* headExit
    const reference: PublicationReference = {
      id: newId(),
      taskId,
      workspaceId: binding.workspaceId,
      ...(head.length === 0 ? {} : { commit: head }),
      root,
      relativePath,
      byteLength: bytes.byteLength,
      sha256: digest,
      destination: {
        repository: decoded.destination.repository,
        number: decoded.destination.number,
        ...(decoded.destination.commentId === undefined
          ? {}
          : { commentId: decoded.destination.commentId }),
        readBack,
        url: destination.url,
      },
      verifiedAt: yield* Clock.currentTimeMillis,
    }
    yield* options.lifecycle
      .recordPublication({ reference })
      .pipe(Effect.mapError(error => refuse(`Could not save publication proof: ${error.message}`)))
    return {
      value: { recorded: 'publication', reference },
      model: {
        recorded: 'publication',
        root: root === 'workspace' ? 'checkout' : root,
        path: relativePath,
        byteLength: bytes.byteLength,
        readBack,
        url: destination.url,
      },
      terminate: false,
    }
  })

  const run: Effect.Effect<ToolReply, WorkspaceToolError, PublicationDestinations> = decodeInput(
    input,
    { onExcessProperty: 'error' }
  ).pipe(
    Effect.mapError(cause => refuse(cause.message)),
    Effect.flatMap(
      (decoded): Effect.Effect<ToolReply, WorkspaceToolError, PublicationDestinations> => {
        switch (decoded.action) {
          case 'resume':
            return resume(decoded)
          case 'isolate':
            return isolate(decoded)
          case 'set-target':
            return setTarget(decoded)
          case 'record-publication':
            return recordPublication(decoded)
          case 'artifacts':
            return artifacts()
        }
      }
    )
  )
  const outcome = await options.runPromise(
    Effect.exit(
      signal === undefined
        ? run
        : Effect.raceFirst(
            run,
            Effect.callback<never, WorkspaceToolError>(resumeEffect => {
              const onAbort = () => resumeEffect(Effect.fail(refuse('The tool call was cancelled')))
              if (signal.aborted) {
                onAbort()
                return Effect.void
              }
              signal.addEventListener('abort', onAbort, { once: true })
              return Effect.sync(() => signal.removeEventListener('abort', onAbort))
            })
          )
    )
  )
  if (Exit.isSuccess(outcome))
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(outcome.value.model) }],
      details: outcome.value.value,
      ...(outcome.value.terminate ? { terminate: true } : {}),
    }

  throw new Error(errorText(Cause.squash(outcome.cause)))
}
