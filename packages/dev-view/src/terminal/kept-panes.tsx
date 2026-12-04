// Terminal panes kept alive across session switches.
//
// Switching sessions used to unmount every terminal pane of the session being left and build the
// new session's from nothing: a new xterm (font measuring, renderer and style setup, WebGL context)
// and a new attach that replayed the scrollback. That rebuild was most of a tab switch's cost, and
// switching back paid it again. A pane left by a session switch is now kept, with its xterm, its
// stream and its scrollback, off the page; going back to the session puts the same nodes back.
//
// Only a session switch keeps a pane. A pane that goes for any other reason (closed, replaced, its
// terminal ended) is disposed as before, so a kept pane never stands for a terminal that is gone.
// Kept panes are bounded: past `max` the least recently left goes, and so does every pane of a
// session that is no longer listed.
import { createRoot, getOwner, onCleanup, runWithOwner, type Owner } from 'solid-js'
import type { JSX } from '@solidjs/web'

/** How many panes stay kept off the page; past this the least recently left is disposed. */
export const KEPT_PANES_MAX = 8

type Entry = {
  readonly sessionId: string
  readonly nodes: HTMLElement
  readonly dispose: () => void
  /** On the page now; false once it was left by a session switch. */
  shown: boolean
}

export type KeptPanes = Readonly<{
  /**
   * The pane for `key`, kept from an earlier visit to `sessionId` or made now with `render`. Call
   * it from the scope that shows the pane: when that scope goes, the pane is kept if the selected
   * session moved away from `sessionId`, and disposed otherwise.
   */
  take(key: string, sessionId: string, render: () => JSX.Element): JSX.Element
  /** Disposes every kept pane whose session is not in `sessionIds`. */
  retain(sessionIds: ReadonlySet<string>): void
  /** How many panes are kept off the page (for tests). */
  keptCount(): number
}>

export function createKeptPanes(options: {
  /** The session on show now, read when a pane's scope goes. */
  selectedSession: () => string
  max?: number
  /**
   * Whether a pane left now may be kept (default: always), given its wrapping element. A pane
   * still finding or attaching its terminal is not worth keeping: disposed, it starts no attach
   * behind the person's back.
   */
  keepable?: (element: HTMLElement) => boolean
  /** The owner kept panes live under (their context); defaults to the caller's. */
  owner?: Owner | null
}): KeptPanes {
  const owner = options.owner === undefined ? getOwner() : options.owner
  const max = options.max ?? KEPT_PANES_MAX
  // Insertion order is the order panes were left in: the first entry is the oldest kept.
  const entries = new Map<string, Entry>()

  const drop = (key: string) => {
    const entry = entries.get(key)
    if (!entry) return
    entries.delete(key)
    entry.dispose()
  }
  const trim = () => {
    let kept = 0
    for (const entry of entries.values()) if (!entry.shown) kept += 1
    for (const [key, entry] of entries) {
      if (kept <= max) break
      if (entry.shown) continue
      drop(key)
      kept -= 1
    }
  }

  const take = (key: string, sessionId: string, render: () => JSX.Element): JSX.Element => {
    let entry = entries.get(key)
    if (entry && (entry.shown || entry.sessionId !== sessionId)) {
      // Shown twice at once, or a key reused by another session: never share live nodes.
      drop(key)
      entry = undefined
    }
    if (entry) {
      entries.delete(key)
      entry.shown = true
      entries.set(key, entry)
    } else {
      const made = runWithOwner(owner, () =>
        // One element around the pane, so what is kept and moved is always a node. It is a real
        // box that fills the pane's host (dev-view.css `.dev-kept-pane`), never `display:
        // contents`: the host's fill rule would then miss the pane, which sized itself to its
        // content, and a terminal fitted to that width kept it (a narrow strip in a wide pane).
        createRoot((dispose) => ({
          nodes: (
            <div class="dev-kept-pane" data-kept-pane="">
              {render()}
            </div>
          ) as HTMLElement,
          dispose,
        }))
      )
      entry = { sessionId, nodes: made.nodes, dispose: made.dispose, shown: true }
      entries.set(key, entry)
    }
    const current = entry
    onCleanup(() => {
      if (entries.get(key) !== current) return
      // Read as the scope goes: a session switch has already moved the selection.
      if (
        options.selectedSession() !== current.sessionId &&
        (options.keepable?.(current.nodes) ?? true)
      ) {
        current.shown = false
        // Re-inserted last: the most recently left pane is the last to go.
        entries.delete(key)
        entries.set(key, current)
        trim()
      } else drop(key)
    })
    return current.nodes
  }

  // Deleting the entry being visited is safe in a Map iteration.
  const retain = (sessionIds: ReadonlySet<string>) => {
    for (const [key, entry] of entries)
      if (!entry.shown && !sessionIds.has(entry.sessionId)) drop(key)
  }

  onCleanup(() => {
    for (const key of entries.keys()) drop(key)
  })

  return {
    take,
    retain,
    keptCount: () => [...entries.values()].filter((entry) => !entry.shown).length,
  }
}
