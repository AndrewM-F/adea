// The terminal panes each session shows, most recently focused first, so a session tab can show
// what it holds (a tile per pane, the focused pane's name) while another session is on screen.
// Only the session on show has a live layout; the others keep what it last reported.
import { createCurrentSignal } from '../current-signal'

export type SessionPane = Readonly<{
  /** The layout leaf. */
  leafId: string
  /** The terminal the pane shows, once it is bound. */
  terminalId?: string
  /** The name the person gave the pane. */
  title?: string
  /** The shell's working directory relative to the worktree root, as it last reported it. */
  folder?: string
}>

/**
 * The folder each terminal pane's shell last reported, per session: pane ids repeat between
 * sessions, and a session whose panes were kept does not report again when it comes back.
 */
export type PaneFolders = ReadonlyMap<string, string | undefined>

const folderKey = (runtimeSessionId: string, leafId: string) => `${runtimeSessionId}:${leafId}`

export function paneFolder(
  folders: PaneFolders,
  runtimeSessionId: string | undefined,
  leafId: string
): string | undefined {
  return runtimeSessionId ? folders.get(folderKey(runtimeSessionId, leafId)) : undefined
}

export function withPaneFolder(
  folders: PaneFolders,
  runtimeSessionId: string,
  leafId: string,
  folder: string | undefined
): PaneFolders {
  const key = folderKey(runtimeSessionId, leafId)
  if (folders.has(key) && folders.get(key) === folder) return folders
  return new Map(folders).set(key, folder)
}

const [panes, setPanes] = createCurrentSignal<ReadonlyMap<string, readonly SessionPane[]>>(
  new Map()
)

/**
 * The session's panes in focus order: the focused pane first, then the ones focused before it,
 * then panes never focused in the order the layout lists them. Panes no longer in the layout drop
 * out.
 */
export function orderSessionPanes(
  previous: readonly SessionPane[],
  current: readonly SessionPane[],
  focusedLeafId: string | undefined
): readonly SessionPane[] {
  const byId = new Map(current.map((pane) => [pane.leafId, pane]))
  const seen = new Set<string>()
  const order: SessionPane[] = []
  const take = (leafId: string) => {
    const pane = byId.get(leafId)
    if (!pane || seen.has(leafId)) return
    seen.add(leafId)
    order.push(pane)
  }
  if (focusedLeafId !== undefined) take(focusedLeafId)
  for (const pane of previous) take(pane.leafId)
  for (const pane of current) take(pane.leafId)
  return order
}

const samePane = (left: SessionPane, right: SessionPane) =>
  left.leafId === right.leafId &&
  left.terminalId === right.terminalId &&
  left.title === right.title &&
  left.folder === right.folder

/** Called by the Dev view whenever the session on show changes its panes or its focus. */
export function reportSessionPanes(
  runtimeSessionId: string,
  current: readonly SessionPane[],
  focusedLeafId: string | undefined
): void {
  const all = panes()
  const previous = all.get(runtimeSessionId) ?? []
  const next = orderSessionPanes(previous, current, focusedLeafId)
  if (next.length === previous.length && next.every((pane, i) => samePane(pane, previous[i]!)))
    return
  setPanes(new Map(all).set(runtimeSessionId, next))
}

/** The panes of the first of these sessions that reported any, focused first; else undefined. */
export function sessionPanes(
  runtimeSessionIds: readonly string[]
): readonly SessionPane[] | undefined {
  const all = panes()
  for (const id of runtimeSessionIds) {
    const found = all.get(id)
    if (found && found.length > 0) return found
  }
  return undefined
}

/**
 * The session the layout on screen belongs to after an edit. A session switch shows the new
 * session before its saved layout is read, so until then the panes on screen are still the old
 * session's: an edit then (a terminal the new session starts, bound into a pane) must not make
 * them the new session's, or its tab took the old session's pane names (#344 Q10).
 */
export function layoutOwnerAfterEdit(input: {
  /** The session the layout on screen belongs to now. */
  owner: string | undefined
  selected: string | undefined
  /** The selected session's saved layout is still being read. */
  selectedLayoutLoading: boolean
}): string | undefined {
  if (input.selectedLayoutLoading && input.owner !== input.selected) return input.owner
  return input.selected
}
