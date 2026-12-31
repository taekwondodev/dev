import { posix } from 'node:path'
import * as HashMap from 'effect/HashMap'
import * as Option from 'effect/Option'
import { codemodeReadRequests, NO_READ_REQUESTS, type ReadRequests } from './usage-codemode.ts'
import type { BashQuietOutcome, QuietClassification } from '../src/core/quiet.ts'
import type { ErrorOutcome, Outcome, Role } from './usage-export.ts'
import {
  type AttemptRecord,
  type Block,
  type Entry,
  type NestedCall,
  type SessionRecord,
  type ToolCall,
  type ToolInput,
  type Usage,
  walkBranches,
} from './usage-sessions.ts'

type ResultOutcome = Exclude<Outcome, 'unmatched'>
type RecognizedError = Exclude<ResultOutcome, 'returned' | 'unclassified'>

interface ErrorText {
  readonly outcome: RecognizedError
  readonly pattern: RegExp
  readonly tools?: readonly string[]
}

const BASH = ['bash']
const SEARCH = ['ls', 'find', 'grep']

const ERROR_TEXTS: readonly ErrorText[] = [
  { outcome: 'cancelled', pattern: /(?:^|\n\n)Command aborted$/, tools: BASH },
  {
    outcome: 'execution',
    pattern:
      /(?:^|\n\n)Command (?:exited with code -?\d+|timed out after \d+ seconds|terminated without an exit code)$/,
    tools: BASH,
  },
  {
    outcome: 'execution',
    pattern:
      /^(?:Working directory does not exist: |the shell did not start$|The shell exited before dev could identify it$|dev could not identify the new shell$)/,
    tools: BASH,
  },
  { outcome: 'invocation', pattern: /^Invalid timeout: /, tools: BASH },
  {
    outcome: 'blocked',
    pattern:
      /^Refused: this command (?:only waits while background work is pending|starts with a sleep of \S+ seconds or more)/,
    tools: BASH,
  },
  {
    outcome: 'blocked',
    pattern:
      /^(?:The checkout changed before start|The shell is stopping)\. The command did not run\.$|^Dev must switch checkouts first; the command did not run\.$|^this conversation is stopping its commands$/,
    tools: BASH,
  },
  { outcome: 'invocation', pattern: /^Offset \d+ is beyond end of file/, tools: ['read'] },
  { outcome: 'invocation', pattern: /^(?:ENOENT|EISDIR|ENOTDIR): /, tools: ['read'] },
  {
    outcome: 'invocation',
    pattern:
      /^(?:Edit tool input is invalid\.|Could not find (?:the exact text|edits\[\d+\]) in |Found \d+ occurrences of |(?:edits\[\d+\]\.)?oldText must not be empty in |No changes made to |edits\[\d+\] and edits\[\d+\] overlap in )|^Could not edit file: [\s\S]*Error code: ENOENT\.$/,
    tools: ['edit'],
  },
  { outcome: 'invocation', pattern: /^(?:Path not found|Not a directory): /, tools: SEARCH },
  {
    outcome: 'execution',
    pattern:
      /^(?:Cannot read directory: |Failed to run (?:fd|ripgrep): )|is not available and could not be downloaded$/,
    tools: SEARCH,
  },
  { outcome: 'invocation', pattern: /^[A-Za-z]+ is required$/, tools: ['work'] },
  {
    outcome: 'blocked',
    pattern:
      /^The working directory is outside this conversation's checkout: [\s\S]*\. Nothing ran\. /,
    tools: ['work'],
  },
  { outcome: 'invocation', pattern: /^Tool \S+ not found$/ },
  { outcome: 'invocation', pattern: /^Validation failed for tool "/ },
  {
    outcome: 'invocation',
    pattern: /^Tool call "[^"]*" was not executed: the response hit the output token limit/,
  },
  { outcome: 'cancelled', pattern: /^Operation aborted$/ },
  { outcome: 'blocked', pattern: /^Tool execution was blocked$/ },
  { outcome: 'blocked', pattern: /^Extension failed, blocking execution: / },
  {
    outcome: 'blocked',
    pattern:
      /^Checkout access is blocked because [^;]+; (?:the (?:tool|call) did not run|no background work started)\./,
  },
  {
    outcome: 'blocked',
    pattern:
      /^(?:No checkout switch was requested|No directory was created|Could not isolate checkout|Could not switch checkouts): /,
    tools: ['workspace'],
  },
  { outcome: 'blocked', pattern: /^The call did not run: / },
  {
    outcome: 'blocked',
    pattern: /^\S+ did not run\. Dev has not verified what this tool can do to project files\.$/,
  },
  {
    outcome: 'blocked',
    pattern:
      /^(?:This call needs \S+ access but got \S+|Permission was for [\s\S]*, not [\s\S]*)\. The call did not run, and checkout access stays blocked\. /,
  },
  { outcome: 'blocked', pattern: /^\S+ did not run: / },
  { outcome: 'blocked', pattern: /^This agent has read-only access$/ },
  {
    outcome: 'blocked',
    pattern:
      /^The question about the paused task in this checkout was dismissed, so the operation was not executed and nothing changed\./,
  },
  {
    outcome: 'blocked',
    pattern: /^Dev must switch checkouts first: [\s\S]*No work started/,
  },
]

