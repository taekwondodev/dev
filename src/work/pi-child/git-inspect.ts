import { isAbsolute } from 'node:path'

import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type * as Pi from '@earendil-works/pi-coding-agent'

import {
  ChildError,
  errorMessage,
  fail,
  makeChildProcessTracker,
  MAX_GIT_OUTPUT,
  toChildError,
  type ChildLogSink,
  type ChildProcessTracker,
  type GitResult,
} from './process-tracker.ts'

const REVIEW_OPERATIONS = ['status', 'diff', 'staged-diff', 'log', 'show', 'files'] as const

const optionalText = (description: string) =>
  Schema.optionalKey(Schema.String.annotate({ description }))

const GitInspectInput = Schema.Struct({
  operation: Schema.Literals(REVIEW_OPERATIONS).annotate({
    description:
      'status; diff: unstaged, or working tree against ref; staged-diff; log; show: commit, or file as ref:path; files: tracked.',
  }),
  path: optionalText('Limit to this repository-relative path.'),
  ref: optionalText(
    'Commit, branch or range like main..HEAD. Required for show; else diff base or log start.'
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })).annotate({
      description: 'Log entries, default 20.',
    })
  ),
})
const gitInspectParameters = Schema.toJsonSchemaDocument(GitInspectInput, {
  onExcessProperty: 'error',
}).schema
const decodeGitInspectInput = Schema.decodeUnknownResult(GitInspectInput)

const FILES_INSTEAD_OF_PATCH = `The patch is larger than ${MAX_GIT_OUTPUT / 1024} KB. Its changed files follow as added lines, removed lines and path. Pass path to read one file's patch.`
const CHANGED_FILE = /^(?:\d+|-)\t(?:\d+|-)\t/
const GIT_OUTPUT_CUT = `\n\n[git output truncated at ${MAX_GIT_OUTPUT} bytes]`
const CHANGED_FILES = ['--numstat', '-z', '--no-renames'] as const

interface GitRequest {
  readonly args: readonly string[]
  readonly changedFiles?: readonly string[]
}

function truncateGitOutput(text: string, rawTruncated = false): string {
  const bytes = Buffer.from(text, 'utf8')
  if (!rawTruncated && bytes.length <= MAX_GIT_OUTPUT) return text
  return `${bytes.subarray(0, MAX_GIT_OUTPUT).toString('utf8')}${GIT_OUTPUT_CUT}`
}

function wholeLines(lines: readonly string[], cut: boolean): string {
  let bytes = -1
  const kept = lines.filter(line => {
    bytes += Buffer.byteLength(line) + 1
    return bytes <= MAX_GIT_OUTPUT
  })
  return `${kept.join('\n')}${cut || kept.length < lines.length ? GIT_OUTPUT_CUT : ''}`
}

const runGit = (
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
  logs?: ChildLogSink,
  processes?: ChildProcessTracker
): Effect.Effect<GitResult> =>
  (processes ?? makeChildProcessTracker()).runGit(cwd, args, signal, logs)

function validateRelativePath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  if (path.length === 0 || path.includes('\0') || isAbsolute(path))
    fail('git_inspect path must be a non-empty relative path')
  if (path.split(/[\\/]/).includes('..')) fail('git_inspect path may not contain parent traversal')
  return path
}

function validateGitRef(ref: string): string {
  if (
    ref.length === 0 ||
    ref.startsWith('-') ||
    ref.includes('\0') ||
    /[\s\\]/.test(ref) ||
    !/^[A-Za-z0-9][A-Za-z0-9._/@~^:-]*$/.test(ref)
  )
    fail('git_inspect ref is not a safe Git reference')
  return ref
}

