// One durable lead turn's ordered RuntimeEvent stream, drawn by the same model and
// transcript as a Dev session: text, calls nested under the call that parented them,
// structured results, reasoning, approvals and questions. It draws at the Agent view's
// output detail (Settings > Agents > Sessions) and follows a change to it. Nothing here answers an
// approval, so each shows as pending with its controls closed for the reason the
// transcript gives. A question the host marked answerable opens for an answer when the
// host passes `onAnswerQuestion`; any other stays read-only. The usage the turn reported
// sits where a composer would.
import { createMemo, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Chat, ChatEmpty } from '@adea-ai/ui/components/composites/chat'
import { AgentProgress } from '@adea-ai/app-ui/components/agent-progress'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import type { OutputDetail } from './chat-preferences'
import { ChatTranscript, type ChatTranscriptProps } from './chat-transcript'
import { ChatUsage } from './chat-usage'
import { useOutputDetail } from './output-detail'
import { latestUsageFigures, type ChatUsageFigures } from './model/usage'
import { keepEqual } from '../source-control-app/model/keep-equal'

export type LeadTurnEventTranscriptProps = Readonly<{
  /** The turn's events in `seq` order; every one shares a runtime session and generation. */
  events: readonly RuntimeEvent[]
  /** The turn is still producing events: draws the working line. */
  running: boolean
  /** Answers a question the turn asked; absent, every question stays read-only. */
  onAnswerQuestion?: ChatTranscriptProps['onAnswerQuestion']
  /** Absent: the Agent view's output detail, followed live. */
  detail?: OutputDetail
  /**
   * The turn's work in place under its message, with no chat shell or usage: the prompt and the
   * answer are the conversation's own messages, so only the work and the prose between its steps
   * are drawn.
   */
  inline?: boolean
  /** Inline, draw the answer too: the turn ended without posting it, so no message shows it. */
  showAnswer?: boolean
  /** Hold long replies behind "Show more" (see `ChatTranscriptProps.clampProse`). */
  clampProse?: boolean
  /** The agent's own icon beside the working line; absent, the bot icon. */
  agentMark?: ChatTranscriptProps['agentMark']
}>

export function LeadTurnEventTranscript(props: LeadTurnEventTranscriptProps): JSX.Element {
  const agentDetail = useOutputDetail('agent')
  const detail = () => props.detail ?? agentDetail()
  const scope = () => props.events[0]
  // Kept while it reads the same, so the figures are not redrawn for every event of the turn.
  const usage = createMemo<ChatUsageFigures | undefined>((previous) => {
    const first = scope()
    return keepEqual(previous, first && latestUsageFigures(props.events, first.generation))
  })
  if (props.inline)
    return (
      <Show
        when={scope()}
        fallback={
          <Show when={props.running}>
            <div data-lead-turn-transcript="" data-inline="">
              <AgentProgress mark={props.agentMark} />
            </div>
          </Show>
        }
      >
        {(first) => (
          <div data-lead-turn-transcript="" data-inline="">
            <ChatTranscript
              events={props.events}
              resetKey={`${first().runtimeSessionId}:${first().generation}`}
              running={props.running}
              onAnswerQuestion={props.onAnswerQuestion}
              detail={detail()}
              agentMark={props.agentMark}
              inline
              hideAnswer={props.showAnswer !== true}
              hideUser
            />
          </div>
        )}
      </Show>
    )
  return (
    <Chat
      data-lead-turn-transcript=""
      composer={
        <Show when={usage()}>
          {(figures) => (
            <div class="flex justify-end px-4 py-2" data-lead-turn-usage="">
              <ChatUsage usage={figures()} />
            </div>
          )}
        </Show>
      }
    >
      <Show
        when={scope()}
        fallback={
          <Show
            when={props.running}
            fallback={<ChatEmpty title="This turn reported no progress." />}
          >
            <AgentProgress mark={props.agentMark} />
          </Show>
        }
      >
        {(first) => (
          <ChatTranscript
            events={props.events}
            resetKey={`${first().runtimeSessionId}:${first().generation}`}
            running={props.running}
            onAnswerQuestion={props.onAnswerQuestion}
            detail={detail()}
            agentMark={props.agentMark}
            clampProse={props.clampProse}
          />
        )}
      </Show>
    </Chat>
  )
}
