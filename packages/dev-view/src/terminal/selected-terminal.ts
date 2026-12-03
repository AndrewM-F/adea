// Application-owned selection resolution. No PTY is created or grant minted here.
import type {
  DevCommand,
  DevErrorCode,
  DevReply,
  DevRuntimePage,
  Scope,
  TerminalRecord,
} from '@adea-ai/types/dev-runtime'
import { decodeTerminalListReply } from '@adea-ai/types/dev-runtime-terminal'
import { devOperationMetadataFor_dev_terminal_list } from '@adea-ai/types/dev-runtime-operation-metadata'
import { buildDevCommandFromMetadata } from '../browser/command-core'

export type SelectedTerminalIdentity = Readonly<{
  runtimeSessionId: string
  worktreeId: string
  terminalId?: string
}>
export type SelectedTerminalResult =
  | Readonly<{ status: 'ready'; terminal: TerminalRecord }>
  | Readonly<{
      status: 'unavailable'
      reason: DevErrorCode
      /** The terminal is listed and its process has exited: asking again cannot bring it back. */
      ended?: true
    }>

const unavailable = (reason: DevErrorCode): SelectedTerminalResult => ({
  status: 'unavailable',
  reason,
})
const sameScope = (left: Scope, right: Scope) =>
  left.accountId === right.accountId &&
  left.workspaceId === right.workspaceId &&
  left.runtimeNodeId === right.runtimeNodeId

/** Resolve an explicit primary or split-leaf terminal within the selected session.
 * Scan the complete bounded listing to reject ambiguous identities. Selection
 * changes retire the caller's AbortSignal; pending replies cannot revive it.
 */
export async function resolveSelectedTerminal(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  selection: SelectedTerminalIdentity
  signal?: AbortSignal
}): Promise<SelectedTerminalResult> {
  const { scope, selection, signal } = options
  if (signal?.aborted) return unavailable('cancelled')
  if (!selection.terminalId || !selection.runtimeSessionId || !selection.worktreeId)
    return unavailable('not_found')
  let match: TerminalRecord | undefined
  let cursor: string | undefined
  const cursors = new Set<string>()
  try {
    for (let pageNumber = 0; pageNumber < 64; pageNumber++) {
      if (signal?.aborted) return unavailable('cancelled')
      const command = buildDevCommandFromMetadata(devOperationMetadataFor_dev_terminal_list, {
        scope,
        body: {
          runtimeSessionId: selection.runtimeSessionId,
          worktreeId: selection.worktreeId,
          limit: 500,
          ...(cursor ? { cursor } : {}),
        },
      })
      const reply = await options.execute(command)
      if (signal?.aborted) return unavailable('cancelled')
      if (
        reply.schemaVersion !== 1 ||
        reply.operation !== command.operation ||
        reply.requestId !== command.requestId
      )
        return unavailable('incompatible')
      // Preserve the explicit bound result before the canonical DTO decoder
      // rejects the page. All remaining reply/record shape checks belong to it.
      if (
        reply.ok &&
        Array.isArray((reply.value as { items?: unknown })?.items) &&
        (reply.value as { items: unknown[] }).items.length > 500
      )
        return unavailable('limit_exceeded')
      // Keep a cancellation point before validation publishes a late reply.
      await Promise.resolve()
      if (signal?.aborted) return unavailable('cancelled')
      const decoded = decodeTerminalListReply(reply)
      if (!decoded.ok) return unavailable(decoded.error.code)
      const page = decoded.value as DevRuntimePage<TerminalRecord>
      for (const terminal of page.items) {
        if (
          !sameScope(terminal.scope, scope) ||
          terminal.runtimeSessionId !== selection.runtimeSessionId ||
          terminal.worktreeId !== selection.worktreeId
        )
          return unavailable('identity_mismatch')
        if (terminal.id !== selection.terminalId) continue
        if (match) return unavailable('incompatible')
        match = terminal
      }
      if (page.nextCursor === undefined) {
        if (!match) return unavailable('not_found')
        if (match.state === 'exited')
          return { status: 'unavailable', reason: 'unavailable', ended: true }
        if ((match.state !== 'running' && match.state !== 'detached') || match.health === 'faulted')
          return unavailable('unavailable')
        return { status: 'ready', terminal: match }
      }
      if (
        typeof page.nextCursor !== 'string' ||
        page.nextCursor.length === 0 ||
        cursors.has(page.nextCursor)
      )
        return unavailable('incompatible')
      cursor = page.nextCursor
      cursors.add(cursor)
    }
    return unavailable('limit_exceeded')
  } catch {
    return unavailable(signal?.aborted ? 'cancelled' : 'incompatible')
  }
}

/** How many resolved terminals a runtime remembers for instant reselection. */
const REMEMBERED_TERMINALS = 64
const rememberedByRuntime = new WeakMap<object, Map<string, TerminalRecord>>()

/**
 * The terminal a pane last resolved for this identity on this runtime, so switching back to a
 * session shows its terminal at once while the record is checked again behind it. Switching
 * sessions used to wait for a full `dev.terminal.list` scan before the pane drew anything.
 */
export function rememberedTerminal(runtime: object, identity: string): TerminalRecord | undefined {
  return rememberedByRuntime.get(runtime)?.get(identity)
}

export function rememberTerminal(runtime: object, identity: string, terminal: TerminalRecord) {
  let remembered = rememberedByRuntime.get(runtime)
  if (!remembered) {
    remembered = new Map()
    rememberedByRuntime.set(runtime, remembered)
  }
  remembered.delete(identity)
  remembered.set(identity, terminal)
  if (remembered.size > REMEMBERED_TERMINALS) {
    const oldest = remembered.keys().next().value
    if (oldest !== undefined) remembered.delete(oldest)
  }
}

export function forgetTerminal(runtime: object, identity: string) {
  rememberedByRuntime.get(runtime)?.delete(identity)
}

/** The key a pane remembers its terminal by: scope, session, worktree and terminal. */
export function terminalIdentity(
  scope: Scope,
  selection: Readonly<{ runtimeSessionId: string; worktreeId: string; terminalId?: string }>
): string {
  return `${scope.accountId}/${scope.workspaceId}/${scope.runtimeNodeId}|${selection.runtimeSessionId}|${selection.worktreeId}|${selection.terminalId ?? ''}`
}

const prefetching = new Set<string>()

/**
 * Resolves a session's primary terminal ahead of a likely switch (a hover or focus on its row or
 * tab), so the pane opens on it at once. Never mints a grant or opens a stream; a terminal that is
 * not ready is not remembered.
 */
export async function prefetchSessionTerminal(options: {
  runtime: Readonly<{ execute: (command: DevCommand) => Promise<DevReply> }>
  scope: Scope
  selection: Readonly<{ runtimeSessionId: string; worktreeId: string; terminalId: string }>
}): Promise<void> {
  const identity = terminalIdentity(options.scope, options.selection)
  if (rememberedTerminal(options.runtime, identity) || prefetching.has(identity)) return
  prefetching.add(identity)
  try {
    const result = await resolveSelectedTerminal({
      execute: (command) => options.runtime.execute(command),
      scope: options.scope,
      selection: options.selection,
    })
    if (result.status === 'ready') rememberTerminal(options.runtime, identity, result.terminal)
  } finally {
    prefetching.delete(identity)
  }
}
