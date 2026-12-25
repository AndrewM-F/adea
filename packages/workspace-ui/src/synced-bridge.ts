// The desktop's Synced library: the shell reads the encrypted sync log with this machine's own key
// and this adapter gives the Synced section the same reader the browser has. The renderer is
// handed ids and what it may draw; a key never crosses the bridge.
import type { SyncedContent, SyncedLibrary } from '@adea-ai/api-client/synced-library'

import type { SyncedBridge, SyncedUnavailableReason } from './platform'

/** Why this machine cannot read the log right now; the section says so instead of failing. */
export class SyncedUnavailableError extends Error {
  readonly reason: SyncedUnavailableReason
  constructor(reason: SyncedUnavailableReason) {
    super(`SYNCED_${reason.toUpperCase()}`)
    this.name = 'SyncedUnavailableError'
    this.reason = reason
  }
}

function decodeBytes(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** The shell's reader as the library the Synced section draws from. */
export function syncedLibraryFromBridge(bridge: SyncedBridge): SyncedLibrary {
  return {
    async refresh() {
      const reply = await bridge.refresh()
      if (!reply.available) throw new SyncedUnavailableError(reply.reason)
      return reply.snapshot
    },
    async open(item): Promise<SyncedContent> {
      const content = await bridge.open(item.id)
      if (content.kind === 'text') return content
      return {
        kind: content.kind,
        contentType: content.contentType,
        bytes: decodeBytes(content.bytes),
      }
    },
    async download(item) {
      return decodeBytes((await bridge.download(item.id)).bytes)
    },
  }
}
