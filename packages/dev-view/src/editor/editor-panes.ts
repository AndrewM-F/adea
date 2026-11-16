/*
 * Editor panes (dev view): every editor leaf in the center split keeps its own tabs, as in Zed.
 * A file opens in the editor pane the person last worked in; "Open to the side" and splitting an
 * editor pane start a second pane. Pure state: the workspace entry owns it and the layout owns
 * which leaves exist. A copied tab is not proof that its document has loaded in another pane.
 */
import {
  EMPTY_EDITOR_TABS,
  activeEditorTab,
  requiresEditorDiscard,
  type EditorTab,
  type EditorTabsState,
} from './editor-tabs'

export type EditorPanesState = Readonly<{
  panes: Readonly<Record<string, EditorTabsState>>
  /** The editor leaf the person last focused; plain opens land here. */
  lastLeafId: string | undefined
}>

export const EMPTY_EDITOR_PANES: EditorPanesState = { panes: {}, lastLeafId: undefined }

export function editorPaneTabs(state: EditorPanesState, leafId: string): EditorTabsState {
  return state.panes[leafId] ?? EMPTY_EDITOR_TABS
}

/** Applies a tab change to one pane. */
export function updateEditorPane(
  state: EditorPanesState,
  leafId: string,
  change: (tabs: EditorTabsState) => EditorTabsState
): EditorPanesState {
  const before = editorPaneTabs(state, leafId)
  const after = change(before)
  if (after === before && leafId in state.panes) return state
  return { ...state, panes: { ...state.panes, [leafId]: after } }
}

/** Forgets a pane whose leaf closed. */
export function dropEditorPane(state: EditorPanesState, leafId: string): EditorPanesState {
  if (!(leafId in state.panes) && state.lastLeafId !== leafId) return state
  const { [leafId]: _dropped, ...panes } = state.panes
  const remaining = Object.keys(panes)
  return {
    panes,
    lastLeafId: state.lastLeafId === leafId ? remaining[remaining.length - 1] : state.lastLeafId,
  }
}

/** Keeps only the panes whose leaves are still in the layout. */
export function pruneEditorPanes(
  state: EditorPanesState,
  liveLeafIds: readonly string[]
): EditorPanesState {
  const live = new Set(liveLeafIds)
  let next = state
  for (const leafId of Object.keys(state.panes))
    if (!live.has(leafId)) next = dropEditorPane(next, leafId)
  if (next.lastLeafId !== undefined && !live.has(next.lastLeafId))
    next = { ...next, lastLeafId: undefined }
  return next
}

/** Remembers the editor pane the person moved into. */
export function focusEditorPane(state: EditorPanesState, leafId: string): EditorPanesState {
  return state.lastLeafId === leafId ? state : { ...state, lastLeafId: leafId }
}

/**
 * The editor leaf a plain open lands in: the focused leaf when it is an editor, else the one last
 * focused, else the first editor leaf; undefined when there is none and a pane must open.
 */
export function targetEditorLeaf(
  state: EditorPanesState,
  focusedLeafId: string | undefined,
  editorLeafIds: readonly string[]
): string | undefined {
  if (focusedLeafId !== undefined && editorLeafIds.includes(focusedLeafId)) return focusedLeafId
  if (state.lastLeafId !== undefined && editorLeafIds.includes(state.lastLeafId))
    return state.lastLeafId
  return editorLeafIds[0]
}

/** A new pane split off `fromLeafId` shows the same file, kept (not a preview), as in Zed. */
export function splitEditorPane(
  state: EditorPanesState,
  fromLeafId: string,
  newLeafId: string
): EditorPanesState {
  const active = activeEditorTab(editorPaneTabs(state, fromLeafId))
  const tabs: EditorTabsState = active
    ? { tabs: [copyTab(active)], activeKey: active.key }
    : EMPTY_EDITOR_TABS
  return { panes: { ...state.panes, [newLeafId]: tabs }, lastLeafId: newLeafId }
}

function copyTab(tab: EditorTab): EditorTab {
  // The reveal stays behind: the copy opens where the shared position memory puts it.
  return { key: tab.key, file: tab.file, preview: false, dirty: tab.dirty }
}

/** The first dirty tab in `leafId`; another pane's tab may still be loading. */
export function unsavedOnlyIn(state: EditorPanesState, leafId: string): EditorTab | undefined {
  return editorPaneTabs(state, leafId).tabs.find(requiresEditorDiscard)
}

/** The first pane and tab holding unsaved edits, to show before closing every pane. */
export function firstUnsaved(
  state: EditorPanesState,
  leafIds?: readonly string[]
): Readonly<{ leafId: string; key: string }> | undefined {
  for (const [leafId, tabs] of Object.entries(state.panes)) {
    if (leafIds && !leafIds.includes(leafId)) continue
    const tab = tabs.tabs.find((candidate) => candidate.dirty)
    if (tab) return { leafId, key: tab.key }
  }
  return undefined
}

/** The file in front of the person: the active tab of the editor pane last focused. */
export function activeEditorPaneTab(state: EditorPanesState): EditorTab | undefined {
  if (state.lastLeafId === undefined) return undefined
  return activeEditorTab(editorPaneTabs(state, state.lastLeafId))
}
