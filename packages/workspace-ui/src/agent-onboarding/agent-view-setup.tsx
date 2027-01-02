/*
 * Decides between the Agents page and Agent view's setup. Small, so the Agent view can hold it
 * without loading the setup: that loads when it is shown.
 *
 * It opens by itself only when Roam was never needed here, or says that a provider or a model is
 * missing. Somebody who has both never sees it, and a page the person already uses is not taken
 * away from them.
 */
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Button } from '@adea-ai/ui/components/ui/button'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam/host'
import type { RoamSetupOps } from '@adea-ai/types/roam/setup'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import { createEffect, createMemo, createSignal, Loading, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'

import { followRoamHost } from '../roam/host-status'
import { followRoamOp } from '../roam/session-follow'
import type { AgentSetupRoam } from './agent-onboarding'
import type { AgentSetupApps } from './apps-stage'
import {
  advanceAgentOnboarding,
  agentsNeedSetup,
  type AgentOnboardingStage,
  type AgentOnboardingState,
  backAgentOnboarding,
  dismissAgentOnboarding,
  finishAgentOnboarding,
  offersAgentSetup,
  openAgentOnboarding,
  readAgentOnboarding,
  type SetupStorage,
  writeAgentOnboarding,
} from './model'

const AgentOnboarding = lazy(() =>
  import('./agent-onboarding').then((module) => ({ default: module.AgentOnboarding }))
)

const STEPS = { providers: 'provider', model: 'model', conversation: 'session' } as const
const stepOf = (stage: AgentOnboardingStage) =>
  stage in STEPS ? STEPS[stage as keyof typeof STEPS] : undefined

export function AgentViewSetup(props: {
  /** This workspace's Roam; without it there is nothing to set up here. */
  roam: AgentSetupRoam | undefined
  host?: ((action: RoamHostAction) => Promise<RoamHostStatus>) | undefined
  apps: AgentSetupApps
  /** Opens a new conversation, with this text in its message field. */
  onStart: (text?: string) => void
  storage?: SetupStorage
  /** The Agents page. */
  children: JSX.Element
}): JSX.Element {
  const [state, setState] = createSignal<AgentOnboardingState>(
    untrack(() => readAgentOnboarding(props.storage))
  )
  // The newest state, written through at once: a signal read in the same tick still answers the
  // committed value.
  let latest = untrack(state)
  const update = (change: (current: AgentOnboardingState) => AgentOnboardingState) => {
    latest = change(latest)
    setState(latest)
    writeAgentOnboarding(latest, props.storage)
  }

  // Memos: the host hands out its services anew at any change, and an equal one is no change.
  const roam = createMemo(() => (state().status === 'completed' ? undefined : props.roam))
  const host = createMemo(() => (roam() ? props.host : undefined))
  const hostStatus = followRoamHost(host)
  const status = followRoamOp<RoamSetupOps, 'setup.status'>(roam, 'setup.status', () => ({}))
  const spend = followRoamOp<RoamSpendOps, 'spend.watch'>(roam, 'spend.watch', () => ({}))
  /** What Roam has, once it has read it in full. At the spend cap it hides its providers. */
  const setup = createMemo(() => {
    const current = status.value()
    if (!current || status.ended() || (!current.ready && current.providers.length === 0))
      return undefined
    return current
  })
  const known = createMemo(() =>
    (spend.value() || spend.ended()) && spend.value()?.state !== 'reached' && !setup()?.vault
      ? setup()
      : undefined
  )
  const neverNeeded = createMemo(() => hostStatus()?.waiting === true)
  const shown = createMemo(() => roam() !== undefined && state().status === 'in_progress')
  /** Agents can't answer yet, as far as is known. */
  const missing = createMemo(() => {
    const now = known()
    return neverNeeded() || (now !== undefined && agentsNeedSetup(now))
  })

  let page: HTMLDivElement | undefined
  // Roam can take a while to answer. A page the person began to use meanwhile stays.
  let used = false
  const use = () => void (used = true)
  createEffect(
    () => {
      if (!roam() || state().status !== 'new') return undefined
      const now = known()
      if (neverNeeded() || (now && offersAgentSetup(now))) return 'open'
      return now && !agentsNeedSetup(now) ? 'done' : undefined
    },
    (next) => {
      if (next === 'open' && !used) update(openAgentOnboarding)
      // Everything is there already: nothing to ask about again.
      if (next === 'done') update(finishAgentOnboarding)
    }
  )
  // Both stages need it, whether the person just came to them or the app was started again.
  const begins = createMemo(
    () => shown() && neverNeeded() && ['providers', 'model'].includes(state().stage)
  )
  createEffect(begins, (begin) => {
    if (begin) void untrack(host)?.('begin').catch(() => undefined)
  })
  // Kept with the person in Roam, so Home and their other devices are at the same step.
  const reached = createMemo(() => {
    const tour = setup()?.tour
    const step = shown() && tour && !tour.finished ? stepOf(state().stage) : undefined
    return step === tour?.step ? undefined : step
  })
  createEffect(reached, (step) => {
    if (step)
      void untrack(roam)
        ?.call('setup.reach', { step })
        .catch(() => undefined)
  })
  const over = (change: typeof finishAgentOnboarding) => {
    // Home asks no more either. Only a marker: what is set up is read from what is there.
    if (setup()?.tour?.finished === false)
      void roam()
        ?.call('setup.finish', {})
        .catch(() => undefined)
    update(change)
  }
  createEffect(shown, (now, before) => {
    if (before && !now) page?.focus()
  })

  return (
    <Show
      when={shown() ? roam() : undefined}
      fallback={
        <div
          ref={(element) => {
            page = element
            element.addEventListener('pointerdown', use, true)
            element.addEventListener('keydown', use, true)
          }}
          class="flex h-full min-h-0 flex-col outline-none"
          tabindex={-1}
          data-agent-onboarding="finished"
        >
          <div class="min-h-0 flex-1">{props.children}</div>
          <Show when={props.roam && state().status === 'dismissed' && missing()}>
            <div class="flex justify-center pb-6">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => update(openAgentOnboarding)}
              >
                Resume setup
              </Button>
            </div>
          </Show>
        </div>
      }
    >
      {(connection) => (
        <Loading fallback={<LoadingBar label="Opening setup" />}>
          <AgentOnboarding
            roam={connection()}
            host={props.host}
            hostStatus={hostStatus()}
            setup={setup()}
            spend={spend.value()}
            apps={props.apps}
            stage={state().stage}
            onNext={() => update(advanceAgentOnboarding)}
            onBack={() => update(backAgentOnboarding)}
            onDismiss={() => over(dismissAgentOnboarding)}
            onFinish={() => over(finishAgentOnboarding)}
            onStart={(text) => {
              over(finishAgentOnboarding)
              props.onStart(text)
            }}
          />
        </Loading>
      )}
    </Show>
  )
}
