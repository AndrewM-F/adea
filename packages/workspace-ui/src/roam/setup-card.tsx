// Home › Set up your agents: connect a provider, choose a model, start the first conversation. Each
// step reads what Roam already has, so a person who moved over with everything in place never sees
// it, nothing is made twice, and stopping halfway continues at the same step on any device.
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamHostAction, RoamHostStatus } from '@adea-ai/types/roam/host'
import type {
  RoamModelThinking,
  RoamProviderModels,
  RoamSetupOps,
  RoamSetupStatus,
  RoamSetupStep,
} from '@adea-ai/types/roam/setup'
import type { RoamSpendOps } from '@adea-ai/types/roam/spend'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { ModelSelector, type ModelOption } from '@adea-ai/ui/components/composites/model-selector'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@adea-ai/ui/components/ui/card'
import { Item, ItemDescription, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import type { JSX } from '@solidjs/web'
import { Bot, KeyRound, MessageSquare } from '@lucide/solid'
import { createEffect, createMemo, createSignal, Show } from 'solid-js'

import { openLeadTurnSpendSettings } from '../lead-turn-spend-toast'
import { ProviderMark } from '../provider-mark'
import { keepFocus } from './keep-place'
import { VAULT_PROBLEM, vaultProblemText } from './provider-words'
import { RoamLoading } from './roam-loading'
import { followRoamOp } from './session-follow'
import { SPEND_CAP, spendBlocked } from './session-words'
import { isRoamOff, nextSetupStep, roamErrorText } from './setup-state'

const LEVELS: readonly { id: RoamModelThinking; label: string }[] = [
  { id: 'off', label: 'Off' },
  { id: 'minimal', label: 'Minimal' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra high' },
  { id: 'max', label: 'Max' },
]
const modelId = (provider: string, model: string) => `${provider}\u0000${model}`

export type RoamSetupCardProps = {
  connection: RoamConnection<RoamSetupOps & RoamSpendOps>
  /** A mapped workspace; without one, the person's own space. */
  workspace?: string
  /** False while this device has no network. Everything already set up keeps working. */
  online?: boolean
  /** This computer's Pi Roam, to say so when it didn't start. */
  host?: (action: RoamHostAction) => Promise<RoamHostStatus>
  onConnectProvider: () => void
  onOpenSession: (workspace: string) => void
}

export function RoamSetupCard(props: RoamSetupCardProps) {
  const status = followRoamOp<RoamSetupOps, 'setup.status'>(
    () => props.connection,
    'setup.status',
    () => (props.workspace ? { workspace: props.workspace } : {})
  )
  const spend = followRoamOp<RoamSpendOps, 'spend.watch'>(
    () => props.connection,
    'spend.watch',
    () => ({})
  )
  /** Roam hides providers at the cap, so what is still to do can't be told then. */
  const capped = () => spend.value()?.state === 'reached'
  const [resumed, setResumed] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const step = () => {
    const current = status.value()
    return current && nextSetupStep(current)
  }
  // With nothing connected yet, "no provider" is only true once Roam has read them all.
  const settled = () => {
    const current = status.value()
    // An ended watch says nothing about now: its last value may be from before a change.
    if (status.ended() || (!spend.value() && !spend.ended())) return false
    return Boolean(current && (current.ready || current.providers.length > 0))
  }
  /** Nothing below can be done until it is put right, whatever is set up already. */
  const vault = () => (settled() && !capped() ? status.value()?.vault : undefined)
  const skipped = () => status.value()?.tour?.finished === true && !resumed()

  // Kept with the person in Roam, so their other devices are at the same step.
  createEffect(
    () => {
      const current = status.value()
      const next = step()
      if (!settled() || capped() || !next || !current?.tour || current.tour.finished)
        return undefined
      return current.tour.step === next ? undefined : next
    },
    (next) => {
      // Only a marker: the steps themselves come from what is there.
      if (next) void props.connection.call('setup.reach', { step: next }).catch(() => {})
    }
  )

  // The chosen model is known by its id; its name is in the models on offer.
  const [offers, setOffers] = createSignal<readonly RoamProviderModels[]>()
  createEffect(
    () => {
      const wanted =
        settled() && step() === 'session' && status.value()?.model?.offered && !offers()
      return wanted ? ([props.connection, props.workspace] as const) : undefined
    },
    (at) => {
      if (!at) return undefined
      const [connection, workspace] = at
      const asked = new AbortController()
      connection
        .call('setup.models', workspace ? { workspace } : {}, { signal: asked.signal })
        .then((read) => {
          if (!asked.signal.aborted) setOffers(read)
        })
        .catch(() => {})
      return () => asked.abort()
    }
  )

  // Not the signal: a second press can come before it has settled.
  let running = false
  const run = async (failed: string, action: () => Promise<void>) => {
    if (running) return
    running = true
    setBusy(true)
    try {
      await action()
    } catch (error) {
      notifyError(failed, { description: roamErrorText(error) })
    } finally {
      running = false
      setBusy(false)
    }
  }
  const place = () => (props.workspace ? { workspace: props.workspace } : {})
  const skip = () =>
    run('Setup was not skipped', async () => {
      await props.connection.call('setup.finish', {})
      setResumed(false)
    })
  const start = () =>
    run('The conversation did not start', async () => {
      const { workspace } = await props.connection.call('setup.openSession', place())
      props.onOpenSession(workspace)
    })

  return (
    <Show
      when={!vault() && !isRoamOff(status.ended()) && !(settled() && !step())}
      fallback={
        <Show when={vault()}>
          {(problem) => (
            <Card size="sm" data-roam-setup="vault">
              <CardHeader>
                <CardTitle>{VAULT_PROBLEM}</CardTitle>
                <CardDescription class="wrap-anywhere">
                  {vaultProblemText(problem())}
                </CardDescription>
              </CardHeader>
            </Card>
          )}
        </Show>
      }
    >
      <Card ref={keepFocus} size="sm" data-roam-setup={step() ?? 'loading'}>
        <Show
          when={!status.ended() && !capped()}
          fallback={
            <Show
              when={capped()}
              fallback={
                <CardHeader class="flex flex-wrap items-start justify-between">
                  <div class="flex w-min min-w-0 flex-auto flex-col gap-1">
                    <CardTitle>
                      <span class="block truncate leading-tight">Setup could not be read</span>
                    </CardTitle>
                    <CardDescription>
                      Your conversations and settings are not affected.
                    </CardDescription>
                  </div>
                  <CardAction class="ms-auto">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => status.retry()}
                    >
                      Try again
                    </Button>
                  </CardAction>
                </CardHeader>
              }
            >
              <CardHeader class="flex flex-wrap items-start justify-between">
                <div class="flex w-min min-w-0 flex-auto flex-col gap-1">
                  <CardTitle>
                    <span class="block truncate leading-tight">{SPEND_CAP.reached}</span>
                  </CardTitle>
                  <CardDescription>{spendBlocked(spend.value())}</CardDescription>
                </div>
                <CardAction class="ms-auto">
                  <Button type="button" size="sm" onClick={openLeadTurnSpendSettings}>
                    {SPEND_CAP.raise}
                  </Button>
                </CardAction>
              </CardHeader>
            </Show>
          }
        >
          <CardHeader class="flex flex-wrap items-start justify-between">
            <div class="flex w-min min-w-0 flex-auto flex-col gap-1">
              <CardTitle>
                <span class="block truncate leading-tight">
                  {skipped() ? 'Finish setting up' : 'Set up your agents'}
                </span>
              </CardTitle>
              <CardDescription>
                {skipped()
                  ? step() === 'session'
                    ? 'Your agents are ready. Start your first conversation.'
                    : 'Agents need a provider and a model before they can answer.'
                  : 'Three steps to your first conversation.'}
              </CardDescription>
            </div>
            <Show when={settled() && status.value()?.tour}>
              <CardAction class="ms-auto">
                <Button
                  type="button"
                  variant={skipped() ? 'outline' : 'ghost'}
                  size="sm"
                  disabled={busy()}
                  onClick={() => {
                    if (skipped()) setResumed(true)
                    else if (resumed()) setResumed(false)
                    else void skip()
                  }}
                >
                  {skipped() ? 'Continue' : 'Skip for now'}
                </Button>
              </CardAction>
            </Show>
          </CardHeader>
          <Show when={!skipped()}>
            <CardContent>
              <Show
                when={settled() ? status.value() : undefined}
                fallback={<RoamLoading label="Reading your setup" count={3} host={props.host} />}
              >
                {(current) => (
                  <ol class="flex flex-col gap-2">
                    <Step
                      step="provider"
                      now={step()}
                      icon={<KeyRound aria-hidden="true" />}
                      title="Connect a provider"
                      detail={
                        current().providers.length
                          ? current()
                              .providers.map(({ name }) => name)
                              .join(', ')
                          : props.online === false
                            ? 'You are offline. Connect to the internet to add a provider.'
                            : 'Use your own key or sign in with a subscription.'
                      }
                    >
                      <Button
                        type="button"
                        size="sm"
                        disabled={props.online === false}
                        onClick={() => props.onConnectProvider()}
                      >
                        Connect
                      </Button>
                    </Step>
                    <Step
                      step="model"
                      now={step()}
                      icon={<Bot aria-hidden="true" />}
                      title="Choose a model"
                      detail={modelDetail(current(), offers())}
                    >
                      <ModelStep
                        connection={props.connection}
                        workspace={props.workspace}
                        status={current()}
                        onRead={setOffers}
                      />
                    </Step>
                    <Step
                      step="session"
                      now={step()}
                      icon={<MessageSquare aria-hidden="true" />}
                      title="Open your first conversation"
                      detail="It opens empty. Nothing is sent until you write."
                    >
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy()}
                        onClick={() => void start()}
                      >
                        <Show when={busy()}>
                          <Spinner size="inline" label={false} />
                        </Show>
                        Start
                      </Button>
                    </Step>
                  </ol>
                )}
              </Show>
            </CardContent>
          </Show>
        </Show>
      </Card>
    </Show>
  )
}

