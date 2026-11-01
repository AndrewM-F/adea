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
import { createEffect, createSignal, on, onCleanup } from 'solid-js'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
} from '../browser/command-core'
import type { DevRuntimeService } from '../platform'

export type LocationRef = Readonly<{
  rootId: string
  machine: string
  runtimeSessionId: string
}>

const POLL_MS = 4_000
const INITIAL_SIZE = { cols: 100, rows: 30 } as const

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

export function createLocationController(input: {
  runtime: DevRuntimeService
  scope: () => Scope | undefined
  location: () => LocationRef
}) {
  const [terminals, setTerminals] = createSignal<readonly TerminalRecord[]>([])
  const [harnesses, setHarnesses] = createSignal<readonly MachineHarness[]>([])
  const [selectedId, setSelectedId] = createSignal<string | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | undefined>()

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

  async function refresh(): Promise<void> {
    const ref = input.location()
    try {
      const page = (await send(devOperationMetadataFor_dev_terminal_list, {
        worktreeId: ref.rootId,
        runtimeSessionId: ref.runtimeSessionId,
        limit: 500,
      })) as { items: readonly TerminalRecord[] }
      if (!stillHere(ref)) return
      const live = page.items.filter((terminal) => terminal.state !== 'exited')
      setTerminals(live)
      const selected = selectedId()
      if (!selected || !live.some((terminal) => terminal.id === selected))
        setSelectedId(live.at(-1)?.id)
    } catch (caught) {
      if (stillHere(ref)) setError(failureMessage(caught, "Couldn't read this folder's terminals."))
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
    on(
      () => input.location().rootId,
      () => {
        setTerminals([])
        setHarnesses([])
        setSelectedId(undefined)
        setError(undefined)
        void refresh()
        void readHarnesses()
        const timer = setInterval(() => void refresh(), POLL_MS)
        onCleanup(() => clearInterval(timer))
      }
    )
  )

  async function open(
    metadata: BoundDevOperationMetadata,
    body: Record<string, unknown>,
    fallback: string
  ): Promise<void> {
    if (busy()) return
    const ref = input.location()
    setBusy(true)
    setError(undefined)
    try {
      const created = (await send(metadata, {
        rootId: ref.rootId,
        ...INITIAL_SIZE,
        ...body,
      })) as TerminalRecord
      if (!stillHere(ref)) return
      setSelectedId(created.id)
      await refresh()
    } catch (caught) {
      if (stillHere(ref)) setError(failureMessage(caught, fallback))
    } finally {
      setBusy(false)
    }
  }

  return {
    terminals,
    harnesses,
    selectedId,
    select: setSelectedId,
    busy,
    error,
    refresh,
    newTerminal: () =>
      open(devOperationMetadataFor_dev_machine_terminalCreate, {}, "Couldn't start a terminal."),
    launchHarness: (family: MachineHarness['family']) =>
      open(
        devOperationMetadataFor_dev_machine_harnessLaunch,
        { family },
        "Couldn't start that harness."
      ),
  }
}
