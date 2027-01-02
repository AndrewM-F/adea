/*
 * Agent view setup: five short stages in place of the Agents page while agents can't answer yet.
 * Every stage but Welcome can be skipped, the whole setup can be skipped from any stage, and
 * leaving it anywhere resumes there. Each stage uses what Settings and the Agents page already
 * ship (the provider dialog, the model choice, the link and chat app dialogs), so the setup holds
 * no copy of any setting.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam/host'
import type { RoamModelToolsOps } from '@adea-ai/types/roam/model-tools'
import type { RoamProviderOps } from '@adea-ai/types/roam/providers'
import type { RoamSetupOps, RoamSetupStatus } from '@adea-ai/types/roam/setup'
import type { RoamSpend, RoamSpendOps } from '@adea-ai/types/roam/spend'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { KeyRound, MessageSquare, Smartphone } from '@lucide/solid'
import { createEffect, Match, Show, Switch } from 'solid-js'
import type { JSX } from '@solidjs/web'

import { SetupFrame, SetupPoints } from '../dev-onboarding/setup-frame'
import { StageActions } from '../dev-onboarding/stage-actions'
import { AppsStage, type AgentSetupApps } from './apps-stage'
import { ConversationStage } from './conversation-stage'
import { AGENT_ONBOARDING_STAGES, type AgentOnboardingStage } from './model'
import { ModelStage } from './model-stage'
import { ProvidersStage } from './providers-stage'
import { RoamReady } from './roam-ready'

export type AgentSetupRoam = RoamConnection<
  RoamSetupOps & RoamProviderOps & RoamSpendOps & RoamModelToolsOps
>

const TITLES: Readonly<Record<AgentOnboardingStage, string>> = {
  welcome: 'Welcome to Agent view',
  providers: 'Connect a provider',
  model: 'Choose a model',
  apps: 'Connect your apps',
  conversation: 'Start your first conversation',
}

const POINTS = [
  { icon: KeyRound, text: 'Use your own subscriptions and API keys.' },
  { icon: MessageSquare, text: 'Chat with Octy and the agents you create.' },
  { icon: Smartphone, text: 'Reach them from the chat apps you use.' },
]

export function AgentOnboarding(props: {
  roam: AgentSetupRoam
  host: ((action: RoamHostAction) => Promise<RoamHostStatus>) | undefined
  hostStatus: RoamHostStatus | undefined
  /** What Roam already has; undefined until it has read it. */
  setup: RoamSetupStatus | undefined
  spend: RoamSpend | undefined
  apps: AgentSetupApps
  stage: AgentOnboardingStage
  onNext: () => void
  onBack: () => void
  onDismiss: () => void
  onFinish: () => void
  onStart: (text?: string) => void
}): JSX.Element {
  let title: HTMLHeadingElement | undefined
  // A step takes the button just pressed with it, so focus goes to the next stage's title.
  createEffect(
    () => props.stage,
    (now, before) => {
      if (before !== undefined && now !== before) title?.focus()
    }
  )
  const connected = () =>
    (props.setup?.providers.length ?? 0) > 0 || props.setup?.workspacePays === true
  return (
    <SetupFrame
      view="agent"
      stage={props.stage}
      progress={AGENT_ONBOARDING_STAGES.indexOf(props.stage) / (AGENT_ONBOARDING_STAGES.length - 1)}
      title={TITLES[props.stage]}
      titleRef={(element) => (title = element)}
      onSkipSetup={() => props.onDismiss()}
    >
      <Switch>
        <Match when={props.stage === 'welcome'}>
          <div class="flex flex-col gap-4" data-onboarding-welcome>
            <SetupPoints points={POINTS} />
            <Show when={props.hostStatus?.waiting}>
              <Text variant="caption" tone="muted">
                Agents run on this computer. Get started downloads about 120 MB, which takes about
                520 MB on disk.
              </Text>
            </Show>
            <StageActions primary="Get started" onPrimary={() => props.onNext()} />
          </div>
        </Match>
        <Match when={props.stage === 'providers'}>
          <RoamReady status={props.hostStatus} host={props.host}>
            <ProvidersStage connection={props.roam} setup={props.setup} spend={props.spend} />
          </RoamReady>
          <StageActions
            onBack={() => props.onBack()}
            onSkip={connected() ? undefined : () => props.onNext()}
            primary="Continue"
            disabled={!connected()}
            onPrimary={() => props.onNext()}
          />
        </Match>
        <Match when={props.stage === 'model'}>
          <RoamReady status={props.hostStatus} host={props.host}>
            <Show
              when={props.setup}
              fallback={<LoadingSkeleton label="Loading models" count={2} />}
            >
              {(setup) => (
                <Show
                  when={connected()}
                  fallback={<Text tone="muted">Connect a provider first to see its models.</Text>}
                >
                  <ModelStage connection={props.roam} status={setup()} />
                </Show>
              )}
            </Show>
          </RoamReady>
          <StageActions
            onBack={() => props.onBack()}
            onSkip={props.setup?.model?.offered ? undefined : () => props.onNext()}
            primary="Continue"
            disabled={!props.setup?.model?.offered}
            onPrimary={() => props.onNext()}
          />
        </Match>
        <Match when={props.stage === 'apps'}>
          <AppsStage
            apps={props.apps}
            running={props.hostStatus === undefined || props.hostStatus.state === 'ready'}
          />
          <StageActions
            onBack={() => props.onBack()}
            primary="Continue"
            onPrimary={() => props.onNext()}
          />
        </Match>
        <Match when={props.stage === 'conversation'}>
          <ConversationStage
            status={props.setup}
            onStart={(text) => props.onStart(text)}
            onFinish={() => props.onFinish()}
            onBack={() => props.onBack()}
          />
        </Match>
      </Switch>
    </SetupFrame>
  )
}
