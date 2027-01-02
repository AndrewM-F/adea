import type { RoamSetupStatus } from '@adea-ai/types/roam/setup'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'

import { StageActions } from '../dev-onboarding/stage-actions'
import { agentsNeedSetup } from './model'

const STARTERS = ['What can you do for me?', 'Help me plan my week.', 'Look around my project.']

/** The last stage: what agents run on, and a first message to start from. Nothing is sent here. */
export function ConversationStage(props: {
  status: RoamSetupStatus | undefined
  /** Opens a new conversation, with this text in its message field. */
  onStart: (text?: string) => void
  onFinish: () => void
  onBack: () => void
}): JSX.Element {
  const ready = () => props.status !== undefined && !agentsNeedSetup(props.status)
  return (
    <div class="flex flex-col gap-4" data-onboarding-conversation>
      <Show
        when={ready()}
        fallback={
          <Text tone="muted">Your agents can’t answer yet. They need a provider and a model.</Text>
        }
      >
        <Text tone="muted">Nothing is sent until you press Send.</Text>
        <div class="flex flex-wrap gap-2" role="group" aria-label="Ideas to start with">
          <For each={STARTERS}>
            {(text) => (
              <Button type="button" variant="outline" size="sm" onClick={() => props.onStart(text)}>
                {text}
              </Button>
            )}
          </For>
        </div>
      </Show>
      <StageActions
        onBack={props.onBack}
        onSkip={props.onFinish}
        skipLabel="Finish"
        primary="New conversation"
        disabled={!ready()}
        onPrimary={() => props.onStart()}
      />
    </div>
  )
}
