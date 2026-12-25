/*
 * What was typed in a view of a Roam session, such as a review comment, or in a task, and not
 * sent: kept on this device so that a reload, a crash or a quit does not lose it. Unsent messages are in `unsent.ts`.
 */
import { browserStorage, readPersisted, writePersisted } from '@adea-ai/state/persisted-storage'

// `account-storage.ts` deletes these with the account's other state.
const PREFIX = 'adea:roam-draft:v1:'
const MAX_DRAFTS = 50
/** Longer text stays in its window only: it would push everything else out of the storage. */
const MAX_CHARS = 256_000

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

export const keptText = (key: string): string | undefined =>
  readPersisted(browserStorage(), PREFIX + key, (value) => {
    const text = record(value)?.['text']
    return typeof text === 'string' ? text : undefined
  }).value

/** Keeps the text as it is now; an empty one is forgotten. */
export function keepText(key: string, text: string): void {
  const storage = browserStorage()
  try {
    if (!text || text.length > MAX_CHARS) {
      storage?.removeItem(PREFIX + key)
      return
    }
    const known = storage?.getItem(PREFIX + key)
    writePersisted(storage, PREFIX + key, { text, at: Date.now() })
    if (!storage || known) return
    const at = (name: string) => {
      try {
        return Number(record(JSON.parse(storage.getItem(name) ?? ''))?.['at']) || 0
      } catch {
        return 0
      }
    }
    const names = Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .filter((name): name is string => name?.startsWith(PREFIX) === true)
      .toSorted((a, b) => at(b) - at(a))
    for (const name of names.slice(MAX_DRAFTS)) storage.removeItem(name)
  } catch {
    // Storage that refuses: the text stays in this window only.
  }
}
