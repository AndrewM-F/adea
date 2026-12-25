import { notifyError, notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type {
  RoamInboxOps,
  RoamRequest,
  RoamRequestSettled,
  RoamRequestSource,
} from '@adea-ai/types/roam/inbox'
import { Confirmation } from '@adea-ai/ui/components/composites/confirmation'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Item, ItemDescription, ItemTitle } from '@adea-ai/ui/components/ui/item'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { RadioGroup, RadioGroupItem } from '@adea-ai/ui/components/ui/radio-group'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { createEffect, createSignal, For, Match, Show, Switch, untrack } from 'solid-js'

import { createTickingClock } from '../ticking-clock'
import { roamTyped } from './left'
import {
  ACCESS_HOURS,
  answerable,
  emptyDraft,
  replyFrom,
  requestFailure,
  requestOutcome,
  whenLabel,
} from './request-model'
import { requestSubject, requestTitle } from './request-text'

export type RoamRequestCardProps = {
  roam: RoamConnection<RoamInboxOps>
  request: RoamRequest
  now?: number
  /** The request as it stands after this person, or somebody before them, settled it. */
  onSettled(request: RoamRequest): void
  /** Opens the conversation that asked; left out where that is the one on screen. */
  onOpen?(from: RoamRequestSource): void
}

/** One request, drawn the same in the conversation that raised it and in the inbox. */
export function RoamRequestCard(props: RoamRequestCardProps) {
  // The card goes away with its conversation, or when the page is loaded again; an answer that is
  // being written does not.
  const written = untrack(() =>
    roamTyped(`request:${props.request.request}`, (kept) =>
      typeof kept === 'string' ? kept : undefined
    )
  )
  const [draft, setDraft] = createSignal(
    untrack(() => ({ ...emptyDraft(props.request), text: written.get() ?? '' }))
  )
  createEffect(
    () => props.request.outcome,
    (outcome) => {
      if (outcome) written.set(undefined)
    }
  )
  const now = () => props.now ?? Date.now()
  const detail = <Kind extends RoamRequest['detail']['kind']>(kind: Kind) => {
    const current = props.request.detail
    return current.kind === kind
      ? (current as Extract<RoamRequest['detail'], { kind: Kind }>)
      : undefined
  }

  const settle = async (send: () => Promise<RoamRequestSettled>) => {
    let settled: RoamRequestSettled
    try {
      settled = await send()
    } catch (error) {
      // Confirmation shows this and keeps the buttons.
      throw new Error(requestFailure(error, 'send'), { cause: error })
    }
    if (!settled.accepted)
      notifyInfo('This request was already settled', {
        description: requestOutcome(settled.request),
        key: `roam-request-${settled.request.request}`,
      })
    written.set(undefined)
    props.onSettled(settled.request)
  }
  const answer = () => {
    const reply = replyFrom(props.request, draft())
    if (typeof reply === 'string') return Promise.reject(new Error(reply))
    const { request } = props.request
    return settle(() => props.roam.call('inbox.answer', { request, reply }))
  }
  const decline = () => {
    const { request } = props.request
    return settle(() => props.roam.call('inbox.decline', { request }))
  }
  const withdraw = async () => {
    const { request } = props.request
    try {
      await settle(() => props.roam.call('inbox.withdraw', { request }))
    } catch (error) {
      notifyError(error instanceof Error ? error.message : 'Couldn’t withdraw the request.')
    }
  }
  const openButton = () => (
    <Show when={props.onOpen && props.request.from}>
      {(from) => (
        <Button size="xs" variant="ghost" onClick={() => props.onOpen?.(from())}>
          Open conversation
        </Button>
      )}
    </Show>
  )
  const suggested = () => {
    const make = detail('make')
    return make && Object.keys(make.suggested).length > 0
      ? {
          kind: 'code' as const,
          title: 'Settings it will use',
          language: 'json',
          code: JSON.stringify(make.suggested, null, 2),
        }
      : undefined
  }

  return (
    <Show
      when={props.request.outcome}
      fallback={
        <Confirmation
          data-roam-request={props.request.request}
          state={props.request.canAnswer ? 'requested' : 'unavailable'}
          disabledReason={
            props.request.canAnswer ? undefined : 'Someone else has to answer this request.'
          }
          title={requestTitle(props.request)}
          description={[detail('question') ? '' : requestSubject(props.request), props.request.why]
            .filter(Boolean)
            .join(' · ')}
          details={suggested()}
          approveLabel={detail('question') ? 'Send answer' : detail('access') ? 'Allow' : 'Approve'}
          denyLabel="Decline"
          onApprove={answerable(props.request) ? answer : undefined}
          onDeny={decline}
        >
          <Switch>
            <Match when={detail('question')}>
              {(question) => (
                <>
                  <p class="text-sm whitespace-pre-wrap wrap-anywhere">{question().question}</p>
                  <Show when={props.request.canAnswer}>
                    <Show
                      when={question().choices.length > 0}
                      fallback={
                        <Textarea
                          size="comfortable"
                          resize="none"
                          aria-label="Your answer"
                          placeholder="Your answer"
                          value={draft().text}
                          onInput={(event) => {
                            const text = event.currentTarget.value
                            written.set(text || undefined)
                            setDraft((current) => ({ ...current, text }))
                          }}
                        />
                      }
                    >
                      {/* Roam takes one of the offered answers and refuses any other text. */}
                      <RadioGroup
                        aria-label="Answers to pick from"
                        value={draft().choice}
                        onChange={(choice: string) =>
                          setDraft((current) => ({ ...current, choice }))
                        }
                      >
                        <For each={question().choices}>
                          {(choice) => (
                            <RadioGroupItem
                              value={choice}
                              label={choice}
                              class="[&>:last-child]:min-w-0 [&>:last-child]:wrap-anywhere"
                            />
                          )}
                        </For>
                      </RadioGroup>
                    </Show>
                  </Show>
                </>
              )}
            </Match>
            <Match when={detail('access') && props.request.canAnswer}>
              <FormField label="Allow for">
                <NativeSelect
                  size="sm"
                  value={draft().hours}
                  options={ACCESS_HOURS}
                  onChange={(event) => {
                    const hours = event.currentTarget.value
                    setDraft((current) => ({ ...current, hours }))
                  }}
                />
              </FormField>
            </Match>
            <Match when={detail('make')?.exact && props.request.canAnswer}>
              <FormField label="Name">
                <Input
                  size="sm"
                  value={draft().name}
                  onInput={(event) => {
                    const name = event.currentTarget.value
                    setDraft((current) => ({ ...current, name }))
                  }}
                />
              </FormField>
            </Match>
            <Match when={!answerable(props.request)}>
              <p class="text-xs text-muted-foreground">
                This kind of request can only be declined here.
              </p>
            </Match>
          </Switch>
          <div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              {`${props.request.expiresAt < now() ? 'Expired' : 'Expires'} ${whenLabel(props.request.expiresAt, now())}`}
            </span>
            <span class="flex-1" />
            {openButton()}
            <Show when={props.request.canWithdraw}>
              <Button size="xs" variant="ghost" onClick={() => void withdraw()}>
                Withdraw
              </Button>
            </Show>
          </div>
        </Confirmation>
      }
    >
      {(outcome) => (
        <Item
          variant="outline"
          stackTrailing
          class="max-w-xl"
          data-roam-request={props.request.request}
          trailing={openButton()}
        >
          <ItemTitle>{requestTitle(props.request)}</ItemTitle>
          <ItemDescription>{requestSubject(props.request)}</ItemDescription>
          <Show when={outcome().said}>
            {(said) => <p class="text-sm whitespace-pre-wrap wrap-anywhere">{said()}</p>}
          </Show>
          <ItemDescription role="status">
            {`${requestOutcome(props.request)} · ${whenLabel(outcome().at, now())}`}
          </ItemDescription>
        </Item>
      )}
    </Show>
  )
}

