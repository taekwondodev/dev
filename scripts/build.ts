import { buildDistBundle } from '../src/core/dist-bundle.ts'
import { buildNativeAddon } from './build-addon.ts'
import { isEntrypoint } from './entrypoint.ts'

if (isEntrypoint(import.meta.url)) {
  const [distEntry, nativePath] = await Promise.all([buildDistBundle(), buildNativeAddon()])
  process.stdout.write(`native addon ready at ${nativePath}\n`)
  process.stdout.write(`bundled entrypoints ready at ${distEntry}\n`)
}
