/*
 * One Roam session in Agent view: its conversation, and beside it the views each area adds in
 * areas.ts. Everything shown comes from Roam over `roam`; nothing is kept here.
 */
import { requestEventReveal } from '@adea-ai/dev-view/history/event-reveal'
import type { RoamConversationTarget } from '@adea-ai/types/roam/conversation'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { ChatEmpty, ChatHeader } from '@adea-ai/ui/components/composites/chat'
import { ConversationPane } from '@adea-ai/ui/components/conversation'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DetailPanel,
  DetailPanelBody,
  DetailPanelHeader,
} from '@adea-ai/ui/components/ui/detail-panel'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Dynamic } from '@solidjs/web'
import { createEffect, createMemo, createSignal, For, Loading, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'

import { eventOfEntry } from './conversation-events'
import { createRoamConversationStore, type RoamConversationState } from './conversation-store'
import { RoamTranscript } from './conversation-transcript'
import { followRoamOp } from './session-follow'
import { roamFailure } from './session-words'
import { type RoamAgentOps, ROAM_SIDE_VIEWS, type RoamSideView } from './areas'

type Status = Readonly<{ tone: StatusTone; label: string }>

export function roamStatus(state: RoamConversationState): Status {
  if (state.status === 'opening') return { tone: 'pending', label: 'Opening' }
  if (state.status === 'waiting') return { tone: 'warning', label: 'Reconnecting' }
  if (state.status === 'ended') return { tone: 'danger', label: 'Not connected' }
  if (state.live?.retry) return { tone: 'warning', label: 'Trying again' }
  if (state.live?.working) return { tone: 'pending', label: 'Working' }
  if (state.live?.compactions.length) return { tone: 'pending', label: 'Summarizing' }
  return { tone: 'success', label: 'Ready' }
}

/** Who else is in the session, in words. */
export function othersHere(
  presence: Readonly<{ count: number; first: readonly { id: string; name: string }[] }> | undefined,
  self: string | undefined
): string | undefined {
  if (!presence || !self) return undefined
  const names = presence.first.filter(({ id }) => id !== self).map(({ name }) => name)
  const others = presence.count - (presence.first.length > names.length ? 1 : 0)
  if (others <= 0 || names.length === 0) return undefined
  const more = others - names.length
  return `${names.join(', ')}${more > 0 ? ` and ${more} more` : ''} also here`
}

export function RoamAgentView(props: {
  roam: RoamConnection<RoamAgentOps>
  session: string
  /** The conversation the session opens on, as `sessions.list` names it. */
  conversation: string
  title: string
  /** An entry to show, such as a search result. */
  entry?: number
  /** Host actions of the session, such as rename. */
  actions?: JSX.Element
  /** The views to offer; every area's when left out. */
  sideViews?: readonly RoamSideView[]
  composer?: (
    conversation: Readonly<{ target: RoamConversationTarget; state: RoamConversationState }>
  ) => JSX.Element
}) {
  const [opened, setOpened] = createSignal<string>()
  const views = () => props.sideViews ?? ROAM_SIDE_VIEWS
  const side = createMemo(() => views().find(({ id }) => id === opened()))
  const target = createMemo<RoamConversationTarget>(
    () => ({ session: props.session, conversation: props.conversation }),
    { equals: (a, b) => a.session === b.session && a.conversation === b.conversation }
  )

  const [state, setState] = createSignal<RoamConversationState>({
    status: 'opening',
    entries: [],
    older: 'idle',
  })
  let store: ReturnType<typeof createRoamConversationStore> | undefined
  createEffect(
    () => [props.roam, target()] as const,
    ([roam, at]) => {
      const mine = createRoamConversationStore({
        roam,
        target: at,
        onChange: () => {
          if (store === mine) setState(mine.state())
        },
      })
      store = mine
      setState(mine.state())
      return () => mine.dispose()
    }
  )

  // A search result can be older than the newest page.
  createEffect(
    () => {
      const { entries, older, before } = state()
      const { entry } = props
      if (entry === undefined || entries.length === 0) return undefined
      const missing = (entries[0]?.id ?? 0) > entry && before !== undefined
      // Words, so that it runs once for each step and not for every change of the conversation.
      return missing ? (older === 'idle' ? 'load' : 'wait') : eventOfEntry(entry)
    },
    (step) => {
      if (step === 'load') void store?.loadOlder()
      else if (step && step !== 'wait')
        requestEventReveal(
          untrack(() => props.session),
          step
        )
    }
  )

  const presence = followRoamOp(
    () => props.roam,
    'sessions.presence',
    () => ({ session: props.session })
  )
  const [self, setSelf] = createSignal<string>()
  createEffect(
    () => props.roam,
    (roam) => {
      let current = true
      roam.call('roam.identity', {}).then(
        ({ personId }) => {
          if (current) setSelf(personId)
        },
        // Without it the view only leaves out who else is here.
        () => {}
      )
      return () => {
        current = false
      }
    }
  )

  const status = () => roamStatus(state())
  return (
    <ConversationPane
      data-roam-session={props.session}
      aria-label={`Conversation ${props.title}`}
      gutter
      // Files, documents and terminals need more room than a thread of replies.
      class={side() ? 'md:grid-cols-2 lg:grid-cols-2' : undefined}
      header={
        <ChatHeader
          title={props.title}
          subtitle={othersHere(presence.value(), self())}
          status={<StatusChip role="status" tone={status().tone} label={status().label} />}
          actions={
            <>
              <For each={views()}>
                {(view) => (
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={view.title}
                    aria-pressed={opened() === view.id ? 'true' : 'false'}
                    tooltip={view.title}
                    onClick={() => setOpened((now) => (now === view.id ? undefined : view.id))}
                  >
                    <Dynamic component={view.icon} />
                  </ActionButton>
                )}
              </For>
              {props.actions}
            </>
          }
        />
      }
      composer={props.composer?.({ target: target(), state: state() })}
      thread={
        <Show when={side()} keyed>
          {(view) => (
            <DetailPanel label={view.title} data-roam-side-view={view.id}>
              <DetailPanelHeader
                title={view.title}
                dismissLabel={`Close ${view.title.toLowerCase()}`}
                onDismiss={() => setOpened(undefined)}
              />
              <DetailPanelBody>
                <Loading fallback={<StatusChip tone="pending" label="Opening" />}>
                  <Dynamic
                    component={view.component}
                    roam={props.roam}
                    session={props.session}
                    conversation={props.conversation}
                  />
                </Loading>
              </DetailPanelBody>
            </DetailPanel>
          )}
        </Show>
      }
    >
      <Show
        when={state().status !== 'ended' || state().entries.length > 0}
        fallback={
          <ChatEmpty
            title="This conversation did not open"
            description={roamFailure(state().error, 'open this conversation')}
            suggestions={
              <Button type="button" variant="outline" size="sm" onClick={() => store?.reopen()}>
                Try again
              </Button>
            }
          />
        }
      >
        <RoamTranscript
          target={target()}
          state={state()}
          onLoadOlder={async () => store?.loadOlder()}
        />
      </Show>
    </ConversationPane>
  )
}