/** A request where its conversation raised it. It follows answers given on other devices. */
export function RoamTranscriptRequest(props: {
  roam: RoamConnection<RoamInboxOps>
  request: string
  at?: Readonly<{ session: string; conversation: string; entry: string }>
  now?: number
}) {
  const clock = createTickingClock()
  const [row, setRow] = createSignal<RoamRequest>()
  const [failed, setFailed] = createSignal<string>()
  let latest = 0
  let stop: (() => void) | undefined
  const show = (next: RoamRequest) => {
    setRow(next)
    // A settled request never changes again.
    if (next.outcome) stop?.()
  }
  const read = async () => {
    const mine = ++latest
    const { request, at } = props
    try {
      const next = await props.roam.call('inbox.read', { request, ...(at ? { at } : {}) })
      if (mine !== latest) return
      setFailed(undefined)
      show(next)
    } catch (error) {
      if (mine === latest) setFailed(requestFailure(error, 'read'))
    }
  }
  createEffect(
    () => [props.roam, props.request] as const,
    ([roam]) => {
      setRow(undefined)
      stop = roam.watch('inbox.watch', {}, { onEvent: () => void read(), onEnd: () => void read() })
      return () => {
        latest += 1
        stop?.()
      }
    }
  )
  return (
    <Show
      when={row()}
      fallback={
        <Show when={failed()} fallback={<LoadingSkeleton label="Loading request" count={1} />}>
          {(message) => (
            <Item
              variant="outline"
              trailing={
                <Button size="xs" variant="outline" onClick={() => void read()}>
                  Try again
                </Button>
              }
            >
              <ItemDescription>{message()}</ItemDescription>
            </Item>
          )}
        </Show>
      }
    >
      {(request) => (
        <RoamRequestCard
          roam={props.roam}
          request={request()}
          now={props.now ?? clock()}
          onSettled={(next) => {
            latest += 1
            show(next)
          }}
        />
      )}
    </Show>
  )
}
