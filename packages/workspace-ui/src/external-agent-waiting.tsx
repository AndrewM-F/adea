// The end of a chat with an agent that lives with a provider, while its answer is awaited. The
// provider says nothing until the answer itself, so once the message is there the usual lines run.
import { AgentProgress } from '@adea-ai/app-ui/components/agent-progress'
import { createSignal, onCleanup } from 'solid-js'

import { AgentAvatarMark } from './agent-avatars'

/** `sending` until a delivery of the message is on record; then how far that delivery got. */
export type ExternalAgentWaiting = Readonly<{
  channelId: string
  messageId?: string
  phase: 'sending' | 'queued' | 'sent'
  /** Optional transient status pushed by the agent while it works. */
  workingText?: string
}>

/** As long as the desktop waits before it calls an answer late; one may still come. */
const LATE_MS = 30 * 60_000

const SENDING = ['Sending your message…']
const QUEUED = ['Queued, sending as soon as possible…']

export function ExternalAgentWaitingRow(props: {
  name: string
  avatar?: string
  phase: ExternalAgentWaiting['phase']
  /** When the message was written; without it no time shows. */
  since?: string
  /** Optional transient status line pushed by the agent while working. */
  workingText?: string
}) {
  const since = () => {
    const at = Date.parse(props.since ?? '')
    return Number.isNaN(at) ? undefined : at
  }
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 30_000)
  onCleanup(() => clearInterval(timer))
  const late = () => props.phase === 'sent' && now() - (since() ?? now()) >= LATE_MS
  const lateLines = () => [`No answer yet. If ${props.name} replies, it shows here.`]
  return (
    <AgentProgress
      mark={() => <AgentAvatarMark src={props.avatar} class="size-5" />}
      lines={
        late()
          ? lateLines()
          : props.workingText
            ? [props.workingText]
            : props.phase === 'sending'
              ? SENDING
              : props.phase === 'queued'
                ? QUEUED
                : undefined
      }
      since={since()}
      still={late()}
      label={`Waiting for ${props.name}`}
    />
  )
}
