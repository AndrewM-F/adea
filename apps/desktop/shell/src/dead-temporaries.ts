// Temporary files a save left behind when the app was killed before its rename. Each save takes a
// new name, so nothing reads one again: they only pile up, and one from `local-content` can hold
// sealed text a person has deleted since.
import { lstatSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A save takes milliseconds. One held up for longer than this in another process (a suspended
 * computer) loses only its temporary file: its rename then fails, and the saved file stays.
 */
const DEAD_AFTER_MS = 60 * 60_000

const UUID = '[0-9a-f-]{36}'
/** The names atomic-file.ts gives its temporary files. */
export const ATOMIC_TEMPORARY = new RegExp(`^\\.adea-tmp-${UUID}$`)
const TEMPORARIES = [
  ATOMIC_TEMPORARY,
  // durable-file.ts, and the `<pid>.tmp` some settings files used before it.
  /^[\w-]+\.(?:json|wav)\.(?:[0-9a-f]{12}|\d+)\.tmp$/,
  // desktop-preferences-store.ts
  /^\.preferences(?:-revision)?\.json\.\d+\.[0-9a-f]{32}\.tmp$/,
  // The local content index as earlier versions saved it in a workspace cleanup.
  new RegExp(`^index\\.json\\.tmp-${UUID}$`),
  // A custom completion sound being copied.
  new RegExp(`^incoming-${UUID}\\.\\w+$`),
]

const DIRECTORIES = [
  ['desktop-state'],
  ['desktop-state', 'sounds'],
  ['local-content'],
  ['provider-profiles'],
  ['usage'],
  ['gitbutler'],
  ['pi-device'],
]

/** Removes the dead temporary files in the app's own settings folders. Never throws. */
export function removeDeadTemporaries(dataDir: string, now = Date.now()): void {
  for (const parts of DIRECTORIES) {
    const directory = join(dataDir, ...parts)
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch {
      continue
    }
    for (const name of names) {
      if (!TEMPORARIES.some((pattern) => pattern.test(name))) continue
      const path = join(directory, name)
      try {
        const stat = lstatSync(path)
        if (stat.isFile() && now - stat.mtimeMs >= DEAD_AFTER_MS) rmSync(path)
      } catch {
        // Gone already, or in use: the next start tries again.
      }
    }
  }
}
