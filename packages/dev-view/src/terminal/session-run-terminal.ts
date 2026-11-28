// A session started from New session (or ⌘⌥T) runs its harness CLI as the program of a terminal
// the launch created (`attachTerminal`). That terminal is bound to the RUN, never recorded as the
// session's primary terminal, so a pane learnt it only from the launch's one reply. A pane that
// did not get that reply (the reply came after the pane moved on, the session was opened again, a
// stored layout came back without it) found no terminal at all and said "No terminal open" while
// the harness ran on. The session's live run names its terminal: an empty pane shows that one.
import type { DevCommand, DevReply, HarnessRun, PaneLeaf, Scope } from '@adea-ai/types/dev-runtime'
import { devOperationMetadataFor_dev_harness_runs } from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from '../browser/command-core'
import { isTerminalPlaceholderLeaf } from './terminal-close'

/** Run states whose process is still there to show. */
const LIVE_RUN_STATES: ReadonlySet<string> = new Set([
  'resolving',
  'starting',
  'working',
  'awaiting_input',
  'awaiting_approval',
])

type RunRow = Partial<Pick<HarnessRun, 'runtimeSessionId' | 'state' | 'terminalId' | 'startedAt'>>

/**
 * The terminal the session's newest run lives in, when that run is still live and was launched
 * into a terminal. An ended newest run names none, even when an older run had a terminal.
 */
export function liveRunTerminalId(
  runs: readonly RunRow[],
  runtimeSessionId: string
): string | undefined {
  let newest: RunRow | undefined
  for (const run of runs) {
    if (run.runtimeSessionId !== runtimeSessionId) continue
    // The host lists runs newest first; `startedAt` decides when both carry it.
    if (!newest || (run.startedAt && newest.startedAt && run.startedAt > newest.startedAt))
      newest = run
  }
  if (!newest || typeof newest.state !== 'string' || !LIVE_RUN_STATES.has(newest.state))
    return undefined
  return typeof newest.terminalId === 'string' && newest.terminalId !== ''
    ? newest.terminalId
    : undefined
}

/** Reads the session's newest runs (`dev.harness.runs`); a refused or failed read names none. */
export async function readSessionRunTerminal(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  runtimeSessionId: string
}): Promise<string | undefined> {
  try {
    const reply = await options.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_harness_runs, {
        scope: options.scope,
        body: { runtimeSessionId: options.runtimeSessionId, limit: 5 },
      })
    )
    if (!reply.ok) return undefined
    const items = (reply.value as { items?: unknown }).items
    return Array.isArray(items)
      ? liveRunTerminalId(items as RunRow[], options.runtimeSessionId)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * The pane that should show `terminalId`: none when a pane already shows it, else the "No
 * terminal open" pane (the close placeholder, or a pane bound to nothing while the session has no
 * primary terminal for it to show).
 */
export function paneToShowRunTerminal(input: {
  leaves: readonly PaneLeaf[]
  terminalId: string
  primaryTerminalId?: string
}): string | undefined {
  const terminals = input.leaves.filter((leaf) => leaf.pane === 'terminal')
  const shown = terminals.some(
    (leaf) =>
      !isTerminalPlaceholderLeaf(leaf) &&
      (leaf.resourceId ?? input.primaryTerminalId) === input.terminalId
  )
  if (shown) return undefined
  const placeholder = terminals.find(isTerminalPlaceholderLeaf)
  if (placeholder) return placeholder.id
  if (input.primaryTerminalId) return undefined
  return terminals.find((leaf) => leaf.resourceId === undefined)?.id
}
