import type { WorkspaceEventStreamStatus } from '@adea-ai/data'
import { Button } from '@adea-ai/ui/components/ui/button'
import { createEffect, createSignal } from 'solid-js'

import { createStandingToast } from './standing-toast'

/**
 * What an open conversation says about its connection while it shows history it already loaded.
 * `reconnecting`: the workspace's live stream dropped, so new messages wait for it.
 * `refresh-failed`: re-reading the transcript failed, or the stream was refused and stays down
 * until Retry or the person's return to the window.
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
  if (input.stream === 'stopped' || input.refreshFailed) return 'refresh-failed'
  return undefined
}

/** A reconnect is named for what it is; a failed refresh says what failed. */
const RECONNECTING_COPY = 'Reconnecting'
const REFRESH_FAILED_COPY = 'Couldn’t refresh. Showing earlier history.'

/** A drop shorter than this (a server drain, a tab coming back) reconnects without a notice. */
const CONVERSATION_CONNECTION_GRACE_MS = 3_000

/**
 * The open conversation's connection notice: a toast, so the transcript and the composer keep
 * their place. It appears only once a problem has lasted the grace period, and goes as soon as
 * the connection or the refresh recovers or the conversation closes. The history stays readable
 * and the draft stays put. Retry is a shortcut: the stream reconnects and the history re-reads
 * on their own.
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
  createStandingToast(() => {
    const state = shown()
    if (!state) return undefined
    return {
      tone: state === 'reconnecting' ? 'info' : 'warning',
      title: state === 'reconnecting' ? RECONNECTING_COPY : REFRESH_FAILED_COPY,
      action: () => (
        <Button size="xs" variant="outline" onClick={() => props.onRetry()}>
          Retry now
        </Button>
      ),
    }
  })
  return null
}
