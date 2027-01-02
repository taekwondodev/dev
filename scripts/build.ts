import { buildDistBundle } from '../src/core/dist-bundle.ts'
import { buildNativeAddon } from './build-addon.ts'
import { buildPiBundle } from './build-pi.ts'
import { isEntrypoint } from './entrypoint.ts'
import { linkPiDeclarationsSync } from './resolve-pi.ts'

if (isEntrypoint(import.meta.url)) {
  const [piResult, distEntry, nativePath] = await Promise.all([
    buildPiBundle(),
    buildDistBundle(),
    buildNativeAddon(),
  ])
  linkPiDeclarationsSync()
  process.stdout.write(`native addon ready at ${nativePath}\n`)
  process.stdout.write(`bundled entrypoints ready at ${distEntry}\n`)
  process.stdout.write(
    `runtime bundle ready at ${piResult.bundleDir} (${piResult.files} files, ${(piResult.bytes / (1024 * 1024)).toFixed(2)} MiB)\n`
  )
}
