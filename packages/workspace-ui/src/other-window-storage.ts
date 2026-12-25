type Watcher = Readonly<{ prefix: string; changed: (key: string | null) => void }>
const watchers: Watcher[] = []

/** Tells the watchers about another window's save; a `null` key means storage was cleared. */
export function otherWindowSaved(event: Readonly<{ key: string | null }>): void {
  for (const watcher of watchers)
    if (event.key === null || event.key.startsWith(watcher.prefix)) watcher.changed(event.key)
}

if (typeof window !== 'undefined') window.addEventListener?.('storage', otherWindowSaved)

/**
 * Calls `changed` when another of the app's windows saves or clears a key under `prefix`. A window
 * never hears its own saves here.
 */
export function onOtherWindowSave(prefix: string, changed: (key: string | null) => void): void {
  watchers.push({ prefix, changed })
}
