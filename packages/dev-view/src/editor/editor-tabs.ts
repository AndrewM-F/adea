/*
 * Open editor tabs (dev view). Pure state: the tab strip in the editor leaf renders it and the
 * workspace entry owns it.
 *
 * Preview tabs follow the convention Zed and Terax share: opening a file from the tree lands in
 * one shared preview slot, shown in italics, which the next opened file replaces. Opening the same
 * file again (a double click), or editing it, pins the tab so it stays. A tab with unsaved edits
 * is always pinned, so opening another file can never throw edits away.
 */

/** The file a tab shows, as the Files pane hands it over. */
export type EditorTabFile = Readonly<{
  worktreeId: string
  generation: number
  rootIdentity: { device?: string; inode?: string; mtimeNs: string; size: string }
  relativePath: string
  identity: {
    device?: string
    inode?: string
    birthtimeNs?: string
    mtimeNs: string
    size: string
    contentSha256?: string
  }
  /**
   * The Sandbox session whose guest holds the file. Its worktree id names the checkout on this
   * computer it was cloned from, so without this the tab would be that checkout's file.
   */
  guestSessionId?: string
}>

/** Where to put the cursor when a tab opens or is opened again (1-based, as search reports). */
type EditorReveal = Readonly<{ line: number; column: number; serial: number }>

export type EditorTab = Readonly<{
  key: string
  file: EditorTabFile
  preview: boolean
  dirty: boolean
  reveal?: EditorReveal
}>

export type EditorTabsState = Readonly<{
  tabs: readonly EditorTab[]
  activeKey: string | undefined
}>

export const EMPTY_EDITOR_TABS: EditorTabsState = { tabs: [], activeKey: undefined }

/** Dirty tabs require an explicit close even when a second pane is still loading. */
export function requiresEditorDiscard(tab: EditorTab | undefined): boolean {
  return tab?.dirty === true
}

/** One tab per file per worktree, or per guest. */
export function editorTabKey(
  file: Pick<EditorTabFile, 'worktreeId' | 'relativePath' | 'guestSessionId'>
): string {
  return `${file.guestSessionId ?? file.worktreeId}\u0000${file.relativePath}`
}

let revealSerial = 0

/**
 * Opens a file. An open tab for it is activated (and pinned when `pin`); otherwise a new preview
 * tab replaces the current preview tab in place, or a pinned tab is added after the active one.
 */
export function openEditorTab(
  state: EditorTabsState,
  file: EditorTabFile,
  options: Readonly<{ pin?: boolean; line?: number; column?: number }> = {}
): EditorTabsState {
  const key = editorTabKey(file)
  const reveal =
    options.line === undefined
      ? undefined
      : { line: options.line, column: options.column ?? 1, serial: ++revealSerial }
  const existing = state.tabs.find((tab) => tab.key === key)
  if (existing) {
    const updated: EditorTab = {
      ...existing,
      file: { ...file },
      preview: existing.preview && options.pin !== true && !existing.dirty,
      ...(reveal ? { reveal } : {}),
    }
    return {
      tabs: state.tabs.map((tab) => (tab.key === key ? updated : tab)),
      activeKey: key,
    }
  }
  const tab: EditorTab = {
    key,
    file: { ...file },
    preview: options.pin !== true,
    dirty: false,
    ...(reveal ? { reveal } : {}),
  }
  const previewAt = state.tabs.findIndex((candidate) => candidate.preview && !candidate.dirty)
  if (tab.preview && previewAt !== -1) {
    const tabs = state.tabs.slice()
    tabs[previewAt] = tab
    return { tabs, activeKey: key }
  }
  const activeAt = state.tabs.findIndex((candidate) => candidate.key === state.activeKey)
  const tabs = state.tabs.slice()
  tabs.splice(activeAt === -1 ? tabs.length : activeAt + 1, 0, tab)
  return { tabs, activeKey: key }
}

