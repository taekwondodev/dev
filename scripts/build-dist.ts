import { buildDistBundle } from '../src/core/dist-bundle.ts'
import { isEntrypoint } from './entrypoint.ts'

if (isEntrypoint(import.meta.url)) {
  const built = await buildDistBundle()
  process.stdout.write(`bundled entrypoints ready at ${built}\n`)
}
