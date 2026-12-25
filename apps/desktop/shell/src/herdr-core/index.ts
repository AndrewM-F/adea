import { resolveCoreBinary, PINNED_CORE_VERSION } from './binary'
import { connectCore } from './connection'
import { createCoreHost, type CoreHost } from './host'
import { spawnCoreTransport } from './transport'

export type { CoreHost } from './host'
export { CoreError } from './connection'
export type { CoreAttachStream, CoreDisplay, CoreStreamClose } from './connection'
export type { CoreTerminal } from './types'

/** The app's one Core host: the pinned binary, the Adea session, reconnecting. */
export function createAppCoreHost(options: {
  /** The main process's directory (`import.meta.dir`). */
  entryDir: string
  bundledDir?: string
  sessionName?: string
  env: Readonly<Record<string, string | undefined>>
}): CoreHost {
  const env = Object.fromEntries(
    Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  )
  const binary = () => resolveCoreBinary(options.entryDir, options.bundledDir)
  return createCoreHost({
    cli: () => ({ binary: binary(), env }),
    open: () =>
      connectCore({
        transport: spawnCoreTransport({ binary: binary(), env, sessionName: options.sessionName }),
        pinnedVersion: PINNED_CORE_VERSION,
        // An in-place update leaves the previous bundle's core running; hand its terminals over.
        replaceOlderCore: true,
      }),
  })
}