function modelDetail(
  status: RoamSetupStatus,
  offers: readonly RoamProviderModels[] | undefined
): string {
  const { model } = status
  if (model && !model.offered && status.providers.length > 0)
    return `${model.model} is no longer available. Pick another one.`
  if (model?.offered)
    return (
      offers
        ?.find(({ provider }) => provider === model.provider)
        ?.models.find((each) => each.model === model.model)?.name ?? model.model
    )
  return status.modelEditable
    ? 'New conversations start with it. You can switch at any time.'
    : 'A workspace owner chooses the model here.'
}

const ORDER: readonly RoamSetupStep[] = ['provider', 'model', 'session']

/** One step: done, up now with its control, or still to come. */
function Step(props: {
  step: RoamSetupStep
  now: RoamSetupStep | undefined
  icon: JSX.Element
  title: string
  detail: string
  children: JSX.Element
}) {
  const state = () => {
    const now = props.now ? ORDER.indexOf(props.now) : ORDER.length
    const own = ORDER.indexOf(props.step)
    return own < now ? 'done' : own === now ? 'now' : 'later'
  }
  return (
    <li data-setup-step={props.step} data-state={state()}>
      <Item
        variant={state() === 'now' ? 'outline' : 'muted'}
        size="sm"
        stackTrailing={state() === 'now'}
        media={props.icon}
        aria-current={state() === 'now' ? 'step' : undefined}
        trailing={
          <Show
            when={state() === 'now'}
            fallback={
              <Show when={state() === 'done'}>
                <Badge variant="success">Done</Badge>
              </Show>
            }
          >
            {props.children}
          </Show>
        }
      >
        <ItemTitle class="whitespace-normal">{props.title}</ItemTitle>
        <ItemDescription clamp={state() === 'done'} title={props.detail}>
          {props.detail}
        </ItemDescription>
      </Item>
    </li>
  )
}

