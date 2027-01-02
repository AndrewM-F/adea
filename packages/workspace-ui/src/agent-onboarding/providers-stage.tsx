/*
 * Connect a provider: the sign-ins and the best known key providers, each one press away from the
 * dialog Settings uses. Keys and sign-ins are kept by Roam; what is connected is read from it.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { apiKeyProvider } from '@adea-ai/types/model-providers'
import { RoamError, type RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamProvider,
  RoamProviderChoice,
  RoamProviderOps,
} from '@adea-ai/types/roam/providers'
import type { RoamSetupStatus } from '@adea-ai/types/roam/setup'
import type { RoamSpend } from '@adea-ai/types/roam/spend'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Item, ItemDescription, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createEffect, createMemo, createSignal, For, Loading, Show } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import type { JSX } from '@solidjs/web'

import { openLeadTurnSpendSettings } from '../lead-turn-spend-toast'
import { ProviderMark } from '../provider-mark'
import { keepFocus } from '../roam/keep-place'
import type { RoamProviderTarget } from '../roam/provider-dialog'
import {
  hasUsableKey,
  providerState,
  VAULT_PROBLEM,
  vaultProblemText,
} from '../roam/provider-words'
import { followRoamOp } from '../roam/session-follow'
import { SPEND_CAP, spendBlocked } from '../roam/session-words'

const RoamProviderDialog = lazy(
  () =>
    import('../roam/provider-dialog').then((module) => ({ default: module.RoamProviderDialog })),
  { dismiss: (props) => props.onClose() }
)

/** How many to offer beside those that are connected; the rest are under More providers. */
const FEATURED = 8

const rank = ({ type, key }: RoamProviderChoice) => (key ? apiKeyProvider(type)?.popular : 0)

/** Subscriptions first, as they need no key, then the best known. */
export function featuredProviders(
  choices: readonly RoamProviderChoice[],
  present: readonly RoamProvider[]
): readonly RoamProviderChoice[] {
  const here = new Set(present.map(({ type }) => type))
  return choices
    .filter((choice) => !here.has(choice.type) && rank(choice) !== undefined)
    .toSorted((a, b) => rank(a)! - rank(b)! || a.name.localeCompare(b.name, 'en'))
    .slice(0, FEATURED)
}

const waysOf = ({ key, signIn }: RoamProviderChoice) =>
  signIn ? (key ? 'Subscription or API key' : 'Subscription') : 'API key'

function ProviderRow(props: {
  type: string
  name: string
  about: string
  trailing: JSX.Element
}): JSX.Element {
  return (
    <li class="min-w-0" data-onboarding-provider={props.type}>
      <Item
        variant="outline"
        size="sm"
        media={<ProviderMark providerId={props.type} name={props.name} />}
        trailing={props.trailing}
      >
        <ItemTitle>{props.name}</ItemTitle>
        <ItemDescription>{props.about}</ItemDescription>
      </Item>
    </li>
  )
}

function Problem(props: { title: string; text?: string | undefined; children?: JSX.Element }) {
  return (
    <Item role="status" variant="outline" stackTrailing trailing={props.children}>
      <ItemTitle class="whitespace-normal">{props.title}</ItemTitle>
      <Show when={props.text}>
        <ItemDescription clamp={false}>{props.text}</ItemDescription>
      </Show>
    </Item>
  )
}

