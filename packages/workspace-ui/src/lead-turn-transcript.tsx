import { createSignal, Match, Switch } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'
import type {
  LeadTurnEventTranscript,
  LeadTurnEventTranscriptProps,
} from '@adea-ai/dev-view/chat/lead-turn-transcript'

import { createLazyModule } from './lazy-module'
import { createLazyModuleRequest } from './lazy-module-request'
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
}>

// Dev's chat transcript is off Agent view's static graph: it loads the first time a
// turn has events to draw, and a loading or unavailable turn never fetches it.
const transcriptModule = createLazyModule(() =>
  import('@adea-ai/dev-view/chat/lead-turn-transcript').then(
    (module) => module.LeadTurnEventTranscript
  )
)

/**
 * A durable lead turn's progress, drawn with the Dev session chat's model and
 * transcript. There is no composer, and an approval shows as pending with its
 * controls closed; a question its host marked answerable takes an answer. A browser keeps a failed module fetch for the life of
 * the page, so a failed load asks for a reload rather than importing again in place.
 */
export function LeadTurnTranscript(props: LeadTurnTranscriptProps) {
  // A function argument is a compute, so the component is returned from one.
  const [transcript, setTranscript] = createSignal<typeof LeadTurnEventTranscript | undefined>(() =>
    transcriptModule.current()
  )
  const [failed, setFailed] = createSignal(false)
  createLazyModuleRequest({
    request: () => (props.state === 'live' || props.state === 'complete' ? 'load' : undefined),
    current: transcript,
    load: transcriptModule.load,
    onLoad: (component) => setTranscript(() => component),
    onError: () => setFailed(true),
  })

  return (
    <Switch>
      <Match when={props.state === 'unavailable'}>
        <p class="m-0 px-4 py-3 text-sm text-muted-foreground" role="status">
          Live progress isn't available for this turn.
        </p>
      </Match>
      <Match when={failed()}>
        <p class="m-0 px-4 py-3 text-sm text-muted-foreground" role="alert">
          This turn's progress could not be loaded. Check your connection, then reload to try again.
        </p>
      </Match>
      <Match when={props.state !== 'loading' && transcript()}>
        {(Transcript) => (
          <Dynamic
            component={Transcript()}
            events={props.events}
            running={props.state === 'live'}
            onAnswerQuestion={props.onAnswerQuestion}
          />
        )}
      </Match>
      <Match when={true}>
        <WorkspaceSkeleton label="Loading turn progress" />
      </Match>
    </Switch>
  )
}
