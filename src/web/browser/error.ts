import * as Schema from 'effect/Schema'

export class BrowserError extends Schema.TaggedError<
  BrowserError,
  { readonly brand: unique symbol }
>()('BrowserError', {
  reason: Schema.Literals(['launch', 'protocol', 'navigation', 'timeout', 'shutdown']),
  message: Schema.String,
}) {}
