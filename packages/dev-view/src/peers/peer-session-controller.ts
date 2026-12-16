/*
 * The terminals of one session on a machine this computer controls directly (adea#315). Every
 * command carries the machine's own scope; the desktop adapter sends it there sealed, and the
 * machine runs it as if its own window had asked. Kept apart from the rendering so it is testable
 * without a DOM.
 */
import type { DevReply, Scope, TerminalRecord, Worktree } from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_session_create,
  devOperationMetadataFor_dev_terminal_create,
  devOperationMetadataFor_dev_terminal_list,
  devOperationMetadataFor_dev_worktree_create,
  devOperationMetadataFor_dev_worktree_list,
} from '@adea-ai/types/dev-runtime-operation-metadata'
import { createEffect, createSignal, onCleanup, untrack } from 'solid-js'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
} from '../browser/command-core'
import { createCurrentSignal } from '../current-signal'
import { reconcileTerminals } from '../locations/location-controller'
import type { DevRuntimeService } from '../platform'
import { createLatest, createPoll } from '../polling'
import { runtimePrerequisitePort } from '../prerequisites/client'

export type PeerSessionRef = Readonly<{
  machineId: string
  scope: Scope
  sessionId: string
  worktreeId: string
}>

const POLL_MS = 4_000
const key = (ref: PeerSessionRef) =>
  JSON.stringify([
    ref.machineId,
    ref.scope.accountId,
    ref.scope.workspaceId,
    ref.scope.runtimeNodeId,
    ref.sessionId,
    ref.worktreeId,
  ])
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
 * Starts a session and opens its first terminal on the owning machine. Worktree mode asks
 * that machine to create the checkout before starting the session.
 */
export async function startPeerSession(
  runtime: Pick<DevRuntimeService, 'execute'>,
  scope: Scope,
  projectId: string,
  mode?: 'local' | 'worktree' | 'sandbox'
): Promise<
  | Readonly<{ ok: true; sessionId: string; worktreeId: string; terminalId: string }>
  | Readonly<{ ok: false; message: string }>
