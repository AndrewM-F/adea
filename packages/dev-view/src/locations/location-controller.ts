/*
 * The terminals of one location: an approved folder on an SSH machine. A location has no project
 * session, so everything here is a typed dev.machine.* or dev.terminal.* operation bound to the
 * root; the harness is named by family and Adea finds the program on the machine. State shown for a
 * terminal is only what its program reported over OSC 7501. Kept apart from the rendering so it is
 * testable without a DOM.
 */
import type {
  DevError,
  DevReply,
  MachineHarness,
  Scope,
  TerminalAgentStatus,
  TerminalRecord,
} from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_machine_harnessLaunch,
  devOperationMetadataFor_dev_machine_harnesses,
  devOperationMetadataFor_dev_machine_terminalCreate,
  devOperationMetadataFor_dev_terminal_list,
} from '@adea-ai/types/dev-runtime-operation-metadata'
import { createEffect, createSignal, untrack } from 'solid-js'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
} from '../browser/command-core'
import { machineStatusFor } from '../machines/machine-status'
import type { DevRuntimeService } from '../platform'
import { createLatest, createPoll } from '../polling'

export type LocationRef = Readonly<{
  rootId: string
  machine: string
  runtimeSessionId: string
}>

const POLL_MS = 4_000
const INITIAL_SIZE = { cols: 100, rows: 30 } as const
/** A harness gone this soon after it started exited on its own: the person is told (adea#349). */
const QUICK_EXIT_MS = 20_000

/** Each machine harness family's name, as the folder's toolbar and messages say it. */
export const MACHINE_HARNESS_LABEL = {
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  opencode: 'OpenCode',
  'cursor-agent': 'Cursor',
  'kiro-cli': 'Kiro',
  devin: 'Devin',
  hermes: 'Hermes',
  kilo: 'Kilo',
  gemini: 'Gemini CLI',
  qwen: 'Qwen Code',
  goose: 'Goose',
  copilot: 'Copilot CLI',
  auggie: 'Auggie',
} as const satisfies Record<MachineHarness['family'], string>

function failureMessage(error: unknown, fallback: string): string {
  const typed = (error as { error?: DevError } | null)?.error
  return typeof typed?.message === 'string' && typed.message.length > 0 ? typed.message : fallback
}

/** One word for what a terminal's program reported, or nothing when it reported nothing. */
export function terminalStatusLabel(status: TerminalAgentStatus | undefined): string | undefined {
  if (!status) return undefined
  if (status.state === 'blocked') return status.kind ? `Needs you (${status.kind})` : 'Needs you'
  return { idle: 'Idle', working: 'Working', done: 'Done', error: 'Error' }[status.state]
}

/**
 * The next terminal list, reusing each previous record whose data did not change, and the
 * previous array itself when nothing changed: a poll that observed the same terminals is not a
 * change, so nothing re-renders. Terminals already listed keep their places and new ones follow:
 * the buttons are named by position ("Terminal 1"), so a host that listed them in another order
 * renamed them and moved another button under the person's click (adea#346).
 */
export function reconcileTerminals(
  previous: readonly TerminalRecord[],
  next: readonly TerminalRecord[]
): readonly TerminalRecord[] {
  const byId = new Map(previous.map((terminal) => [terminal.id, terminal]))
  const place = new Map(previous.map((terminal, index) => [terminal.id, index]))
  const ordered = next
    .map((terminal, index) => ({ terminal, index }))
    .toSorted(
      (left, right) =>
        (place.get(left.terminal.id) ?? previous.length + left.index) -
        (place.get(right.terminal.id) ?? previous.length + right.index)
    )
    .map(({ terminal }) => terminal)
  let changed = previous.length !== next.length
  const merged = ordered.map((terminal, index) => {
    const known = byId.get(terminal.id)
    const kept = known && JSON.stringify(known) === JSON.stringify(terminal) ? known : terminal
    if (kept !== previous[index]) changed = true
    return kept
  })
  return changed ? merged : previous
}