function gitRequest(input: unknown): GitRequest {
  const decoded = decodeGitInspectInput(input, { onExcessProperty: 'error', errors: 'all' })
  if (decoded._tag === 'Failure')
    fail(`git_inspect parameters are invalid: ${decoded.failure.message}`)
  const params = decoded.success
  const path = validateRelativePath(params.path)
  const paths = ['--', ...(path ? [path] : [])]
  const from = () => (params.ref === undefined ? [] : [validateGitRef(params.ref)])
  switch (params.operation) {
    case 'status':
      return { args: ['status', '--short', '--branch'] }
    case 'diff': {
      const diff = ['diff', '--no-ext-diff', '--no-textconv']
      const selection = [...from(), ...paths]
      return {
        args: [...diff, ...selection],
        changedFiles: [...diff, ...CHANGED_FILES, ...selection],
      }
    }
    case 'staged-diff': {
      const diff = ['diff', '--cached', '--no-ext-diff', '--no-textconv']
      return { args: [...diff, ...paths], changedFiles: [...diff, ...CHANGED_FILES, ...paths] }
    }
    case 'log':
      return {
        args: [
          'log',
          '--oneline',
          '--decorate',
          `--max-count=${params.limit ?? 20}`,
          ...from(),
          ...paths,
        ],
      }
    case 'show': {
      if (params.ref === undefined) fail('git_inspect show needs ref')
      const show = ['show', '--no-ext-diff', '--no-textconv', '--oneline']
      const selection = [validateGitRef(params.ref), ...paths]
      return {
        args: [...show, ...selection],
        ...(params.ref.includes(':')
          ? {}
          : { changedFiles: [...show, ...CHANGED_FILES, ...selection] }),
      }
    }
    case 'files':
      return { args: ['ls-files', ...paths] }
  }
}

function toolResult(text: string): Pi.AgentToolResult<undefined> {
  return {
    content: [{ type: 'text', text }],
    details: undefined,
  }
}

export function createReviewGitTool(
  cwd: string,
  logs?: ChildLogSink,
  processes?: ChildProcessTracker
): Pi.ToolDefinition {
  return {
    name: 'git_inspect',
    label: 'git_inspect',
    description:
      'Read Git state. Output past 64 KB is cut, or replaced by the changed files when a patch covers several; the agent that started you can read it in full.',
    promptSnippet: 'Read Git state',
    parameters: gitInspectParameters,
    async execute(_toolCallId, params, signal) {
      const isAborted = (): boolean => signal?.aborted === true
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const request = yield* Effect.try({ try: () => gitRequest(params), catch: toChildError })
          const gitResult = yield* runGit(cwd, request.args, signal, logs, processes).pipe(
            Effect.mapError(toChildError)
          )
          if (isAborted())
            return yield* new ChildError({
              message:
                gitResult.error === undefined
                  ? 'git_inspect was cancelled'
                  : errorMessage(gitResult.error),
            })
          if (
            gitResult.error === undefined &&
            gitResult.truncated &&
            request.changedFiles !== undefined
          ) {
            const listed = yield* runGit(cwd, request.changedFiles, signal, logs, processes)
            if (isAborted()) return yield* new ChildError({ message: 'git_inspect was cancelled' })
            const records = listed.stdout.split('\0').map(record => record.trimStart())
            const whole = (listed.truncated ? records.slice(0, -1) : records).filter(
              record => record !== ''
            )
            const files = new Set(
              whole.flatMap(record =>
                CHANGED_FILE.test(record) ? [record.replace(CHANGED_FILE, '')] : []
              )
            )
            if (listed.error === undefined && files.size > 1)
              return toolResult(wholeLines([FILES_INSTEAD_OF_PATCH, ...whole], listed.truncated))
          }
          const output =
            [
              gitResult.stdout,
              gitResult.stderr,
              gitResult.error ? errorMessage(gitResult.error) : undefined,
            ]
              .filter(Boolean)
              .join('\n')
              .trim() || '(no Git output)'
          if (gitResult.error !== undefined)
            return yield* new ChildError({
              message: truncateGitOutput(output, gitResult.truncated),
            })
          return toolResult(truncateGitOutput(output, gitResult.truncated))
        })
      )
      return result
    },
  }
}
