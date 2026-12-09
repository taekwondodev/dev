import type * as Readline from 'node:readline'
import * as Effect from 'effect/Effect'

export type Confirmation = 'confirmed' | 'declined' | 'interrupted'

export const askConfirmation = (prompt: string): Effect.Effect<Confirmation> =>
  Effect.callback<Confirmation>(resume => {
    const readline = process.getBuiltinModule('node:readline') as typeof Readline
    const reader = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    })
    let answered = false
    const answer = (confirmation: Confirmation): void => {
      if (answered) return
      answered = true
      reader.close()
      resume(Effect.succeed(confirmation))
    }
    const cancel = (confirmation: Confirmation) => (): void => {
      if (answered) return
      process.stdout.write('(cancelled)\n')
      answer(confirmation)
    }
    reader.on('SIGINT', cancel('interrupted'))
    reader.on('SIGTSTP', cancel('declined'))
    reader.on('close', cancel('declined'))
    reader.question(prompt, line => answer(line.trim() === 'y' ? 'confirmed' : 'declined'))
    return Effect.sync(() => reader.close())
  })

export const writeLine = (
  text: string,
  stream: NodeJS.WriteStream = process.stdout
): Effect.Effect<void> =>
  Effect.sync(() => {
    stream.write(`${text}\n`)
  })