export function createLocationController(input: {
  runtime: DevRuntimeService
  scope: () => Scope | undefined
  location: () => LocationRef
  now?: () => number
}) {
  const now = input.now ?? Date.now
  /** The harness started last in this folder, until it has run past a quick exit. */
  let started: { id: string; family: MachineHarness['family']; at: number } | undefined
  const [terminals, setTerminals] = createSignal<readonly TerminalRecord[]>([])
  const [harnesses, setHarnesses] = createSignal<readonly MachineHarness[]>([])
  const [selectedId, setSelectedId] = createSignal<string | undefined>()
  /**
   * Counts the person's picks of a terminal. A start that lands after the person picked another
   * terminal meanwhile does not take the front from it: a harness launch that answered late (a
   * busy machine) once pulled OpenCode back over the Terminal 1 just clicked, and the next command
   * typed went to OpenCode (adea#341).
   */
  let picks = 0
  /** List reads in a row that did not list the terminal in front. */
  let missedSelected = 0
  const pick = (terminalId: string | undefined) => {
    picks += 1
    setSelectedId(terminalId)
  }
  /** The folders with a start on its way: one machine's slow answer holds up no other folder. */
  const [starting, setStarting] = createSignal<ReadonlySet<string>>(new Set())
  const busy = () => starting().has(input.location().rootId)
  // A failed start stays until the next start; a failed read of the list clears on the next good read.
  const [error, setError] = createSignal<string | undefined>()
  const [readError, setReadError] = createSignal<string | undefined>()

  async function send(
    metadata: BoundDevOperationMetadata,
    body: Record<string, unknown>
  ): Promise<unknown> {
    const scope = input.scope()
    if (!scope) throw new Error('no runtime scope')
    const reply: DevReply = await input.runtime.execute(
      buildDevCommandFromMetadata(metadata, { scope, body })
    )
    if (!reply.ok) throw reply
    return reply.value
  }

  // A reply for a location the person has since left is dropped.
  const stillHere = (ref: LocationRef) => input.location().rootId === ref.rootId

  // Of overlapping list reads (the poll, a read after a create) only the newest lands.
  const terminalRead = createLatest()

  async function refresh(): Promise<void> {
    const ref = input.location()
    const current = terminalRead.begin()
    try {
      const page = (await send(devOperationMetadataFor_dev_terminal_list, {
        worktreeId: ref.rootId,
        runtimeSessionId: ref.runtimeSessionId,
        limit: 500,
      })) as { items: readonly TerminalRecord[] }
      if (!current() || !stillHere(ref)) return
      setReadError(undefined)
      const live = reconcileTerminals(
        untrack(terminals),
        page.items.filter((terminal) => terminal.state !== 'exited')
      )
      // A harness that ends right after it started (a stale server holding its port, a broken
      // install) would just vanish; say so, so the tab does not close without a word.
      if (started) {
        const launched = started
        if (now() - launched.at > QUICK_EXIT_MS) started = undefined
        else if (!live.some((terminal) => terminal.id === launched.id)) {
          started = undefined
          setError(
            `${MACHINE_HARNESS_LABEL[launched.family]} exited right after it started. Open a terminal here and run it to see why.`
          )
        }
      }
      // An unchanged list keeps its array, so the toolbar's buttons (and focus on them) stay put.
      if (live !== untrack(terminals)) setTerminals(live)
      // The terminal in front leaves it only when two reads in a row no longer list it: one read
      // that missed it (a list rebuilt while the machine was busy) moved the front to the newest
      // terminal under the person's typing (adea#341).
      const selected = selectedId()
      const listed = selected !== undefined && live.some((terminal) => terminal.id === selected)
      missedSelected = listed || !selected ? 0 : missedSelected + 1
      if (!selected || missedSelected >= 2) {
        missedSelected = 0
        setSelectedId(live.at(-1)?.id)
      }
    } catch (caught) {
      if (current() && stillHere(ref))
        setReadError(failureMessage(caught, "Couldn't read this folder's terminals."))
    }
  }

  async function readHarnesses(): Promise<void> {
    const ref = input.location()
    try {
      const page = (await send(devOperationMetadataFor_dev_machine_harnesses, {
        machine: ref.machine,
      })) as { items: readonly MachineHarness[] }
      if (stillHere(ref)) setHarnesses(page.items)
    } catch {
      // A machine that cannot be reached offers no harness; terminals report their own error.
      if (stillHere(ref)) setHarnesses([])
    }
  }

  createEffect(
    () => input.location().rootId,
    () => {
      setTerminals([])
      setHarnesses([])
      started = undefined
      setSelectedId(undefined)
      missedSelected = 0
      setError(undefined)
      setReadError(undefined)
      // The reads take the location as it is now; they are not dependencies of this effect.
      untrack(() => {
        void refresh()
        void readHarnesses()
      })
    }
  )

  // The poll reaches a remote machine, so it runs only while the window is visible; coming back
  // after a missed interval reads at once. The location effect above does the first read.
  createPoll(refresh, POLL_MS, { immediate: false })

  async function open(
    metadata: BoundDevOperationMetadata,
    body: Record<string, unknown>,
    fallback: string,
    family?: MachineHarness['family']
  ): Promise<void> {
    if (busy()) return
    const ref = input.location()
    const startedAt = Date.now()
    const picksBefore = picks
    setStarting((roots) => new Set(roots).add(ref.rootId))
    setError(undefined)
    try {
      const created = (await send(metadata, {
        rootId: ref.rootId,
        ...INITIAL_SIZE,
        ...body,
      })) as TerminalRecord
      if (!stillHere(ref)) return
      started = family ? { id: created.id, family, at: now() } : undefined
      if (picks === picksBefore) setSelectedId(created.id)
      await refresh()
    } catch (caught) {
      // The runtime refused because the machine is offline: every surface shows that at once.
      const scope = input.scope()
      if (scope && (caught as { error?: DevError } | null)?.error?.code === 'remote_unavailable')
        machineStatusFor(scope).observeOne(ref.machine, 'unreachable', startedAt)
      if (stillHere(ref)) setError(failureMessage(caught, fallback))
    } finally {
      setStarting((roots) => new Set([...roots].filter((root) => root !== ref.rootId)))
    }
  }

  return {
    terminals,
    harnesses,
    selectedId,
    select: pick,
    busy,
    error: () => error() ?? readError(),
    refresh,
    newTerminal: () =>
      open(devOperationMetadataFor_dev_machine_terminalCreate, {}, "Couldn't start a terminal."),
    launchHarness: (family: MachineHarness['family']) =>
      open(
        devOperationMetadataFor_dev_machine_harnessLaunch,
        { family },
        "Couldn't start that harness.",
        family
      ),
  }
}
