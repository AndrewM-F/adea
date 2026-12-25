/*
 * One file open in two editor panes is one document, as in Zed: an edit in either pane shows in
 * the other, a save in either leaves both clean against the same disk identity, and a reload in
 * either reloads both. Each open editor joins the file's group by key; CodeMirror changes travel
 * as change sets, so cursors in the other pane map through them.
 */
import type { ChangeSet } from '@codemirror/state'

import type { EditorDocument } from './editor-document'

/** What an editor holds of a file. A pane that starts from another pane's text, or from a draft,
 *  takes all of it: unsaved text belongs to the file as it was then, not as it is on disk now. */
export type DocumentHold<Identity> = Readonly<{
  text: string
  /** The file `text` was made from: its line endings, byte order mark and final newline. */
  document: EditorDocument
  /** The text last loaded or saved. */
  savedText: string | undefined
  /** The identity the next save has to find on disk. */
  identity: Identity
  conflict: boolean
  dirty: boolean
}>

export type DocumentPeer<Identity> = Readonly<{
  /** Undefined while the peer shows no text (loading, read-only). */
  held(): DocumentHold<Identity> | undefined
  applyChanges(changes: ChangeSet): void
  /** Another pane put this on screen in place of what it had. */
  shown(hold: DocumentHold<Identity>): void
  /** Another pane saved `text`. */
  saved(text: string, identity: Identity): void
}>

export type DocumentMembership<Identity> = Readonly<{
  /** What another pane shows for the same file, if any. */
  existing(): DocumentHold<Identity> | undefined
  changed(changes: ChangeSet): void
  show(hold: DocumentHold<Identity>): void
  saved(text: string, identity: Identity): void
  leave(): void
}>

/** Names a file's document: the runtime's scope, then the worktree or guest that holds it. */
export function editorDocumentKey(
  scope: Readonly<{ accountId: string; workspaceId: string; runtimeNodeId: string }> | undefined,
  file: Readonly<{ worktreeId: string; relativePath: string; guestSessionId?: string | undefined }>
): string {
  return [
    scope?.accountId ?? '',
    scope?.workspaceId ?? '',
    scope?.runtimeNodeId ?? '',
    file.guestSessionId ?? file.worktreeId,
    file.relativePath,
  ].join('\u0000')
}

/** The save in progress for each file, whichever pane started it. */
const saves = new Map<string, Promise<void>>()

/**
 * Runs one save of a file at a time: two at once pin the same identity, and the host refuses the
 * second as if another program had written the file. `waited` tells the save it was not the first,
 * so the one before may have written its text already.
 */
export async function saveInTurn(
  key: string,
  save: (waited: boolean) => Promise<void>
): Promise<void> {
  const before = saves.get(key)
  const mine = (async () => {
    await before
    await save(before !== undefined)
  })()
  const settled = mine.catch(() => undefined)
  saves.set(key, settled)
  try {
    await mine
  } finally {
    if (saves.get(key) === settled) saves.delete(key)
  }
}

/** Resolves when no save of the file is in progress. */
export async function savesSettled(key: string): Promise<void> {
  await saves.get(key)
}

const groups = new Map<string, Set<DocumentPeer<unknown>>>()

export function joinDocument<Identity>(
  key: string,
  peer: DocumentPeer<Identity>
): DocumentMembership<Identity> {
  let group = groups.get(key)
  if (!group) {
    group = new Set()
    groups.set(key, group)
  }
  const members = group as Set<DocumentPeer<Identity>>
  const others = () => [...members].filter((member) => member !== peer)
  members.add(peer)
  return {
    existing: () => {
      for (const other of others()) {
        const hold = other.held()
        if (hold) return hold
      }
      return undefined
    },
    changed: (changes) => {
      for (const other of others()) other.applyChanges(changes)
    },
    show: (hold) => {
      for (const other of others()) other.shown(hold)
    },
    saved: (text, identity) => {
      for (const other of others()) other.saved(text, identity)
    },
    leave: () => {
      members.delete(peer)
      if (members.size === 0) groups.delete(key)
    },
  }
}

/** What the open editors hold of a file, if any shows it. */
export function heldDocument(key: string): DocumentHold<unknown> | undefined {
  for (const peer of groups.get(key) ?? []) {
    const hold = peer.held()
    if (hold) return hold
  }
  return undefined
}

/** How many panes hold a file (tests and diagnostics). */
export function documentPeerCount(key: string): number {
  return groups.get(key)?.size ?? 0
}
