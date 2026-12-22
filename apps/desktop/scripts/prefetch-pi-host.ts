// Fetches and verifies the Pi host a pin names, for `adea-dev pull` and the in-app pull: the shell
// runs this before it moves the checkout, so a host that cannot be fetched stops the pull while the
// running app and its host still match. Prints one JSON line; a failure prints its sentence and
// exits 1.
//
//   bun apps/desktop/scripts/prefetch-pi-host.ts '{"release":"workspace-vX.Y.Z","sha256":"..."}'
import { type PiHostBundlePin, prefetchPiHostBundle } from './stage-shell.ts'

/** Inside the 180 s `adea-dev pull` waits for its answer. */
const DOWNLOAD_TIMEOUT_MS = 90_000

try {
  const pin = JSON.parse(process.argv[2] ?? '') as PiHostBundlePin
  const result = await prefetchPiHostBundle({ pin, timeoutMs: DOWNLOAD_TIMEOUT_MS })
  console.log(JSON.stringify(result ?? null))
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
