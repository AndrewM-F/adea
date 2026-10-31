import { createEffect, createSignal, onCleanup, Show, type JSX } from 'solid-js'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { Scope } from '@adea-ai/types/dev-runtime'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { LeadTurnTranscript } from '@adea-ai/workspace-ui/lead-turn-transcript'
import { readAgentSession, type AgentSessionRead } from '../lib/agent-session-read'

export type AgentSessionSelection = Readonly<{ scope: Scope; runtimeSessionId: string }>

/** A running session is read again on this interval; a finished one is read once. */
const LIVE_REFRESH_MS = 5_000
const LIVE = new Set(['preparing', 'ready', 'active'])

/**
 * Dev's read-only view of a session Octy's durable agent runs on this machine: a lead turn or one
 * of its child jobs. These sessions belong to the workspace rather than a project, so Dev shows
 * them here instead of in a project's session list. It reads the session and its transcript and
 * never attaches, sends or cancels.
 */
export function AgentSessionDevView(
  props: Readonly<{
    runtime: DevRuntimeService
    selection: AgentSessionSelection
    onClose(): void
  }>
): JSX.Element {
  const [read, setRead] = createSignal<AgentSessionRead>()
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  let epoch = 0
  const sameScope = (scope: Scope | undefined) =>
    scope?.accountId === props.selection.scope.accountId &&
    scope.workspaceId === props.selection.scope.workspaceId &&
    scope.runtimeNodeId === props.selection.scope.runtimeNodeId
  const load = async () => {
    const token = ++epoch
    const selection = props.selection
    setBusy(true)
    try {
      if (!sameScope(props.runtime.preferenceScope?.()) || props.runtime.state().status !== 'ready')
        throw new Error('scope unavailable')
      const value = await readAgentSession(
        props.runtime,
        selection.scope,
        selection.runtimeSessionId
      )
      if (token !== epoch) return
      // A workspace or machine switch mid-read drops the result.
      if (!sameScope(props.runtime.preferenceScope?.())) throw new Error('scope changed')
      setRead(value)
      setFailed(false)
    } catch {
      if (token === epoch) setFailed(true)
    } finally {
      if (token === epoch) setBusy(false)
    }
  }
  createEffect(() => {
    void props.selection
    setRead(undefined)
    setFailed(false)
    void load()
  })
  createEffect(() => {
    const value = read()
    if (!value || !LIVE.has(value.session.lifecycle)) return
    const timer = setInterval(() => void load(), LIVE_REFRESH_MS)
    onCleanup(() => clearInterval(timer))
  })
  onCleanup(() => {
    epoch++
  })
  return (
    <main
      id="dev-center"
      aria-label="Octy session"
      data-runtime-session-id={props.selection.runtimeSessionId}
      class="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4"
    >
      <div class="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" onClick={props.onClose}>
          Back to Dev
        </Button>
        <h1 class="text-base font-medium">{read()?.session.displayName ?? 'Octy session'}</h1>
        <Show when={read()}>
          {(value) => (
            <Badge variant="outline">{value().session.lifecycle.replaceAll('_', ' ')}</Badge>
          )}
        </Show>
      </div>
      <p class="text-muted-foreground text-sm">
        Read-only. Octy runs this session on this machine; follow it here and answer it from Agent
        view.
      </p>
      <Show when={busy() && !read()}>
        <p role="status" class="text-muted-foreground text-sm">
          Reading the session…
        </p>
      </Show>
      <Show when={failed()}>
        <p role="alert" class="text-sm">
          This session could not be read right now.
        </p>
        <Button variant="outline" size="sm" disabled={busy()} onClick={() => void load()}>
          Try again
        </Button>
      </Show>
      <Show when={read()}>
        {(value) => (
          <>
            <Show when={value().truncated}>
              <p class="text-muted-foreground text-xs">Showing the newest events.</p>
            </Show>
            <LeadTurnTranscript
              events={value().events}
              state={LIVE.has(value().session.lifecycle) ? 'live' : 'complete'}
            />
          </>
        )}
      </Show>
    </main>
  )
}
