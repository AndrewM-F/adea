import {
  MachineNotConnectedError,
  type AgentHqApiClient,
  type ApiLeadTurnStatus,
} from '@adea-ai/api-client'
import type { LeadQuestionAnswerErrorCode } from '@adea-ai/api-client/relay-lead'
import { createSignal, Match, onCleanup, Switch } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import {
  outputDetail,
  subscribeChatPreferences,
  type OutputDetail,
} from '@adea-ai/dev-view/chat-preferences'
import type {
  LeadTurnEventTranscript,
  LeadTurnEventTranscriptProps,
} from '@adea-ai/dev-view/chat/lead-turn-transcript'

import { createLazyModule } from './lazy-module'
import { createLazyModuleRequest } from './lazy-module-request'
import { leadDecided } from './lead-decisions'
import { WorkspaceSkeleton } from './workspace-states'

export type LeadTurnTranscriptState = 'loading' | 'live' | 'complete' | 'unavailable'

export type LeadTurnTranscriptProps = Readonly<{
  events: readonly RuntimeEvent[]
  state: LeadTurnTranscriptState
  /**
   * Answers a question the turn asked that its host marked answerable; a rejection's message
   * shows under the question. Absent, every question stays read-only.
   */
  onAnswerQuestion?: LeadTurnEventTranscriptProps['onAnswerQuestion']
  /**
   * The turn's work in place under its message in the conversation, without the chat shell, the
   * prompt or the answer (both are the conversation's own messages). Nothing is drawn while there
   * is no progress yet.
   */
  inline?: boolean
  /** Inline, draw what the turn answered: it ended without posting it as a message. */
  showAnswer?: boolean
  /** Hold long replies behind "Show more": the threads panel is narrow. */
  clampProse?: boolean
  /** The agent's own icon beside the working line; absent, the bot icon. */
  agentMark?: LeadTurnEventTranscriptProps['agentMark']
}>

const QUESTION_ANSWER_ERRORS: Partial<Record<LeadQuestionAnswerErrorCode, string>> = {
  PI_QUESTION_NOT_PENDING: 'This question was already answered or closed.',
  PI_LEAD_DEADLINE_EXPIRED: 'This turn ran out of time before it could take your answer.',
  PI_LEAD_COMMAND_CONFLICT: 'This question already has a different answer.',
  PI_QUESTION_ANSWER_INVALID: 'Check your answer and try again.',
}

/**
 * A failed answer in plain words. The relay client's refusal is matched by name, not class, so
 * Agent view's static graph stays clear of it (the relay lead client loads with the machine). This
 * computer's own agent host answers with the refusal's code as the message alone.
 */
function questionAnswerErrorMessage(error: unknown): string {
  if (error instanceof MachineNotConnectedError) return 'Connect one of your machines to answer.'
  if (error instanceof Error) {
    const code =
      error.name === 'LeadQuestionAnswerError' ? (error as { code?: unknown }).code : error.message
    if (typeof code === 'string' && Object.hasOwn(QUESTION_ANSWER_ERRORS, code))
      return QUESTION_ANSWER_ERRORS[code as LeadQuestionAnswerErrorCode]!
  }
  return 'Your answer could not be sent. Try again.'
}

type AnswerQuestionInput = Parameters<NonNullable<LeadTurnTranscriptProps['onAnswerQuestion']>>
/** An answer as the transcript gives it; a typed one has no event. */
export type LeadQuestionAnswerInput = [
  requestId: AnswerQuestionInput[0],
  answers: AnswerQuestionInput[1],
  question: AnswerQuestionInput[2],
  event?: AnswerQuestionInput[3],
]

export async function answerLeadTurnQuestion(
  client: Pick<AgentHqApiClient, 'answerLeadQuestion'>,
  workspaceId: string,
  turn: Pick<ApiLeadTurnStatus, 'dispatchId' | 'messageId'> | undefined | null,
  ...[requestId, answers, question]: LeadQuestionAnswerInput
): Promise<void> {
  try {
    if (!turn?.dispatchId || !turn.messageId) throw new Error('The lead turn is not dispatched.')
    await client.answerLeadQuestion(workspaceId, {
      dispatchId: turn.dispatchId,
      messageId: turn.messageId,
      requestId,
      answers,
      question,
    })
    leadDecided()
  } catch (error) {
    throw new Error(questionAnswerErrorMessage(error), { cause: error })
  }
}

// Dev's chat transcript is off Agent view's static graph: it loads the first time a
// turn has events to draw, and a loading or unavailable turn never fetches it.
const transcriptModule = createLazyModule(() =>
  import('@adea-ai/dev-view/chat/lead-turn-transcript').then(
    (module) => module.LeadTurnEventTranscript
  )
)

/**
 * A durable lead turn's progress, drawn with the Dev session chat's model and
 * transcript at the Agent view's output detail (Settings › Agents › Sessions),
 * followed live. There is no composer, and an approval shows as pending with its
 * controls closed; a question its host marked answerable takes an answer. A browser keeps a failed module fetch for the life of
 * the page, so a failed load asks for a reload rather than importing again in place.
 */
export function LeadTurnTranscript(props: LeadTurnTranscriptProps) {
  // A function argument is a compute, so the component is returned from one.
  const [transcript, setTranscript] = createSignal<typeof LeadTurnEventTranscript | undefined>(() =>
    transcriptModule.current()
  )
  const [failed, setFailed] = createSignal(false)
  const [detail, setDetail] = createSignal<OutputDetail>(outputDetail('agent'))
  onCleanup(subscribeChatPreferences(() => setDetail(outputDetail('agent'))))
  createLazyModuleRequest({
    request: () => (props.state === 'live' || props.state === 'complete' ? 'load' : undefined),
    current: transcript,
    load: transcriptModule.load,
    onLoad: (component) => setTranscript(() => component),
    onError: () => setFailed(true),
  })
  // Inside a message there is no pane to fill, so the failure is a toast and the chat keeps its place.
  createNoticeToast(
    () =>
      failed() &&
      props.inline &&
      "This turn's progress could not be loaded. Check your connection, then reload to try again.",
    { key: 'lead-turn-transcript-load' }
  )

  return (
    <Switch>
      <Match when={props.state === 'unavailable' && !props.inline}>
        <p class="m-0 px-4 py-3 text-sm text-muted-foreground" role="status">
          Live progress isn't available for this turn.
        </p>
      </Match>
      <Match when={failed() && !props.inline}>
        <EmptyState
          announceAs="alert"
          headingLevel={3}
          title="This turn's progress could not be loaded."
          detail="Check your connection, then reload to try again."
        />
      </Match>
      <Match when={props.state !== 'loading' && transcript()}>
        {(Transcript) => (
          <Dynamic
            component={Transcript()}
            events={props.events}
            running={props.state === 'live'}
            onAnswerQuestion={props.onAnswerQuestion}
            detail={detail()}
            inline={props.inline}
            showAnswer={props.showAnswer}
            clampProse={props.clampProse}
            agentMark={props.agentMark}
          />
        )}
      </Match>
      <Match when={!props.inline}>
        <WorkspaceSkeleton label="Loading turn progress" />
      </Match>
    </Switch>
  )
}
