// A session started from New session (or ⌘⌥T) runs its harness CLI as the program of a terminal
// the launch created (`attachTerminal`). That terminal is bound to the RUN, never recorded as the
// session's primary terminal, so a pane learnt it only from the launch's one reply. A pane that
// did not get that reply (the reply came after the pane moved on, the session was opened again, a
// stored layout came back without it) found no terminal at all and said "No terminal open" while
// the harness ran on. The session's live run names its terminal: an empty pane shows that one.
import type { DevCommand, DevReply, HarnessRun, PaneLeaf, Scope } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_harness_inventory,
  devOperationMetadataFor_dev_harness_runs,
  devOperationMetadataFor_dev_terminal_list,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import { buildDevCommandFromMetadata } from '../browser/command-core'
import { listLeaves, replacePane, splitPaneFrom, type DevLayoutState } from '../layout/operations'
import { chatUiShowsAgent } from '../session-surface'
import { cliAgentForHarness, type CliAgent } from './agents'
import { isTerminalPlaceholderLeaf } from './terminal-close'

/** Run states whose process is still there to show. */
const LIVE_RUN_STATES: ReadonlySet<string> = new Set([
  'resolving',
  'starting',
  'working',
  'awaiting_input',
  'awaiting_approval',
])

type RunRow = Partial<
  Pick<
    HarnessRun,
    'runtimeSessionId' | 'state' | 'terminalId' | 'startedAt' | 'installationId' | 'alongside'
  >
>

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

/** The ids of the session's terminals whose process still runs, oldest first as the host lists them. */
export async function readSessionLiveTerminals(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  runtimeSessionId: string
}): Promise<string[]> {
  try {
    const reply = await options.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_terminal_list, {
        scope: options.scope,
        body: { runtimeSessionId: options.runtimeSessionId, limit: 50 },
      })
    )
    const items = reply.ok ? (reply.value as { items?: unknown }).items : undefined
    if (!Array.isArray(items)) return []
    return (items as { id?: unknown; runtimeSessionId?: unknown; state?: unknown }[]).flatMap(
      (item) =>
        typeof item.id === 'string' &&
        item.runtimeSessionId === options.runtimeSessionId &&
        (item.state === 'running' || item.state === 'detached')
          ? [item.id]
          : []
    )
  } catch {
    return []
  }
}

/**
 * The layout with a pane for every running terminal of the session, as far as `hasRoom` allows. One
 * already shown stays where it is. An empty pane is filled first, as is the session's own pane when
 * its primary terminal has ended and so has nothing to show.
 */
export function placeRunningTerminals(
  state: DevLayoutState,
  input: Readonly<{
    terminalIds: readonly string[]
    primaryTerminalId: string | undefined
    hasRoom(leafCount: number): boolean
    nextId(): number
    centerWidth: number
  }>
): DevLayoutState {
  const { terminalIds } = input
  const primaryTerminalId =
    input.primaryTerminalId !== undefined && terminalIds.includes(input.primaryTerminalId)
      ? input.primaryTerminalId
      : undefined
  let next = state
  for (const terminalId of terminalIds) {
    const leaves = listLeaves(next.center)
    const shown = leaves.some(
      (leaf) =>
        leaf.pane === 'terminal' &&
        !isTerminalPlaceholderLeaf(leaf) &&
        (leaf.resourceId ?? primaryTerminalId) === terminalId
    )
    if (shown) continue
    const id = input.nextId()
    const leaf: PaneLeaf = {
      kind: 'leaf',
      id: `dev-terminal-${id}`,
      pane: 'terminal',
      resourceId: terminalId,
    }
    const empty = leaves.find(
      (candidate) =>
        isTerminalPlaceholderLeaf(candidate) ||
        (candidate.pane === 'terminal' && !candidate.resourceId && !primaryTerminalId)
    )
    if (empty) next = replacePane(next, empty.id, leaf)
    else if (input.hasRoom(leaves.length))
      next = splitPaneFrom(next, {
        leaf,
        askedFrom: next.focusedLeafId,
        splitId: `dev-split-${id}`,
        centerWidth: input.centerWidth,
      })
  }
  return next
}

