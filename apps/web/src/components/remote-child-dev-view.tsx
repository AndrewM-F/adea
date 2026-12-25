import { createEffect, createSignal, onCleanup, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { RemoteRuntimeSession, Scope } from '@adea-ai/types/dev-runtime'
import { Network } from '@lucide/solid'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@adea-ai/ui/components/ui/empty'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { openRemoteChild } from '../lib/remote-child-presentation'

/**
 * The one way a remote child session is shown, in Dev's center and over a chat: a back button
 * above the shared empty state that names the child. Its transcript stays on the remote machine.
 */
export function RemoteChildSummary(
  props: Readonly<{
    backLabel: string
    onBack(): void
    session?: RemoteRuntimeSession
    busy?: boolean
    failed?: boolean
    /** Extra actions beside Recheck access, such as Open in Dev. */
    actions?: JSX.Element
    onRecheck(): void
  }>
): JSX.Element {
  return (
    <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
      <div class="flex items-center gap-2">
        <Button variant="outline" size="sm" onClick={() => props.onBack()}>
          {props.backLabel}
        </Button>
      </div>
      <Empty class="shrink-0 grow basis-auto" aria-busy={props.busy ? 'true' : 'false'}>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Network aria-hidden="true" />
          </EmptyMedia>
          <EmptyTitle role="heading" aria-level={2}>
            Remote child session
          </EmptyTitle>
          <Show
            when={!props.failed}
            fallback={
              <EmptyDescription>
                This child session is unavailable or access has changed.
              </EmptyDescription>
            }
          >
            <EmptyDescription>
              Read-only. Its transcript stays on the machine that runs it.
            </EmptyDescription>
          </Show>
          <Show when={props.session}>
            {(session) => (
              <EmptyDescription>
                Session {session().id} · Child {session().remote.delegationId}
              </EmptyDescription>
            )}
          </Show>
          <Show when={props.busy}>
            <Spinner size="inline" label="Checking access" />
          </Show>
        </EmptyHeader>
        <EmptyContent class="flex-row flex-wrap justify-center">
          {props.actions}
          <Button variant="outline" disabled={props.busy} onClick={() => props.onRecheck()}>
            {props.failed ? 'Try again' : 'Recheck access'}
          </Button>
        </EmptyContent>
      </Empty>
    </div>
  )
}

export type RemoteChildSelection = Readonly<{
  scope: Scope
  intentId: string
  delegationId: string
}>

/** Dev never receives a local binding: each mount and retry reauthorizes the remote child. */
export function RemoteChildDevView(
  props: Readonly<{
    runtime: DevRuntimeService
    selection: RemoteChildSelection
    onClose(): void
  }>
): JSX.Element {
  const [session, setSession] = createSignal<RemoteRuntimeSession>()
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  let epoch = 0
  // What a check starts from. The effect below tracks these, so a check that found the runtime
  // not ready (or on another scope) runs again when it is.
  const readInput = () => ({
    selection: props.selection,
    scope: props.runtime.preferenceScope?.(),
    ready: props.runtime.state().status === 'ready',
  })
  const read = async (input = readInput()) => {
    const token = ++epoch
    const selection = input.selection
    const currentScope = input.scope
    setSession(undefined)
    setFailed(false)
    setBusy(true)
    try {
      if (
        !currentScope ||
        currentScope.accountId !== selection.scope.accountId ||
        currentScope.workspaceId !== selection.scope.workspaceId ||
        currentScope.runtimeNodeId !== selection.scope.runtimeNodeId ||
        !input.ready
      )
        throw new Error('scope unavailable')
      const value = await openRemoteChild(props.runtime, currentScope, {
        intentId: selection.intentId,
        delegationId: selection.delegationId,
      })
      const nextScope = props.runtime.preferenceScope?.()
      if (token !== epoch) return
      if (
        !nextScope ||
        nextScope.accountId !== currentScope.accountId ||
        nextScope.workspaceId !== currentScope.workspaceId ||
        nextScope.runtimeNodeId !== currentScope.runtimeNodeId ||
        props.runtime.state().status !== 'ready'
      )
        throw new Error('scope changed')
      setSession(value)
    } catch {
      if (token === epoch) setFailed(true)
    } finally {
      if (token === epoch) setBusy(false)
    }
  }
  createEffect(readInput, (input) => {
    void read(input)
  })
  onCleanup(() => {
    epoch++
  })
  return (
    <main id="dev-center" aria-label="Remote child session" class="flex min-h-0 flex-1 flex-col">
      <RemoteChildSummary
        backLabel="Back to Dev"
        onBack={props.onClose}
        session={session()}
        busy={busy()}
        failed={failed()}
        onRecheck={() => void read()}
      />
    </main>
  )
}
