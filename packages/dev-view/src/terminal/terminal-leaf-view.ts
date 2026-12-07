/*
 * What a center terminal leaf shows, reduced to plain identity values.
 *
 * The leaf renderer runs inside a reactive child of the layout. Reading the
 * selection, the session record and the scope there directly meant every
 * projection reload (after any sidebar mutation, a rename, a restore, a cloud
 * project-list change) re-ran the renderer and created a new
 * RuntimeTerminalPane, which re-listed, re-attached and replayed the whole
 * scrollback. The renderer now keys on this view, compared structurally.
 */
import type { PaneLeaf, Scope } from '@adea-ai/types/dev-runtime'

import { isTerminalPlaceholderLeaf } from './terminal-close'

export type TerminalLeafView =
  | Readonly<{ kind: 'no-runtime' | 'no-session' | 'no-worktree' | 'placeholder' | 'unbound' }>
  | Readonly<{
      kind: 'terminal'
      scope: Scope
      runtimeSessionId: string
      worktreeId: string
      terminalId: string | undefined
    }>

export type TerminalLeafInput = Readonly<{
  scope: Scope | undefined
  runtimeSessionId: string
  worktreeId: string | undefined
  /** The leaf is the closed-terminal placeholder. */
  placeholder: boolean
  /** The terminal the leaf is bound to, when it is bound. */
  resourceId: string | undefined
  /** The leaf is the first terminal leaf with no terminal bound. */
  firstUnbound: boolean
  /** The selected session's primary terminal; read only for the first unbound leaf. */
  primaryTerminalId: () => string | undefined
}>

export function resolveTerminalLeafView(input: TerminalLeafInput): TerminalLeafView {
  const { scope, runtimeSessionId, worktreeId } = input
  if (!scope) return { kind: 'no-runtime' }
  // With no session the center is the placeholder, not a terminal.
  if (!runtimeSessionId) return { kind: 'no-session' }
  if (!worktreeId) return { kind: 'no-worktree' }
  if (input.placeholder) return { kind: 'placeholder' }
  const unbound = input.resourceId === undefined && input.firstUnbound
  const terminalId = input.resourceId ?? (unbound ? input.primaryTerminalId() : undefined)
  // A session whose primary terminal does not exist yet (a new session starts
  // preparing with none) offers a new terminal instead of an empty pane.
  if (terminalId === undefined && unbound) return { kind: 'unbound' }
  return { kind: 'terminal', scope, runtimeSessionId, worktreeId, terminalId }
}

const sameScope = (left: Scope, right: Scope): boolean =>
  left === right ||
  (left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId)

export function sameTerminalLeafView(previous: TerminalLeafView, next: TerminalLeafView): boolean {
  if (previous === next) return true
  if (previous.kind !== next.kind) return false
  if (previous.kind !== 'terminal' || next.kind !== 'terminal') return true
  return (
    sameScope(previous.scope, next.scope) &&
    previous.runtimeSessionId === next.runtimeSessionId &&
    previous.worktreeId === next.worktreeId &&
    previous.terminalId === next.terminalId
  )
}

type SessionBinding = Readonly<{
  id: string
  worktreeId?: string
  terminalId?: string
  generation?: number
  state: string
}>

/**
 * A projection reload hands back a new record for the same session; only the
 * fields the panes bind to (worktree, primary terminal, generation, state)
 * count as a change.
 */
export function sameSessionBinding<T extends SessionBinding>(
  previous: T | undefined,
  next: T | undefined
): boolean {
  return (
    previous === next ||
    (previous !== undefined &&
      next !== undefined &&
      previous.id === next.id &&
      previous.worktreeId === next.worktreeId &&
      previous.terminalId === next.terminalId &&
      previous.generation === next.generation &&
      previous.state === next.state)
  )
}

/**
 * Whether the session's run terminal should be looked for now, as a key that changes when the
 * session's run may have changed; undefined when not. Never while the session's saved layout is
 * still loading: the pane on screen is then the default one, and binding the run's terminal into
 * it was stored over the saved layout as an edit, so a relaunch lost its split panes (#344 Q11).
 */
export function runTerminalLookupKey(input: {
  runtimeSessionId: string
  record: Readonly<{ terminalId?: string; generation?: number; state: string }>
  leaves: readonly PaneLeaf[]
  /** The session's stored layout is still being read. */
  layoutLoading: boolean
}): string | undefined {
  if (input.layoutLoading) return undefined
  const empty = input.leaves.some(
    (leaf) =>
      leaf.pane === 'terminal' &&
      (isTerminalPlaceholderLeaf(leaf) ||
        (leaf.resourceId === undefined && !input.record.terminalId))
  )
  if (!empty) return undefined
  // The record's generation and state move when a run starts or ends: each asks again. A key, so
  // a layout change that leaves the pane empty does not read the runs again.
  return `${input.runtimeSessionId}\u0000${input.record.generation ?? ''}\u0000${input.record.state}`
}
