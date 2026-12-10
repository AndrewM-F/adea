import { createEffect, createSignal, onCleanup, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { RemoteRuntimeSession, Scope } from '@adea-ai/types/dev-runtime'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { openRemoteChild } from '../lib/remote-child-presentation'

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
    <main id="dev-center" aria-label="Remote child session">
      <Button variant="outline" onClick={props.onClose}>
        Back to Dev
      </Button>
      <h1>Remote child session</h1>
      <Show when={busy()}>
        <Spinner size="inline" label="Checking access" />
      </Show>
      <Show when={failed()}>
        <p role="alert">This child session is unavailable or access has changed.</p>
      </Show>
      <Show when={session()}>
        {(value) => (
          <>
            <p>Read-only view of the existing child session.</p>
            <p>Session {value().id}</p>
            <p>Child {value().remote.delegationId}</p>
            <p>Transcript isn't available here.</p>
          </>
        )}
      </Show>
      <Button variant="outline" disabled={busy()} onClick={() => void read()}>
        {failed() ? 'Try again' : 'Recheck access'}
      </Button>
    </main>
  )
}