/** Keeps a tab open (a double click on the tab, or opening the file again). */
export function pinEditorTab(state: EditorTabsState, key: string): EditorTabsState {
  if (!state.tabs.some((tab) => tab.key === key && tab.preview)) return state
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.key === key ? { ...tab, preview: false } : tab)),
  }
}

/** The path `path` has after `from` (a file or a folder) was renamed to `to`; undefined when the
 *  rename did not touch it. */
export function renamedPath(path: string, from: string, to: string): string | undefined {
  if (path === from) return to
  return path.startsWith(`${from}/`) ? `${to}${path.slice(from.length)}` : undefined
}

/** A file or folder renamed in the Files tree. `ownerId`: its worktree, or the guest that holds it. */
export type EditorFileRename = Readonly<{ ownerId: string; from: string; to: string }>

/** Tabs of renamed files show the new names. A tab open on the file the rename replaced goes. */
export function renameEditorTabs(
  state: EditorTabsState,
  rename: EditorFileRename
): EditorTabsState {
  const moved = new Map<string, EditorTab>()
  for (const tab of state.tabs) {
    if ((tab.file.guestSessionId ?? tab.file.worktreeId) !== rename.ownerId) continue
    const relativePath = renamedPath(tab.file.relativePath, rename.from, rename.to)
    if (relativePath === undefined) continue
    const file = { ...tab.file, relativePath }
    moved.set(tab.key, { ...tab, key: editorTabKey(file), file })
  }
  if (moved.size === 0) return state
  const taken = new Set([...moved.values()].map((tab) => tab.key))
  return {
    tabs: state.tabs.flatMap((tab) => moved.get(tab.key) ?? (taken.has(tab.key) ? [] : [tab])),
    activeKey: (state.activeKey && moved.get(state.activeKey)?.key) ?? state.activeKey,
  }
}

/** Records unsaved edits. The first edit pins a preview tab. */
export function setEditorTabDirty(
  state: EditorTabsState,
  key: string,
  dirty: boolean
): EditorTabsState {
  const tab = state.tabs.find((candidate) => candidate.key === key)
  if (!tab || (tab.dirty === dirty && (!dirty || !tab.preview))) return state
  return {
    ...state,
    tabs: state.tabs.map((candidate) =>
      candidate.key === key
        ? { ...candidate, dirty, preview: dirty ? false : candidate.preview }
        : candidate
    ),
  }
}

export function activateEditorTab(state: EditorTabsState, key: string): EditorTabsState {
  if (state.activeKey === key || !state.tabs.some((tab) => tab.key === key)) return state
  return { ...state, activeKey: key }
}

/**
 * Closes a tab. Closing the active tab activates its right neighbour, else its left one. The
 * caller asks before closing a dirty tab; this only removes it.
 */
export function closeEditorTab(state: EditorTabsState, key: string): EditorTabsState {
  const at = state.tabs.findIndex((tab) => tab.key === key)
  if (at === -1) return state
  const tabs = state.tabs.filter((tab) => tab.key !== key)
  if (state.activeKey !== key) return { tabs, activeKey: state.activeKey }
  const next = tabs[at] ?? tabs[at - 1]
  return { tabs, activeKey: next?.key }
}

/** Activates the tab `step` places away, wrapping (Ctrl+Tab / Ctrl+Shift+Tab). */
export function cycleEditorTab(state: EditorTabsState, step: 1 | -1): EditorTabsState {
  if (state.tabs.length < 2) return state
  const at = state.tabs.findIndex((tab) => tab.key === state.activeKey)
  const next = state.tabs[(at + step + state.tabs.length) % state.tabs.length]
  return next ? { ...state, activeKey: next.key } : state
}

/** The open file's tab, if any. */
export function activeEditorTab(state: EditorTabsState): EditorTab | undefined {
  return state.tabs.find((tab) => tab.key === state.activeKey)
}

/** Most recently opened first, for quick open's "recent files" section; capped. */
export function rememberRecentFile(
  recent: readonly string[],
  relativePath: string,
  limit = 20
): readonly string[] {
  return [relativePath, ...recent.filter((path) => path !== relativePath)].slice(0, limit)
}
