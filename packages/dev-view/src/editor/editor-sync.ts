/*
 * One file open in two editor panes is one document, as in Zed: an edit in either pane shows in
 * the other, a save in either leaves both clean against the same disk identity, and a reload in
 * either reloads both. Each open editor joins the file's group by key; CodeMirror changes travel
 * as change sets, so cursors in the other pane map through them.
 */
import type { ChangeSet } from '@codemirror/state'

type DocumentBaseline<Identity> = Readonly<{
  /** The text now on disk (after a save or a reload). */
  text: string
  identity: Identity
  kind: 'saved' | 'reloaded'
}>

export type DocumentPeer<Identity> = Readonly<{
  /** The peer's current text, which a newly opened pane starts from; undefined while loading. */
  text(): string | undefined
  /** The disk identity that text was read or saved at, which a newly opened pane saves against. */
  identity?(): Identity
  applyChanges(changes: ChangeSet): void
  baselineChanged(baseline: DocumentBaseline<Identity>): void
}>

export type DocumentMembership<Identity> = Readonly<{
  /** Another pane's loaded peer for the same file, if any. */
  existing(): DocumentPeer<Identity> | undefined
  changed(changes: ChangeSet): void
  baseline(baseline: DocumentBaseline<Identity>): void
  leave(): void
}>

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
    existing: () => others().find((other) => other.text() !== undefined),
    changed: (changes) => {
      for (const other of others()) other.applyChanges(changes)
    },
    baseline: (baseline) => {
      for (const other of others()) other.baselineChanged(baseline)
    },
    leave: () => {
      members.delete(peer)
      if (members.size === 0) groups.delete(key)
    },
  }
}

/** How many panes hold a file (tests and diagnostics). */
export function documentPeerCount(key: string): number {
  return groups.get(key)?.size ?? 0
}