/**
 * The terminals of the live runs started beside the session's own (`alongside`: the launch menu's
 * agent for a new pane). Dev view kept them in memory only, so after an app restart a pane still
 * running one showed its TUI whatever Agent view said: the host's records name them again.
 */
export function liveAlongsideTerminals(
  runs: readonly RunRow[],
  runtimeSessionId: string
): string[] {
  return runs
    .filter(
      (run) =>
        run.runtimeSessionId === runtimeSessionId &&
        run.alongside === true &&
        typeof run.state === 'string' &&
        LIVE_RUN_STATES.has(run.state) &&
        typeof run.terminalId === 'string' &&
        run.terminalId !== ''
    )
    .map((run) => run.terminalId as string)
}

/** Reads the session's live runs started beside its own; a refused or failed read names none. */
export async function readSessionAlongsideTerminals(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  runtimeSessionId: string
}): Promise<string[]> {
  try {
    const reply = await options.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_harness_runs, {
        scope: options.scope,
        body: { runtimeSessionId: options.runtimeSessionId, limit: 20 },
      })
    )
    if (!reply.ok) return []
    const items = (reply.value as { items?: unknown }).items
    if (!Array.isArray(items)) return []
    const terminals = liveAlongsideTerminals(items as RunRow[], options.runtimeSessionId)
    if (terminals.length === 0) return []
    // Chat UI shows over these panes: one running an agent it cannot follow keeps its TUI.
    const inventory = await readInventory(options)
    return terminals.filter((terminalId) => {
      const agent = harnessAgentOfTerminal(items as RunRow[], inventory, terminalId)
      return agent === undefined || chatUiShowsAgent(agent.id)
    })
  } catch {
    return []
  }
}

async function readInventory(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
}): Promise<readonly InventoryRow[]> {
  const reply = await options.execute(
    buildDevCommandFromMetadata(devOperationMetadataFor_dev_harness_inventory, {
      scope: options.scope,
      body: {},
    })
  )
  const items = reply.ok ? (reply.value as { items?: unknown }).items : undefined
  return Array.isArray(items) ? (items as InventoryRow[]) : []
}

/** Run states a launch can start the agent again from. */
const ENDED_RUN_STATES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'disconnected',
])

/**
 * The ended run a pane can start again: the newest run in its terminal, or in the session's agent
 * pane (a shell takes that pane when the agent was the terminal's program) the session's newest
 * own run. None while that run is live, or while a live run holds the same conversation.
 */
export function endedRunOfPane(
  runs: readonly HarnessRun[],
  pane: Readonly<{ runtimeSessionId: string; terminalId: string | undefined; agentPane: boolean }>
): HarnessRun | undefined {
  // `startedAt` is ISO time: newest first.
  const own = runs
    .filter((run) => run.runtimeSessionId === pane.runtimeSessionId)
    .toSorted((left, right) => (right.startedAt ?? '').localeCompare(left.startedAt ?? ''))
  const last =
    (pane.terminalId === undefined
      ? undefined
      : own.find((run) => run.terminalId === pane.terminalId)) ??
    (pane.agentPane ? own.find((run) => run.alongside !== true) : undefined)
  if (!last || !ENDED_RUN_STATES.has(last.state)) return undefined
  const reopened = own.some(
    (run) =>
      LIVE_RUN_STATES.has(run.state) &&
      last.nativeConversationId !== undefined &&
      run.nativeConversationId === last.nativeConversationId
  )
  return reopened ? undefined : last
}

