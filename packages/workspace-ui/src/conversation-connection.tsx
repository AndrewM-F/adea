import type { WorkspaceEventStreamStatus } from '@adea-ai/data'
import { Alert, AlertAction, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { createEffect, createSignal, Show } from 'solid-js'

/**
 * What an open conversation says about its connection while it shows history it already loaded.
 * `reconnecting`: the workspace's live stream dropped, so new messages wait for it.
 * `refresh-failed`: the stream may be up, but re-reading the transcript failed.
 */
export type ConversationConnection = 'reconnecting' | 'refresh-failed' | undefined

export function conversationConnection(
  input: Readonly<{
    stream: WorkspaceEventStreamStatus | undefined
    refreshFailed: boolean
    historyShown: boolean
  }>
): ConversationConnection {
  // With nothing shown, the loading and error surfaces already say what is happening.
  if (!input.historyShown) return undefined
  if (input.stream === 'reconnecting') return 'reconnecting'
  if (input.refreshFailed) return 'refresh-failed'
  return undefined
}

/** A reconnect shows a spinner named for it, not loading text; a failed refresh says what failed. */
const REFRESH_FAILED_COPY = 'Couldn’t refresh. Showing earlier history.'

/** A drop shorter than this (a server drain, a tab coming back) reconnects without a notice. */
const CONVERSATION_CONNECTION_GRACE_MS = 3_000

/**
 * The open conversation's connection notice: polite, above the composer, never covering the
 * transcript. It appears only once a problem has lasted the grace period, and goes as soon as
 * the connection or the refresh recovers. The history stays readable and the draft stays put.
 */
export function ConversationConnectionNotice(
  props: Readonly<{
    state: ConversationConnection
    onRetry: () => void
    graceMs?: number
  }>
) {
  const [shown, setShown] = createSignal<ConversationConnection>()
  createEffect(
    () => ({
      state: props.state,
      graceMs: props.graceMs ?? CONVERSATION_CONNECTION_GRACE_MS,
      showing: shown() !== undefined,
    }),
    ({ state, graceMs, showing }) => {
      if (!state) {
        setShown(undefined)
        return
      }
      // Switching between problems keeps the notice up; a fresh problem waits out the grace.
      if (showing) {
        setShown(state)
        return
      }
      const timer = setTimeout(() => setShown(state), graceMs)
      return () => clearTimeout(timer)
    }
  )
  return (
    <Show when={shown()}>
      {(state) => (
        <Alert role="status" data-conversation-connection={state()}>
          <AlertDescription>
            <Show when={state() === 'reconnecting'} fallback={REFRESH_FAILED_COPY}>
              <Spinner size="inline" label="Reconnecting" />
            </Show>
          </AlertDescription>
          <AlertAction>
            <Button size="xs" variant="outline" onClick={() => props.onRetry()}>
              Retry now
            </Button>
          </AlertAction>
        </Alert>
      )}
    </Show>
  )
}