export function ProvidersStage(props: {
  connection: RoamConnection<RoamProviderOps>
  setup: RoamSetupStatus | undefined
  spend: RoamSpend | undefined
}): JSX.Element {
  const list = followRoamOp<RoamProviderOps, 'providers.watch'>(
    () => props.connection,
    'providers.watch',
    () => ({})
  )
  const [choices, setChoices] = createSignal<readonly RoamProviderChoice[]>()
  const [unread, setUnread] = createSignal(false)
  const [attempt, setAttempt] = createSignal(0)
  const [target, setTarget] = createSignal<RoamProviderTarget>()
  createEffect(
    () => [props.connection, attempt()] as const,
    ([connection]) => {
      const asked = new AbortController()
      setUnread(false)
      connection.call('providers.choices', {}, { signal: asked.signal }).then(
        (all) => {
          if (!asked.signal.aborted) setChoices(all)
        },
        () => {
          if (!asked.signal.aborted) setUnread(true)
        }
      )
      return () => asked.abort()
    }
  )
  const present = () => list.value()?.providers ?? []
  const featured = createMemo(() => featuredProviders(choices() ?? [], present()))
  const capped = () => props.spend?.state === 'reached'
  const workspacePays = () => props.setup?.workspacePays === true
  const elsewhere = () => {
    const ended = list.ended()
    return ended instanceof RoamError && ended.reason === 'this_computer_only'
  }
  const problem = () => (list.ended() && !elsewhere()) || unread()

  return (
    <div ref={keepFocus} class="flex flex-col gap-3" data-onboarding-providers>
      <Show
        when={!elsewhere()}
        fallback={
          <Problem
            title="Providers are connected on another computer"
            text="Open ADEA on the computer that runs your agents to add or change them."
          />
        }
      >
        <Show when={workspacePays()}>
          <Text tone="muted">
            Your workspace pays for its agents. Your own provider is optional.
          </Text>
        </Show>
        <Show when={capped()}>
          <Problem title={SPEND_CAP.reached} text={spendBlocked(props.spend)}>
            <Button type="button" size="sm" onClick={openLeadTurnSpendSettings}>
              {SPEND_CAP.raise}
            </Button>
          </Problem>
        </Show>
        <Show when={list.value()?.vault}>
          {(vault) => <Problem title={VAULT_PROBLEM} text={vaultProblemText(vault())} />}
        </Show>
        <Show when={problem()}>
          <Problem title="Providers could not be read">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                if (list.ended()) list.retry()
                setAttempt((count) => count + 1)
              }}
            >
              Try again
            </Button>
          </Problem>
        </Show>
        <Show when={!problem() && !list.value()?.vault}>
          <Show
            when={list.value() && choices()}
            fallback={<LoadingSkeleton label="Loading providers" count={4} />}
          >
            <div class="@container">
              <ul class="grid gap-2 @lg:grid-cols-2" aria-label="Providers">
                <For each={present()} keyed={({ provider }) => provider}>
                  {(provider) => (
                    <ProviderRow
                      type={provider().type}
                      name={provider().name}
                      about={provider().method === 'oauth' ? 'Your subscription' : 'Your API key'}
                      trailing={
                        <Show
                          when={!hasUsableKey([provider()]) && provider().can.replace}
                          fallback={
                            <StatusChip
                              tone={providerState(provider()).tone}
                              label={providerState(provider()).label}
                            />
                          }
                        >
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setTarget({
                                type: provider().type,
                                replace: provider().provider,
                                signIn: provider().method === 'oauth',
                              })
                            }
                          >
                            {provider().method === 'oauth' ? 'Sign in again' : 'Replace key'}
                          </Button>
                        </Show>
                      }
                    />
                  )}
                </For>
                <For each={featured()} keyed={({ type }) => type}>
                  {(choice) => (
                    <ProviderRow
                      type={choice().type}
                      name={choice().name}
                      about={waysOf(choice())}
                      trailing={
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-label={`Connect ${choice().name}`}
                          onClick={() => setTarget({ type: choice().type })}
                        >
                          Connect
                        </Button>
                      }
                    />
                  )}
                </For>
              </ul>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <Text variant="caption" tone="muted">
                Keys and sign-ins stay on this computer.
              </Text>
              <Button type="button" variant="ghost" size="sm" onClick={() => setTarget({})}>
                More providers
              </Button>
            </div>
          </Show>
        </Show>
      </Show>
      <Show when={target()} keyed>
        {(to) => (
          <Loading fallback={null}>
            <RoamProviderDialog
              connection={props.connection}
              target={to}
              present={present()}
              onClose={() => setTarget(undefined)}
            />
          </Loading>
        )}
      </Show>
    </div>
  )
}