> {
  try {
    const page = (await send(runtime, scope, devOperationMetadataFor_dev_worktree_list, {
      projectId,
      limit: 500,
    })) as { items: readonly Worktree[] }
    const primary = page.items.find((item) => item.kind === 'primary' && !item.archived)
    const checkout =
      primary ?? (mode === undefined ? page.items.find((item) => !item.archived) : undefined)
    if (!checkout || typeof checkout.id !== 'string' || typeof checkout.repoId !== 'string')
      return { ok: false, message: 'That project has no folder on the machine yet.' }
    if (mode === 'sandbox') {
      const prerequisites = await runtimePrerequisitePort({
        execute: (command) => runtime.execute(command),
        scope: () => scope,
      }).status()
      const readiness = prerequisites.modes.find((entry) => entry.mode === 'sandbox')
      if (readiness?.readiness !== 'ready') {
        const prerequisite = prerequisites.prerequisites.find(
          (entry) => entry.id === 'docker-sandboxes'
        )
        return {
          ok: false,
          message: prerequisite?.message ?? 'Docker Sandboxes is unavailable on that machine.',
        }
      }
    }
    let worktreeId = checkout.id
    if (mode === 'worktree') {
      if (!checkout.headSha)
        return { ok: false, message: 'Worktrees need a Git checkout with an initial commit.' }
      const created = (await send(runtime, scope, devOperationMetadataFor_dev_worktree_create, {
        projectId,
        repoId: checkout.repoId,
        baseRef: checkout.branchRef?.replace(/^refs\/heads\//, '') ?? checkout.headSha,
        branchName: `adea/session-${crypto.randomUUID()}`,
      })) as { worktree: Worktree }
      if (
        created.worktree.kind !== 'managed' ||
        created.worktree.lifecycle !== 'ready' ||
        created.worktree.id === checkout.id ||
        created.worktree.repoId !== checkout.repoId ||
        created.worktree.projectId !== projectId
      ) {
        return { ok: false, message: 'The machine did not return a ready project worktree.' }
      }
      worktreeId = created.worktree.id
    }
    const session = (await send(runtime, scope, devOperationMetadataFor_dev_session_create, {
      projectId,
      repoId: checkout.repoId,
      worktreeId,
      ...(mode === undefined ? {} : { executionMode: mode }),
    })) as { id: string; worktreeId: string; generation: number; executionMode?: string }
    if (
      mode === 'sandbox' &&
      (session.executionMode !== 'sandbox' || session.worktreeId !== worktreeId)
    )
      return { ok: false, message: 'The machine did not return the requested Sandbox session.' }
    return await openPeerSessionTerminal(runtime, scope, session)
  } catch (caught) {
    return { ok: false, message: failureMessage(caught, "Couldn't start a session there.") }
  }
}

export async function openPeerSessionTerminal(
  runtime: Pick<DevRuntimeService, 'execute'>,
  scope: Scope,
  session: Readonly<{ id: string; worktreeId: string; generation: number; executionMode?: string }>
): Promise<
  | Readonly<{ ok: true; sessionId: string; worktreeId: string; terminalId: string }>
  | Readonly<{ ok: false; message: string }>
> {
  try {
    if (session.executionMode === 'sandbox') {
      const { waitForSandbox, sandboxReportLine } = await import('../execution/sandbox-session')
      const report = await waitForSandbox(runtime, scope, session.id)
      if (report.runtimeSessionId !== session.id)
        return { ok: false, message: 'The machine returned the status of a different session.' }
      if (report.state !== 'ready') {
        if (report.state === 'failed') {
          const { discardFailedSession } = await import('../sidebar/runtime-actions')
          await discardFailedSession(runtime, scope, session)
        }
        return { ok: false, message: sandboxReportLine(report) }
      }
      if (!report.guestPath)
        return { ok: false, message: 'The Sandbox did not provide a guest working folder.' }
    }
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
    return {
      ok: false,
      message: failureMessage(caught, "Couldn't open a terminal on that machine."),
    }
  }
}

export function createPeerSessionController(input: {
  runtime: DevRuntimeService
  session: () => PeerSessionRef
}) {
  const [terminals, setTerminals] = createSignal<readonly TerminalRecord[]>([])
  const [selectedId, setSelectedId] = createSignal<string | undefined>()
  const [busy, setBusy] = createCurrentSignal(false)
  const [error, setError] = createSignal<string | undefined>()
  const [readError, setReadError] = createSignal<string | undefined>()

  // A reply for a session the person has since left is dropped.
  let active = true
  onCleanup(() => {
    active = false
  })
  const stillHere = (ref: PeerSessionRef) => active && key(input.session()) === key(ref)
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

  async function closeTerminal(terminal: TerminalRecord, canOperate: () => boolean) {
    if (busy() || !canOperate()) return
    const ref = input.session()
    if (terminal.runtimeSessionId !== ref.sessionId || terminal.worktreeId !== ref.worktreeId)
      return
    setBusy(true)
    setError(undefined)
    try {
      const { terminateSessionTerminal } = await import('../terminal/open-terminal')
      if (!stillHere(ref) || !canOperate()) return
      const closed = await terminateSessionTerminal({
        execute: (command) => input.runtime.execute(command),
        scope: ref.scope,
        runtimeSessionId: ref.sessionId,
        worktreeId: ref.worktreeId,
        terminalId: terminal.id,
        expectedGeneration: terminal.generation,
        stillWanted: () => stillHere(ref) && canOperate(),
      })
      if (!stillHere(ref)) return
      if (closed) {
        terminalRead.invalidate()
        const remaining = untrack(terminals).filter((record) => record.id !== terminal.id)
        setTerminals(remaining)
        if (selectedId() === terminal.id) setSelectedId(remaining.at(-1)?.id)
      }
      await refresh()
      if (!closed && stillHere(ref) && terminals().some((record) => record.id === terminal.id))
        setError(
          'Could not confirm that the terminal closed. Check the selected terminal before trying again.'
        )
    } catch (caught) {
      if (stillHere(ref)) setError(failureMessage(caught, 'Could not close the terminal.'))
    } finally {
      if (active) setBusy(false)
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
    closeTerminal,
  }
}
