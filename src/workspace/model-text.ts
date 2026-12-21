import type { WorkspaceHead, WorkspaceId } from './domain.ts'

export const HANDOFF_MESSAGE = 'dev/workspace-switch'
export const REFUSAL_ENTRY = 'dev/workspace-refusal'

export type SwitchRequest = 'requested' | 'closing' | 'mismatch' | 'unresolved' | 'changed' | 'busy'

export type BlockedConversation = Exclude<SwitchRequest, 'requested'> | 'switch' | 'replacing'

interface BlockedConversationText {
  readonly fact: string
  readonly staysBlocked?: true
  readonly next?: string
  readonly userNext?: string
}

const QUIT_AND_REOPEN = 'ask the user to quit and reopen this conversation'
const TRY_AGAIN = 'Try again once it finishes.'
const QUIT = 'Quit and reopen this conversation.'

const BLOCKED_CONVERSATION: Record<BlockedConversation, BlockedConversationText> = {
  switch: {
    fact: 'this conversation is switching checkouts',
    next: 'retry after dev reports where it works',
    userNext: TRY_AGAIN,
  },
  replacing: {
    fact: 'this conversation is changing sessions',
    next: 'retry once that finishes',
    userNext: TRY_AGAIN,
  },
  busy: {
    fact: 'another checkout switch or session change is in progress',
    next: 'retry after it ends',
    userNext: TRY_AGAIN,
  },
  mismatch: {
    fact: "this conversation's permission no longer matches it",
    staysBlocked: true,
    next: QUIT_AND_REOPEN,
    userNext: QUIT,
  },
  unresolved: {
    fact: 'dev cannot confirm an earlier checkout switch or session change',
    staysBlocked: true,
    next: QUIT_AND_REOPEN,
    userNext: QUIT,
  },
  closing: { fact: 'this conversation is closing' },
  changed: {
    fact: 'this conversation changed sessions or checkouts meanwhile',
    next: 'check where it works now before retrying',
    userNext: 'Try again from where it is now.',
  },
}

const sentence = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`

export const blockedAccess = (state: BlockedConversation, didNotRun: string): string => {
  const { fact, next } = BLOCKED_CONVERSATION[state]
  return `Checkout access is blocked because ${fact}; ${didNotRun}.${next === undefined ? '' : ` ${sentence(next)}`}`
}

export const blockedByMismatch = (cause: string): string =>
  `${cause}. The call did not run, and checkout access stays blocked. ${sentence(QUIT_AND_REOPEN)}`

export const switchNotRequested = (request: Exclude<SwitchRequest, 'requested'>): string => {
  const { fact, staysBlocked, next } = BLOCKED_CONVERSATION[request]
  return `No checkout switch was requested: ${fact}${staysBlocked === true ? ', so checkout access stays blocked' : ''}${next === undefined ? '' : `; ${next}`}.`
}

export const notDoneWhileBlocked = (state: BlockedConversation, notDone: string): string => {
  const { fact, staysBlocked, userNext } = BLOCKED_CONVERSATION[state]
  return `${sentence(`${fact}, so ${staysBlocked === true ? 'its tools stay blocked and ' : ''}${notDone}`)}${userNext === undefined ? '' : ` ${userNext}`}`
}

export const SWITCH_REQUESTED =
  'Dev requested a checkout switch and reports where this conversation works if it completes.'

export interface RefusalDetails {
  readonly kind: 'refusal'
  readonly reason: string
  readonly endedTurn: boolean
  readonly next: string
}

export interface SwitchDetails {
  readonly kind: 'switch'
  readonly resumed: boolean
  readonly workspaceId: WorkspaceId
  readonly cwd: string
  readonly reason: string
  readonly head?: WorkspaceHead
  readonly artifactsPath?: string
}
