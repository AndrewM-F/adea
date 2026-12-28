import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import type { Scope } from '@adea-ai/types/dev-runtime'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from '@adea-ai/ui/components/ui/empty'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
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
  const sameScope = (scope: Scope | undefined, selection = props.selection) =>
    scope?.accountId === selection.scope.accountId &&
    scope.workspaceId === selection.scope.workspaceId &&
    scope.runtimeNodeId === selection.scope.runtimeNodeId
  // What a read starts from: the selection and the runtime it reads through. The effect below
  // tracks these, so a read that found the runtime not ready (or on another scope) runs again
  // when it is; a poll tick reads them as they are.
  const loadInput = () => ({
    selection: props.selection,
    scope: props.runtime.preferenceScope?.(),
    ready: props.runtime.state().status === 'ready',
  })
  const load = async (input = loadInput()) => {
    const token = ++epoch
    const selection = input.selection
    setBusy(true)
    try {
      if (!sameScope(input.scope, selection) || !input.ready) throw new Error('scope unavailable')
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
  createEffect(loadInput, (input) => {
    setRead(undefined)
    setFailed(false)
    void load(input)
  })
  const live = createMemo(() => {
    const value = read()
    return value !== undefined && LIVE.has(value.session.lifecycle)
  })
  createEffect(live, (isLive) => (isLive ? visibleInterval(load, LIVE_REFRESH_MS) : undefined))
  // A refresh that fails over a transcript already shown keeps the transcript in place.
  createNoticeToast(
    () => (failed() && read() ? 'This session could not be read right now.' : undefined),
    { key: 'agent-session-read-error' }
  )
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
        <h1 class="max-w-full truncate text-base font-medium" title={read()?.session.displayName}>
          {read()?.session.displayName ?? 'Octy session'}
        </h1>
        <Show when={read()}>
          {(value) => (
            <Badge variant="outline">{value().session.lifecycle.replaceAll('_', ' ')}</Badge>
          )}
        </Show>
      </div>
      <p class="text-muted-foreground text-sm">Read-only. Answer from Agent view.</p>
      <Show when={busy() && !read()}>
        <LoadingSkeleton label="Reading the session" shape="lines" count={5} />
      </Show>
      <Show when={failed() && !read()}>
        <Empty class="shrink-0 grow basis-auto">
          <EmptyHeader>
            <EmptyTitle role="heading" aria-level={2}>
              This session could not be read right now.
            </EmptyTitle>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="sm" disabled={busy()} onClick={() => void load()}>
              Try again
            </Button>
          </EmptyContent>
        </Empty>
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
