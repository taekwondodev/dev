import * as Effect from 'effect/Effect'
import { defaultAuthorityRoot } from '../workspace/authority-root.ts'
import { WorkStore } from '../work/store.ts'
import {
  cleanConversationsWithProtected,
  RETAINED_CONVERSATIONS,
} from './conversation-retention.ts'

export { CleanupError, cleanConversationsWithProtected } from './conversation-retention.ts'

export const cleanConversations = Effect.fnUntraced(function* (
  dataHome: string,
  authorityRoot: string = defaultAuthorityRoot(),
  retained: number = RETAINED_CONVERSATIONS
) {
  const store = yield* WorkStore
  const protectedData = yield* store.maintain
  return yield* cleanConversationsWithProtected(dataHome, protectedData, authorityRoot, retained)
})