type ResultEntry = Extract<Entry, { kind: 'result' }>
type RequestEntry = Extract<Entry, { kind: 'request' }>

const firstText = (blocks: readonly Block[]): string | undefined =>
  blocks[0]?.type === 'text' ? blocks[0].text : undefined

const textBytes = (blocks: readonly Block[]): number =>
  blocks.reduce(
    (total, block) =>
      block.type === 'text' ? total + Buffer.byteLength(block.text, 'utf8') : total,
    0
  )

export const classifyError = (tool: string, text: string): ErrorOutcome =>
  ERROR_TEXTS.find(
    error => (error.tools === undefined || error.tools.includes(tool)) && error.pattern.test(text)
  )?.outcome ?? 'unclassified'

const SCRIPT_ERROR = /^Script error:\n(Script aborted: )?/gm
const CUT_SCRIPT_OUTPUT =
  /^Script failed\n[^\n]*\nOutput:\n+Warning: truncated output \(original token count: /

const scriptFailure = (blocks: readonly Block[]): ResultOutcome | undefined => {
  const text = blocks.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n')
  if (!text.startsWith('Script failed\n')) return undefined
  if (CUT_SCRIPT_OUTPUT.test(text)) return 'unclassified'
  const aborted = new Set(Array.from(text.matchAll(SCRIPT_ERROR), match => match[1] !== undefined))
  if (aborted.size !== 1) return 'unclassified'
  return aborted.has(true) ? 'cancelled' : 'execution'
}

const classify = (result: ResultEntry): ResultOutcome => {
  if (!result.isError) return 'returned'
  const failure = result.tool === 'codemode' ? scriptFailure(result.blocks) : undefined
  if (failure !== undefined) return failure
  const text = firstText(result.blocks)
  if (text === undefined) return 'unclassified'
  return classifyError(result.tool, text)
}

const classifyNestedError = (call: NestedCall): ErrorOutcome => {
  if (call.error === undefined || call.error === '') return 'unclassified'
  return classifyError(call.name, call.error)
}

const recordedAttempts = (entry: Entry): readonly AttemptRecord[] => {
  if (entry.kind === 'outcome') return entry.attempts
  if (entry.kind === 'result') return entry.attempt === undefined ? [] : [entry.attempt]
  return []
}

export const recordedRoles = (session: SessionRecord): (readonly [string, Role])[] =>
  session.entries.flatMap(entry =>
    recordedAttempts(entry).flatMap((attempt): (readonly [string, Role])[] =>
      attempt.kind === 'agent' && attempt.sessionFile !== undefined
        ? [[posix.basename(attempt.sessionFile), 'child']]
        : []
    )
  )

interface Located {
  readonly at: number
  readonly session: string
  readonly role: Role
  readonly ref: string
}

export type UsageFact = Located & { readonly usage: Usage; readonly skill: string | undefined } & (
    | {
        readonly source: 'assistant'
        readonly model: string | undefined
        readonly effort: string | undefined
        readonly first: boolean
        readonly latencyMs: number
        readonly afterCompaction: boolean
      }
    | { readonly source: 'standalone'; readonly model: string | undefined }
    | { readonly source: 'tool' | 'compaction' | 'branch-summary' }
  )

export const modelOf = (fact: UsageFact): string | undefined =>
  fact.source === 'assistant' || fact.source === 'standalone' ? fact.model : undefined

export const effortOf = (fact: UsageFact): string | undefined =>
  fact.source === 'assistant' ? fact.effort : undefined

export type CallFact = Located & { readonly tool: string } & (
    | { readonly outcome: 'unmatched'; readonly interrupted: boolean }
    | { readonly outcome: ResultOutcome; readonly bytes: number }
  )

export interface ResultFact extends Located {
  readonly tool: string
  readonly matched: boolean
}

export interface ScriptFact extends Located {
  readonly scope: SessionRecord['scope']
  readonly bytes: number
  readonly cut: boolean
  readonly declaredLimit: number | undefined
  readonly nested:
    | { readonly coverage: 'missing' | 'malformed' }
    | {
        readonly coverage: 'recorded'
        readonly complete: boolean
        readonly malformedCalls: number
        readonly argumentsOmitted: number
        readonly operations: number
      }
  readonly reads: ReadRequests
}

export interface OperationFact extends Located {
  readonly via: 'nested' | 'direct'
  readonly tool: string
  readonly status: 'ok' | 'error' | 'unfinished' | 'unmatched'
  readonly errorOutcome: ErrorOutcome | undefined
  readonly durationMs: number | undefined
  readonly input: ToolInput
  readonly archiveQuery: boolean
}

interface CompactionFact extends Located {
  readonly summaryBytes: number | undefined
  readonly hasArchiveHint: boolean
  readonly tokensBefore: number | undefined
}

interface TimeFact extends Located {
  readonly category: 'model' | 'tool' | 'user'
  readonly ms: number
}

interface AttemptFact extends Located {
  readonly attempt: string
  readonly kind: 'agent' | 'process'
}

export interface QuietFact extends Located {
  readonly source: 'bash' | 'work'
  readonly classification: QuietClassification
  readonly hasNetworkSockets: boolean
  readonly outcome?: BashQuietOutcome
}

export interface Facts {
  readonly usage: readonly UsageFact[]
  readonly calls: readonly CallFact[]
  readonly results: readonly ResultFact[]
  readonly scripts: readonly ScriptFact[]
  readonly operations: readonly OperationFact[]
  readonly compactions: readonly CompactionFact[]
  readonly time: readonly TimeFact[]
  readonly attempts: readonly AttemptFact[]
  readonly quiet: readonly QuietFact[]
}

interface Paired {
  readonly request: RequestEntry
  readonly call: ToolCall
}

interface SessionIndex {
  readonly session: SessionRecord
  readonly role: Role
  readonly measured: readonly Entry[]
  readonly ref: (entry: Entry) => string
  readonly located: (entry: Entry) => Located
  readonly resultOf: (request: RequestEntry, call: ToolCall) => ResultEntry | undefined
  readonly callOf: (result: ResultEntry) => Paired | undefined
  readonly outcomeOf: (result: ResultEntry) => ResultOutcome
  readonly skillAt: (entry: Entry) => string | undefined
  readonly effortAt: (entry: Entry) => string | undefined
  readonly afterCompaction: (entry: Entry) => boolean
  readonly hasCompacted: (entry: Entry) => boolean
}

const callKey = (request: Entry, callId: string) => `${request.id}\u0000${callId}`

const pairResults = (session: SessionRecord): ReadonlyMap<Entry, Paired> => {
  const pairs = new Map<Entry, Paired>()
  walkBranches(
    session,
    HashMap.empty<string, Paired>(),
    (calls, ancestor) =>
      ancestor.kind === 'request'
        ? ancestor.calls.reduceRight(
            (known, call) => HashMap.set(known, call.id, { request: ancestor, call }),
            calls
          )
        : calls,
    (calls, entry) => {
      const paired = entry.kind === 'result' ? HashMap.get(calls, entry.callId) : Option.none()
      if (Option.isSome(paired)) pairs.set(entry, paired.value)
    }
  )
  return pairs
}

const indexSession = (session: SessionRecord, role: Role): SessionIndex => {
  const pairs = pairResults(session)
  const resultOfCall = new Map<string, ResultEntry>()
  const callOfResult = new Map<string, Paired>()
  const outcomes = new Map<string, ResultOutcome>()
  const skills = new Map<string, string | undefined>()
  const efforts = new Map<string, string | undefined>()
  const pendingCompaction = new Map<string, boolean>()
  const compactedOnBranch = new Map<string, boolean>()
  for (const entry of session.entries) {
    const parent = entry.parentId ?? ''
    skills.set(
      entry.id,
      entry.kind === 'user' && entry.skill !== undefined ? entry.skill : skills.get(parent)
    )
    efforts.set(entry.id, entry.kind === 'thinking-level' ? entry.level : efforts.get(parent))
    pendingCompaction.set(
      entry.id,
      entry.kind === 'compaction' ||
        (entry.kind !== 'request' && pendingCompaction.get(parent) === true)
    )
    compactedOnBranch.set(
      entry.id,
      entry.kind === 'compaction' || compactedOnBranch.get(parent) === true
    )
    if (entry.kind !== 'result') continue
    outcomes.set(entry.id, classify(entry))
    const paired = pairs.get(entry)
    if (paired === undefined) continue
    const key = callKey(paired.request, paired.call.id)
    if (!resultOfCall.has(key)) resultOfCall.set(key, entry)
    callOfResult.set(entry.id, paired)
  }
  const ref = (entry: Entry) => `${session.ref}#${entry.id}`
  return {
    session,
    role,
    measured: session.entries.filter(entry => !entry.copied),
    ref,
    located: entry => ({ at: entry.at, session: session.ref, role, ref: ref(entry) }),
    resultOf: (request, call) => resultOfCall.get(callKey(request, call.id)),
    callOf: result => callOfResult.get(result.id),
    outcomeOf: result => outcomes.get(result.id) ?? 'unclassified',
    skillAt: entry => skills.get(entry.id),
    effortAt: entry => efforts.get(entry.id),
    afterCompaction: entry => pendingCompaction.get(entry.parentId ?? '') === true,
    hasCompacted: entry => compactedOnBranch.get(entry.parentId ?? '') === true,
  }
}

const isInterrupted = (request: RequestEntry) =>
  request.stopReason === 'aborted' ||
  request.stopReason === 'error' ||
  request.stopReason === 'length'

const usageFacts = (index: SessionIndex): UsageFact[] => {
  let first = true
  return index.measured.flatMap((entry): UsageFact[] => {
    const base = { ...index.located(entry), skill: index.skillAt(entry) }
    switch (entry.kind) {
      case 'request': {
        const fact: UsageFact = {
          ...base,
          source: 'assistant',
          usage: entry.usage,
          model: entry.model,
          effort: entry.effort ?? index.effortAt(entry),
          first,
          latencyMs: entry.latencyMs,
          afterCompaction: index.afterCompaction(entry),
        }
        first = false
        return [fact]
      }
      case 'result':
        return entry.usage === undefined ? [] : [{ ...base, source: 'tool', usage: entry.usage }]
      case 'standalone':
        return [{ ...base, source: 'standalone', usage: entry.usage, model: entry.model }]
      case 'compaction':
        return [{ ...base, source: 'compaction', usage: entry.usage }]
      case 'branch-summary':
        return [{ ...base, source: 'branch-summary', usage: entry.usage }]
      default:
        return []
    }
  })
}

const callFacts = (index: SessionIndex): CallFact[] =>
  index.measured.flatMap(entry =>
    entry.kind === 'request'
      ? entry.calls.map((call): CallFact => {
          const result = index.resultOf(entry, call)
          if (result === undefined)
            return {
              ...index.located(entry),
              tool: call.name,
              outcome: 'unmatched',
              interrupted: isInterrupted(entry),
            }
          return {
            ...index.located(result),
            at: entry.at,
            tool: call.name,
            outcome: index.outcomeOf(result),
            bytes: textBytes(result.blocks),
          }
        })
      : []
  )

const resultFacts = (index: SessionIndex): ResultFact[] =>
  index.measured.flatMap(entry =>
    entry.kind === 'result'
      ? [{ ...index.located(entry), tool: entry.tool, matched: index.callOf(entry) !== undefined }]
      : []
  )

const isArchiveQuery = (input: ToolInput, sessionName: string): boolean => {
  switch (input.kind) {
    case 'read':
      return posix.basename(input.path) === sessionName
    case 'grep':
      return input.path !== undefined && posix.basename(input.path) === sessionName
    case 'bash':
      return input.command !== undefined && input.command.includes(sessionName)
    default:
      return false
  }
}

const scriptAndOperationFacts = (
  index: SessionIndex
): { readonly scripts: ScriptFact[]; readonly operations: OperationFact[] } => {
  const readRequests = codemodeReadRequests(index.session)
  const scripts: ScriptFact[] = []
  const operations: OperationFact[] = []
  for (const entry of index.measured) {
    if (entry.kind === 'request') {
      const compacted = index.hasCompacted(entry)
      for (const call of entry.calls) {
        if (call.name === 'codemode') continue
        const archiveQuery = compacted && isArchiveQuery(call.input, index.session.name)
        const result = index.resultOf(entry, call)
        if (result === undefined) {
          operations.push({
            ...index.located(entry),
            via: 'direct',
            tool: call.name,
            status: 'unmatched',
            errorOutcome: undefined,
            durationMs: undefined,
            input: call.input,
            archiveQuery,
          })
          continue
        }
        const outcome = index.outcomeOf(result)
        operations.push({
          ...index.located(result),
          at: entry.at,
          via: 'direct',
          tool: call.name,
          status: outcome === 'returned' ? 'ok' : 'error',
          errorOutcome: outcome === 'returned' ? undefined : outcome,
          durationMs: undefined,
          input: call.input,
          archiveQuery,
        })
      }
      continue
    }
    if (entry.kind !== 'result' || entry.tool !== 'codemode') continue
    const paired = index.callOf(entry)
    const located = index.located(entry)
    const declaredLimit =
      paired?.call.input.kind === 'script' ? paired.call.input.declaredLimit : undefined
    const nested = entry.nestedCalls
    if (typeof nested === 'string') {
      scripts.push({
        ...located,
        scope: index.session.scope,
        bytes: textBytes(entry.blocks),
        cut: entry.fullOutputSaved,
        declaredLimit,
        nested: { coverage: nested },
        reads: NO_READ_REQUESTS,
      })
      continue
    }
    scripts.push({
      ...located,
      scope: index.session.scope,
      bytes: textBytes(entry.blocks),
      cut: entry.fullOutputSaved,
      declaredLimit,
      nested: {
        coverage: 'recorded',
        complete: nested.complete,
        malformedCalls: nested.malformedCalls,
        argumentsOmitted: nested.calls.filter(call => call.argumentsOmitted).length,
        operations: nested.calls.length,
      },
      reads: readRequests.get(entry) ?? NO_READ_REQUESTS,
    })
    const compacted = index.hasCompacted(entry)
    for (const call of nested.calls) {
      operations.push({
        ...located,
        via: 'nested',
        tool: call.name,
        status: call.status,
        errorOutcome: call.status === 'error' ? classifyNestedError(call) : undefined,
        durationMs: call.durationMs,
        input: call.input,
        archiveQuery: compacted && isArchiveQuery(call.input, index.session.name),
      })
    }
  }
  return { scripts, operations }
}

const compactionFacts = (index: SessionIndex): CompactionFact[] =>
  index.measured.flatMap(entry =>
    entry.kind === 'compaction'
      ? [
          {
            ...index.located(entry),
            summaryBytes: entry.summaryBytes,
            hasArchiveHint: entry.hasArchiveHint,
            tokensBefore: entry.tokensBefore,
          },
        ]
      : []
  )

const timeFacts = (index: SessionIndex): TimeFact[] => {
  if (index.role !== 'lead') return []
  let previous: number | undefined
  return index.measured.flatMap((entry): TimeFact[] => {
    if (
      entry.kind === 'system' ||
      entry.kind === 'observation' ||
      entry.kind === 'observation-invalid'
    )
      return []
    const gap = previous === undefined ? 0 : Math.max(0, entry.at - previous)
    previous = entry.at
    const located = index.located(entry)
    if (entry.kind === 'request') return [{ ...located, category: 'model', ms: entry.latencyMs }]
    if (entry.kind === 'result') return [{ ...located, category: 'tool', ms: gap }]
    if (entry.kind === 'user') return [{ ...located, category: 'user', ms: gap }]
    return []
  })
}

const attemptFacts = (index: SessionIndex): AttemptFact[] => {
  if (index.role !== 'lead') return []
  const earliest = new Map<string, AttemptFact>()
  for (const entry of index.measured) {
    for (const attempt of recordedAttempts(entry)) {
      const existing = earliest.get(attempt.id)
      if (existing === undefined || entry.at < existing.at)
        earliest.set(attempt.id, {
          ...index.located(entry),
          attempt: attempt.id,
          kind: attempt.kind,
        })
    }
  }
  return [...earliest.values()]
}

const quietFacts = (index: SessionIndex): QuietFact[] => {
  const facts: QuietFact[] = []
  for (const entry of index.measured) {
    if (entry.kind !== 'quiet') continue
    for (const episode of entry.episodes) {
      facts.push({
        ...index.located(entry),
        source: episode.source,
        classification: episode.classification,
        hasNetworkSockets: episode.hasNetworkSockets,
        ...(episode.outcome === undefined ? {} : { outcome: episode.outcome }),
      })
    }
  }
  return facts
}

const withRole =
  (role: Role) =>
  <A extends Located>(fact: A): A => ({ ...fact, role })

export const attributed = (facts: Facts, role: Role): Facts => ({
  usage: facts.usage.map(withRole(role)),
  calls: facts.calls.map(withRole(role)),
  results: facts.results.map(withRole(role)),
  scripts: facts.scripts.map(withRole(role)),
  operations: facts.operations.map(withRole(role)),
  compactions: facts.compactions.map(withRole(role)),
  time: facts.time.map(withRole(role)),
  attempts: facts.attempts.map(withRole(role)),
  quiet: facts.quiet.map(withRole(role)),
})

export const sessionFacts = (session: SessionRecord, role: Role): Facts => {
  const index = indexSession(session, role)
  return {
    usage: usageFacts(index),
    calls: callFacts(index),
    results: resultFacts(index),
    ...scriptAndOperationFacts(index),
    compactions: compactionFacts(index),
    time: timeFacts(index),
    attempts: attemptFacts(index),
    quiet: quietFacts(index),
  }
}