/** Reads the pane's ended run and its agent; a refused or failed read names none. */
export async function readEndedAgent(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  runtimeSessionId: string
  terminalId: string | undefined
  agentPane: boolean
}): Promise<Readonly<{ run: HarnessRun; agent: CliAgent }> | undefined> {
  try {
    const reply = await options.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_harness_runs, {
        scope: options.scope,
        body: { runtimeSessionId: options.runtimeSessionId, limit: 20 },
      })
    )
    const items = reply.ok ? (reply.value as { items?: unknown }).items : undefined
    const run = Array.isArray(items) ? endedRunOfPane(items as HarnessRun[], options) : undefined
    if (!run) return undefined
    const installation = (await readInventory(options)).find(
      (item) => item.id === run.installationId
    )
    if (typeof installation?.family !== 'string') return undefined
    return {
      run,
      agent: cliAgentForHarness(
        installation.family,
        typeof installation.displayName === 'string' ? installation.displayName : undefined
      ),
    }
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

const liveRunOfTerminal = (runs: readonly RunRow[], terminalId: string) =>
  runs.find(
    (run) =>
      run.terminalId === terminalId &&
      typeof run.state === 'string' &&
      LIVE_RUN_STATES.has(run.state)
  )

type InventoryRow = Readonly<{ id?: unknown; family?: unknown; displayName?: unknown }>

/**
 * The CLI agent a live run runs as the program of `terminalId` (a harness the host started into
 * that terminal, such as a new session's default harness), named by the installation's family.
 * Undefined for a terminal no live run is bound to, and for an installation the inventory does
 * not list.
 */
export function harnessAgentOfTerminal(
  runs: readonly RunRow[],
  inventory: readonly InventoryRow[],
  terminalId: string
): CliAgent | undefined {
  const run = liveRunOfTerminal(runs, terminalId)
  if (!run?.installationId) return undefined
  const installation = inventory.find((item) => item.id === run.installationId)
  if (typeof installation?.family !== 'string') return undefined
  return cliAgentForHarness(
    installation.family,
    typeof installation.displayName === 'string' ? installation.displayName : undefined
  )
}

/**
 * Reads which harness runs as the program of a terminal (`dev.harness.runs`, then
 * `dev.harness.inventory` for its family). A shell terminal, or a refused or failed read, names
 * none: the pane then finds agents from the command line as before.
 */
export async function readTerminalHarnessAgent(options: {
  execute: (command: DevCommand) => Promise<DevReply>
  scope: Scope
  runtimeSessionId: string
  terminalId: string
}): Promise<CliAgent | undefined> {
  try {
    const runs = await options.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_harness_runs, {
        scope: options.scope,
        body: { runtimeSessionId: options.runtimeSessionId, limit: 5 },
      })
    )
    if (!runs.ok) return undefined
    const runItems = (runs.value as { items?: unknown }).items
    if (!Array.isArray(runItems)) return undefined
    // Only a terminal a live run is bound to asks for the inventory.
    if (!liveRunOfTerminal(runItems as RunRow[], options.terminalId)?.installationId)
      return undefined
    const inventory = await options.execute(
      buildDevCommandFromMetadata(devOperationMetadataFor_dev_harness_inventory, {
        scope: options.scope,
        body: {},
      })
    )
    if (!inventory.ok) return undefined
    const items = (inventory.value as { items?: unknown }).items
    return Array.isArray(items)
      ? harnessAgentOfTerminal(runItems as RunRow[], items as InventoryRow[], options.terminalId)
      : undefined
  } catch {
    return undefined
  }
}

/**
 * What takes the pane of a terminal whose process exited on its own (`exit`, Ctrl+D, a harness the
 * host ran as the terminal's program quitting). A session always keeps a terminal, so there is no
 * ended screen: when the pane can start one, a shell takes its place (or, beside other terminal
 * panes, the pane closes; the workspace decides which). Without the right to start terminals the
 * pane can only say the terminal ended.
 */
export function afterTerminalEnded(input: { canStartShell: boolean }): 'shell' | 'ended' {
  return input.canStartShell ? 'shell' : 'ended'
}
