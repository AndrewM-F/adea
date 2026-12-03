/*
 * The terminals of one session on a machine this computer controls directly (adea#315). Every
 * command carries the machine's own scope; the desktop adapter sends it there sealed, and the
 * machine runs it as if its own window had asked. Kept apart from the rendering so it is testable
 * without a DOM.
 */
import type { DevReply, Scope, TerminalRecord } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_session_create,
  devOperationMetadataFor_dev_terminal_create,
  devOperationMetadataFor_dev_terminal_list,
  devOperationMetadataFor_dev_worktree_list,
} from '@adea-ai/types/dev-runtime-operation-metadata'
import { createEffect, createSignal, untrack } from 'solid-js'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
} from '../browser/command-core'
import { reconcileTerminals } from '../locations/location-controller'
import type { DevRuntimeService } from '../platform'
import { createLatest, createPoll } from '../polling'

export type PeerSessionRef = Readonly<{
  machineId: string
  scope: Scope
  sessionId: string
  worktreeId: string
}>

const POLL_MS = 4_000
const key = (ref: PeerSessionRef) => `${ref.machineId}\u0000${ref.sessionId}`
const INITIAL_SIZE = { cols: 100, rows: 30 } as const

function failureMessage(error: unknown, fallback: string): string {
  const typed = (error as { error?: { message?: unknown } } | null)?.error
  return typeof typed?.message === 'string' && typed.message.length > 0 ? typed.message : fallback
}

async function send(
  runtime: Pick<DevRuntimeService, 'execute'>,
  scope: Scope,
  metadata: BoundDevOperationMetadata,
  body: Record<string, unknown>
): Promise<unknown> {
  const reply: DevReply = await runtime.execute(
    buildDevCommandFromMetadata(metadata, { scope, body })
  )
  if (!reply.ok) throw reply
  return reply.value
}

/**
 * Starts a session in a project on the machine, in the project's main checkout, and opens its
 * first terminal there. The machine decides the folder: it is the project's own on that machine.
 */
export async function startPeerSession(
  runtime: Pick<DevRuntimeService, 'execute'>,
  scope: Scope,
  projectId: string
): Promise<
  | Readonly<{ ok: true; sessionId: string; worktreeId: string; terminalId: string }>
  | Readonly<{ ok: false; message: string }>
> {
  try {
    const page = (await send(runtime, scope, devOperationMetadataFor_dev_worktree_list, {
      projectId,
      limit: 500,
    })) as { items: readonly Record<string, unknown>[] }
    const checkout =
      page.items.find((item) => item.kind === 'primary' && item.archived !== true) ??
      page.items.find((item) => item.archived !== true)
    if (!checkout || typeof checkout.id !== 'string' || typeof checkout.repoId !== 'string')
      return { ok: false, message: 'That project has no folder on the machine yet.' }
    const session = (await send(runtime, scope, devOperationMetadataFor_dev_session_create, {
      projectId,
      repoId: checkout.repoId,
      worktreeId: checkout.id,
    })) as { id: string; worktreeId: string }
    const terminal = (await send(runtime, scope, devOperationMetadataFor_dev_terminal_create, {
      runtimeSessionId: session.id,
      worktreeId: session.worktreeId,
      ...INITIAL_SIZE,
    })) as TerminalRecord
    return {
      ok: true,
      sessionId: session.id,
      worktreeId: session.worktreeId,
      terminalId: terminal.id,
    }
  } catch (caught) {
    return { ok: false, message: failureMessage(caught, "Couldn't start a session there.") }
  }
}

export function createPeerSessionController(input: {
  runtime: DevRuntimeService
  session: () => PeerSessionRef
}) {
  const [terminals, setTerminals] = createSignal<readonly TerminalRecord[]>([])
  const [selectedId, setSelectedId] = createSignal<string | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | undefined>()
  const [readError, setReadError] = createSignal<string | undefined>()

  // A reply for a session the person has since left is dropped.
  const stillHere = (ref: PeerSessionRef) => key(input.session()) === key(ref)
  const terminalRead = createLatest()

  async function refresh(): Promise<void> {
    const ref = input.session()
    const current = terminalRead.begin()
    try {
      const page = (await send(
        input.runtime,
        ref.scope,
        devOperationMetadataFor_dev_terminal_list,
        {
          runtimeSessionId: ref.sessionId,
          limit: 500,
        }
      )) as { items: readonly TerminalRecord[] }
      if (!current() || !stillHere(ref)) return
      setReadError(undefined)
      const live = reconcileTerminals(
        untrack(terminals),
        page.items.filter((terminal) => terminal.state !== 'exited')
      )
      if (live !== untrack(terminals)) setTerminals(live)
      const selected = selectedId()
      if (!selected || !live.some((terminal) => terminal.id === selected))
        setSelectedId(live.at(-1)?.id)
    } catch (caught) {
      if (current() && stillHere(ref))
        setReadError(failureMessage(caught, "Couldn't read this session's terminals."))
    }
  }

  createEffect(
    () => key(input.session()),
    () => {
      setTerminals([])
      setSelectedId(undefined)
      setError(undefined)
      setReadError(undefined)
      untrack(() => void refresh())
    }
  )
  createPoll(refresh, POLL_MS, { immediate: false })

  async function newTerminal(): Promise<void> {
    if (busy()) return
    const ref = input.session()
    setBusy(true)
    setError(undefined)
    try {
      const created = (await send(
        input.runtime,
        ref.scope,
        devOperationMetadataFor_dev_terminal_create,
        {
          runtimeSessionId: ref.sessionId,
          worktreeId: ref.worktreeId,
          ...INITIAL_SIZE,
        }
      )) as TerminalRecord
      if (!stillHere(ref)) return
      setSelectedId(created.id)
      await refresh()
    } catch (caught) {
      if (stillHere(ref)) setError(failureMessage(caught, "Couldn't start a terminal."))
    } finally {
      setBusy(false)
    }
  }

  return {
    terminals,
    selectedId,
    select: setSelectedId,
    busy,
    error: () => error() ?? readError(),
    refresh,
    newTerminal,
  }
}
