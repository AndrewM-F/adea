import { resolveCoreBinary, PINNED_CORE_VERSION } from './binary'
import { connectCore } from './connection'
import { createCoreHost, type CoreHost } from './host'
import { spawnCoreTransport } from './transport'

export type { CoreHost } from './host'
export { CoreError } from './connection'
export type { CoreAttachStream, CoreStreamClose } from './connection'
export type { CoreTerminal } from './types'

/** The app's one Core host: the pinned binary, the Adea session, reconnecting. */
export function createAppCoreHost(options: {
  /** The main process's directory (`import.meta.dir`). */
  entryDir: string
  env: Readonly<Record<string, string | undefined>>
}): CoreHost {
  const env = Object.fromEntries(
    Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  )
  return createCoreHost({
    cli: () => ({ binary: resolveCoreBinary(options.entryDir), env }),
    open: () =>
      connectCore({
        transport: spawnCoreTransport({ binary: resolveCoreBinary(options.entryDir), env }),
        pinnedVersion: PINNED_CORE_VERSION,
        // An in-place update leaves the previous bundle's core running; hand its terminals over.
        replaceOlderCore: true,
      }),
  })
}