/** The models the connected providers offer now. Nothing is picked for the person. */
function ModelStep(props: {
  connection: RoamConnection<RoamSetupOps>
  workspace: string | undefined
  status: RoamSetupStatus
  onRead: (offers: readonly RoamProviderModels[]) => void
}) {
  const [offers, setOffers] = createSignal<readonly RoamProviderModels[]>()
  const [failed, setFailed] = createSignal(false)
  const [attempt, setAttempt] = createSignal(0)
  const [picked, setPicked] = createSignal<string>()
  const providers = createMemo(() =>
    props.status.providers.map(({ provider }) => provider).join('\u0000')
  )

  // Read again when a provider is connected or removed.
  createEffect(
    () => [props.connection, props.workspace, providers(), attempt()] as const,
    ([connection, workspace]) => {
      const asked = new AbortController()
      setFailed(false)
      connection
        .call('setup.models', workspace ? { workspace } : {}, { signal: asked.signal })
        .then((read) => {
          if (asked.signal.aborted) return
          setOffers(read)
          props.onRead(read)
        })
        .catch(() => {
          if (!asked.signal.aborted) setFailed(true)
        })
      return () => asked.abort()
    }
  )

  const options = createMemo<readonly ModelOption[]>(() =>
    (offers() ?? []).flatMap(({ provider, name, models }) =>
      models.map((each) => ({
        id: modelId(provider, each.model),
        label: each.name,
        provider: name,
        ...(each.reasoning ? { efforts: LEVELS } : {}),
      }))
    )
  )
  const iconOf = (name: string) => (
    <ProviderMark
      providerId={offers()?.find((each) => each.name === name)?.provider ?? name}
      name={name}
    />
  )

  const choose = async (id: string) => {
    const [provider = '', model = ''] = id.split('\u0000')
    setPicked(id)
    try {
      await props.connection.call('setup.setModel', {
        ...(props.workspace ? { workspace: props.workspace } : {}),
        provider,
        model,
      })
    } catch (error) {
      setPicked(undefined)
      notifyError('The model was not saved', { description: roamErrorText(error) })
    }
  }

  return (
    <Show
      when={props.status.modelEditable}
      fallback={<Badge variant="outline">Waiting for an owner</Badge>}
    >
      <Show
        when={!failed()}
        fallback={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setAttempt((count) => count + 1)}
          >
            Load models again
          </Button>
        }
      >
        <Show when={offers()} fallback={<Spinner size="inline" label="Loading models" />}>
          <ModelSelector
            label="Model for new conversations"
            models={options()}
            value={picked()}
            onChange={(id) => void choose(id)}
            modelIcon={(model) => iconOf(model.provider)}
            disabledReason={
              options().length === 0
                ? 'Your providers offer no chat models right now.'
                : picked()
                  ? 'Saving'
                  : undefined
            }
          />
        </Show>
      </Show>
    </Show>
  )
}
