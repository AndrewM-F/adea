/*
 * One Roam session in Agent view: its conversation, and beside it the views each area adds in
 * areas.ts. Everything shown comes from Roam over `roam`; nothing is kept here.
 */
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import { requestEventReveal } from '@adea-ai/dev-view/history/event-reveal'
import type { RoamConversationTarget } from '@adea-ai/types/roam/conversation'
import type { RoamInboxOps } from '@adea-ai/types/roam/inbox'
import type { RoamConnection } from '@adea-ai/types/roam/core'
import type { RoamSessionRow } from '@adea-ai/types/roam/sessions'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { ChatEmpty } from '@adea-ai/ui/components/composites/chat'
import { ConversationPane } from '@adea-ai/ui/components/conversation'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DetailPanel,
  DetailPanelBody,
  DetailPanelHeader,
} from '@adea-ai/ui/components/ui/detail-panel'
import { platformModifierKey } from '@adea-ai/ui/components/ui/kbd'
import { StatusChip, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Info, Maximize2, Minimize2, Search, UserPlus } from '@lucide/solid'
import { Dynamic } from '@solidjs/web'
import { createEffect, createMemo, createSignal, flush, Loading, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'

import { ConversationHeader } from '../conversation-header'
import { offerSessionCommands } from './commands/session-commands'
import { eventForEntry } from './conversation-events'
import { createRoamConversationStore, type RoamConversationState } from './conversation-store'
import { RoamTranscript } from './conversation-transcript'
import type { RoamPeopleConnection } from './people-model'
import { RoamAgentsMenuItems } from './session-agents'
import { RoamSessionComposer, type RoamSessionComposerProps } from './session-composer'
import { followRoamOp } from './session-follow'
import { ROAM_NEEDS_YOU } from './session-rows'
import { roamFailure, roamReadFailure } from './session-words'
import { type RoamAgentOps, ROAM_SIDE_VIEWS, type RoamSideView } from './areas'
import { RoamSessionRequests } from './session-requests'

const InviteGuestDialog = lazy(
  () => import('./invite-guest-dialog').then((module) => ({ default: module.InviteGuestDialog })),
  { dismiss: (props) => props.onClose() }
)

const RoamSessionDetailsDialog = lazy(
  () =>
    import('./session-details-dialog').then((module) => ({
      default: module.RoamSessionDetailsDialog,
    })),
  { dismiss: (props) => props.onClose() }
)

type Status = Readonly<{ tone: StatusTone; label: string }>

export function roamStatus(state: RoamConversationState, needsYou = false): Status {
  if (state.status === 'opening') return { tone: 'pending', label: 'Opening' }
  if (state.status === 'waiting') return { tone: 'warning', label: 'Reconnecting' }
  if (state.status === 'ended') return { tone: 'danger', label: 'Not connected' }
  if (needsYou) return ROAM_NEEDS_YOU
  if (state.live?.retry) return { tone: 'warning', label: 'Trying again' }
  if (state.live?.working) return { tone: 'pending', label: 'Working' }
  if (state.live?.compactions.length) return { tone: 'pending', label: 'Summarizing' }
  if (state.live?.failure && state.live.failure.reason !== 'aborted')
    return { tone: 'danger', label: 'Stopped by an error' }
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
  /** The session row from `sessions.list`, when available (role, timestamps, path). */
  sessionRow?: RoamSessionRow
  /** Opens conversation search scoped to this session. */
  onOpenSearch?: () => void
  /** An agent of the session waits for an answer of this person. */
  needsYou?: boolean
  /** An entry to show, such as a search result. */
  entry?: number
  /** The view beside the conversation that a link asks for. */
  side?: string
  /** Host actions of the session, such as rename. */
  actions?: JSX.Element
  /** The views to offer; every area's when left out. */
  sideViews?: readonly RoamSideView[]
  /** The computer it runs on stopped answering, as the way to it says. */
  away?: boolean
  /** Another message field than the session's own. */
  composer?: (conversation: RoamSessionComposerProps) => JSX.Element
}) {
  const [opened, setOpened] = createSignal<string>()
  const [inviting, setInviting] = createSignal(false)
  const [detailsOpen, setDetailsOpen] = createSignal(false)
  createEffect(
    () => props.session,
    () => {
      setInviting(false)
      setDetailsOpen(false)
    }
  )
  createEffect(
    () => props.side,
    (side) => {
      if (side) setOpened(side)
    }
  )
  const views = () => props.sideViews ?? ROAM_SIDE_VIEWS
  const side = createMemo(() => views().find(({ id }) => id === opened()))
  const [expanded, setExpanded] = createSignal(false)
  /** The view has the conversation's place; that stays mounted under it, out of reach. */
  const filled = () => expanded() && side()?.fills === true
  // Focus goes with the person: into a view they open, whose button may give way to it, and from
  // there back to the message field.
  let panel: HTMLElement | undefined
  let entering = false
  const show = (id: string | undefined) => {
    entering = id !== undefined
    setOpened(id)
  }
  createEffect(side, (view) => {
    if (!view || !entering) return
    entering = false
    // After a menu that opened it has given focus back to its button.
    const timer = setTimeout(() => {
      if (!panel?.contains(document.activeElement)) panel?.querySelector('button')?.focus()
    })
    return () => clearTimeout(timer)
  })
  const leave = () => {
    const field = panel
      ?.closest('[data-roam-session]')
      ?.querySelector<HTMLElement>('[data-roam-composer] textarea')
    show(undefined)
    // The conversation may have been out of reach under the view until now.
    flush()
    field?.focus()
  }
  const onPanelKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
    // A field, an editor and a terminal have their own use for it.
    if ((event.target as Element).closest('input, textarea, select, [contenteditable]')) return
    event.preventDefault()
    leave()
  }
  // A subagent opened here, until the view shows another session or is sent to a conversation.
  const [subagent, setSubagent] = createSignal(() => {
    void props.session
    void props.conversation
    return undefined as string | undefined
  })
  const target = createMemo<RoamConversationTarget>(
    () => ({ session: props.session, conversation: subagent() ?? props.conversation }),
    { equals: (a, b) => a.session === b.session && a.conversation === b.conversation }
  )
  const agent = followRoamOp(
    () => props.roam,
    'sessions.agent',
    () => ({ session: props.session })
  )
  const row = createMemo(() => {
    const now = agent.value()
    return [...(now?.subagents ?? []), ...(now?.archivedSubagents ?? [])].find(
      ({ conversation }) => conversation === target().conversation
    )
  })
  const [notice, setNotice] = createSignal<string>()
  createNoticeToast(notice, { key: 'roam-session' })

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

  /** Nothing of the conversation arrived yet; its first answer always carries `live`. */
  const unread = createMemo(() => state().entries.length === 0 && state().live === undefined)

  // What an agent changed is there to read once its run ends.
  const [runs, setRuns] = createSignal(0)
  createEffect(
    () => ({ at: target(), working: state().live?.working ?? false }),
    (now, before) => {
      if (before?.working && !now.working && before.at === now.at) setRuns((count) => count + 1)
    }
  )

  // A search result can be older than the newest page.
  // A memo, so that it is shown once and not after every change of the conversation.
  const step = createMemo(() => {
    const { entries, older, before } = state()
    const { entry } = props
    if (entry === undefined || entries.length === 0) return undefined
    const missing = (entries[0]?.id ?? 0) > entry && before !== undefined
    return missing ? (older === 'idle' ? 'load' : 'wait') : 'show'
  })
  createEffect(
    () => [props.entry, step()] as const,
    ([entry, now]) => {
      if (now === 'load') void store?.loadOlder()
      if (now !== 'show' || entry === undefined) return
      const at = untrack(target)
      const event = eventForEntry(at, untrack(state).entries, entry)
      if (event) requestEventReveal(at.session, event)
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

  /** The words of a reply that go into the next message. */
  const [quote, setQuote] = createSignal<Readonly<{ text: string }>>()
  offerSessionCommands(
    () => props.title,
    () =>
      views().map(({ id, title }) => ({
        id: `view:${id}`,
        label: `Open ${title.toLowerCase()}`,
        run: () => show(id),
      }))
  )

  const status = (): Status =>
    props.away
      ? { tone: 'warning', label: 'Computer offline' }
      : roamStatus(state(), props.needsYou)
  const canInvite = () => props.sessionRow === undefined || props.sessionRow.role === 'admin'
  const hasSubagents = () => {
    const now = agent.value()
    return now !== undefined && now.subagents.length + now.archivedSubagents.length > 0
  }
  const archiveSubagent = (conversation: string, archived: boolean) => {
    const now = agent.value()
    if (!now) return
    setNotice(undefined)
    const { main } = now
    props.roam
      .call('sessions.archiveSubagent', {
        session: props.session,
        conversation,
        archived,
      })
      .then(
        () => {
          // Still shown, and not another one opened meanwhile.
          if (archived && target().conversation === conversation) setSubagent(main)
        },
        (error: unknown) =>
          setNotice(roamFailure(error, `${archived ? 'archive' : 'restore'} this subagent`))
      )
  }
  const component = (view: RoamSideView) => (
    // Made again for another session: a view may hold what it opened in the one before.
    <Show when={props.session} keyed>
      {(session) => (
        <Loading fallback={<StatusChip tone="pending" label="Opening" />}>
          <Dynamic
            component={view.component}
            roam={props.roam}
            session={session}
            conversation={target().conversation}
            runs={runs()}
          />
        </Loading>
      )}
    </Show>
  )
  return (
    <ConversationPane
      data-roam-session={props.session}
      aria-label={`Conversation ${props.title}`}
      gutter={!side()}
      // Files, documents and terminals need more room than a thread of replies.
      class={
        filled()
          ? 'md:grid-cols-1 lg:grid-cols-1 md:[&>*:not(:last-child)]:invisible'
          : side()
            ? // With room for one only, the view is over the conversation, as it is on a phone.
              'md:grid-cols-2 lg:grid-cols-2 @max-2xl/roam-view:grid-cols-1 @max-2xl/roam-view:[&>*:not(:last-child)]:invisible'
            : undefined
      }
      header={
        <ConversationHeader
          headingAs="h2"
          avatarSrc={OCTY_FACE_SRC}
          title={row()?.name ?? props.title}
          subtitle={[row() && props.title, 'Octy', othersHere(presence.value(), self())]
            .filter(Boolean)
            .join(' · ')}
          status={<StatusChip role="status" tone={status().tone} label={status().label} />}
          actions={
            <>
              <Show when={props.onOpenSearch}>
                {(openSearch) => (
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Search this conversation"
                    tooltip={`Search this conversation (${platformModifierKey()}+F)`}
                    tooltipSide="top"
                    onClick={() => openSearch()()}
                  >
                    <Search aria-hidden="true" />
                  </ActionButton>
                )}
              </Show>
              <Show when={canInvite()}>
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Add people or agents"
                  tooltip="Add people or agents"
                  tooltipSide="top"
                  data-conversation-add-people=""
                  onClick={() => setInviting(true)}
                >
                  <UserPlus aria-hidden="true" />
                </ActionButton>
              </Show>
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Open conversation details"
                tooltip="Open conversation details"
                tooltipSide="top"
                onClick={() => setDetailsOpen(true)}
              >
                <Info aria-hidden="true" />
              </ActionButton>
              <Show when={state().status === 'ended' && state().entries.length > 0}>
                <Button type="button" variant="outline" size="sm" onClick={() => store?.reopen()}>
                  Try again
                </Button>
              </Show>
              {props.actions}
            </>
          }
          options={views().map((view) => ({
            id: view.id,
            label: view.title,
            icon: view.icon,
            active: opened() === view.id,
            onSelect: () => show(opened() === view.id ? undefined : view.id),
          }))}
          hasExtraOptions={hasSubagents()}
          extraOptions={
            <Show when={agent.value()}>
              {(now) => (
                <RoamAgentsMenuItems
                  agent={now()}
                  current={target().conversation}
                  separatorBefore={views().length > 0}
                  onOpen={setSubagent}
                  onArchive={archiveSubagent}
                />
              )}
            </Show>
          }
        >
          <Show when={inviting()}>
            <Loading fallback={null}>
              <InviteGuestDialog
                roam={props.roam as unknown as RoamPeopleConnection}
                session={{ id: props.session, name: props.title }}
                onClose={() => setInviting(false)}
              />
            </Loading>
          </Show>
          <Show when={detailsOpen()}>
            <Loading fallback={null}>
              <RoamSessionDetailsDialog
                session={props.session}
                title={props.title}
                statusLabel={status().label}
                role={props.sessionRow?.role}
                madeAt={props.sessionRow?.madeAt}
                touchedAt={props.sessionRow?.touchedAt}
                path={props.sessionRow?.path}
                agent={agent.value()}
                presence={presence.value()}
                self={self()}
                onClose={() => setDetailsOpen(false)}
              />
            </Loading>
          </Show>
        </ConversationHeader>
      }
      composer={
        // The shared gutter follows the window; half a pane needs a smaller one.
        <div class={side() ? 'mx-3 mb-4' : 'contents'}>
          <Dynamic
            component={props.composer ?? RoamSessionComposer}
            roam={props.roam}
            target={target()}
            state={state()}
            agent={agent.value()}
            self={self()}
            title={props.title}
            quote={quote()}
          />
        </div>
      }
      thread={
        <Show when={side()} keyed>
          {(view) => (
            <DetailPanel
              label={view.title}
              data-roam-side-view={view.id}
              class={
                filled()
                  ? 'md:absolute md:inset-0'
                  : '@max-2xl/roam-view:absolute @max-2xl/roam-view:inset-0'
              }
              ref={(element: HTMLElement) => {
                panel = element
                element.addEventListener('keydown', onPanelKeyDown)
              }}
            >
              <DetailPanelHeader
                title={view.title}
                actions={
                  <Show when={view.fills}>
                    <ActionButton
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      class="@max-2xl/roam-view:hidden max-md:hidden"
                      aria-label={
                        filled() ? 'Show the conversation' : `Expand ${view.title.toLowerCase()}`
                      }
                      aria-pressed={filled() ? 'true' : 'false'}
                      tooltip={filled() ? 'Show the conversation' : 'Expand'}
                      onClick={() => setExpanded((now) => !now)}
                    >
                      {filled() ? <Minimize2 /> : <Maximize2 />}
                    </ActionButton>
                  </Show>
                }
                dismissLabel={`Close ${view.title.toLowerCase()}`}
                onDismiss={() => {
                  // By touch the message field would bring up the keyboard.
                  if (document.activeElement?.matches(':focus-visible')) leave()
                  else show(undefined)
                }}
              />
              <Show
                when={view.fills}
                fallback={<DetailPanelBody>{component(view)}</DetailPanelBody>}
              >
                <div class="min-h-0 flex-1 overflow-hidden">{component(view)}</div>
              </Show>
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
            description={roamReadFailure(state().error, 'open this conversation')}
            suggestions={
              <Button type="button" variant="outline" size="sm" onClick={() => store?.reopen()}>
                Try again
              </Button>
            }
          />
        }
      >
        {/* An empty transcript asks "What should we work on?", which is wrong until it was read. */}
        <Show
          when={!unread()}
          fallback={
            <div class="px-4 py-6">
              <LoadingSkeleton label="Opening this conversation" shape="chat" count={2} />
            </div>
          }
        >
          <RoamTranscript
            roam={props.roam}
            target={target()}
            state={state()}
            self={self()}
            onLoadOlder={async () => store?.loadOlder()}
            onQuote={(text) => setQuote({ text })}
          />
        </Show>
        <RoamSessionRequests
          roam={props.roam as unknown as RoamConnection<RoamInboxOps>}
          session={props.session}
        />
      </Show>
    </ConversationPane>
  )
}
