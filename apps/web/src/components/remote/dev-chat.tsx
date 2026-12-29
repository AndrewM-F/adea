// A remote Dev session as a conversation (adea#407): the machine's stored transcript, drawn by the
// same component the desktop uses, and a composer over the session's own follow-up queue. The
// queue lives on the machine; a message it could not confirm is said so and never sent again here.
import { createMemo, createSignal, createUniqueId, For, onCleanup, onSettled, Show } from 'solid-js'
import { ArrowUp, X } from '@lucide/solid'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast, dismissNotice } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { keepFocus } from '@adea-ai/workspace-ui/roam/keep-place'
import { FOLLOW_UP_TEXT_MAX_BYTES } from '@adea-ai/types/dev-runtime-follow-ups'
import type { FollowUpQueueSnapshot } from '@adea-ai/types/dev-runtime-follow-ups'
import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

import {
  answerRemoteApproval,
  answerRemoteQuestion,
  deliverRemoteFollowUp,
  queueRemoteFollowUp,
  readRemoteFollowUps,
  remoteApprovalOf,
  removeRemoteFollowUp,
  type RemoteDevMachine,
  type RemoteDevSession,
} from '../../lib/remote-dev'
import {
  catchUpRemoteEvents,
  mergeRemoteEvents,
  readRemoteHistory,
} from '../../lib/remote-dev-review'
import { refreshWhileVisible } from '../../lib/remote-dev-watch'
import lazyComponent from '../lazy-component'
import { refusalText } from './dev-session-status'

const Transcript = lazyComponent(
  async () => (await import('@adea-ai/dev-view/chat')).ChatTranscript,
  {
    loading: () => (
      <div class="px-4 py-6">
        <LoadingSkeleton label="Loading the conversation" shape="chat" count={2} />
      </div>
    ),
  }
)

const CHAT_REFRESH_MS = 5_000

type Machine = Pick<RemoteDevMachine, 'machineId' | 'name'>

export function DevChat(props: {
  workspaceId: string
  machine: Machine
  session: RemoteDevSession
  canControl: boolean
  /** The message being written; the page keeps it while this view is closed. */
  draft: string
  onDraft: (text: string) => void
  onOpenTerminal: () => void
  /** An approval or a question was answered here, or found answered elsewhere. */
  onAnswered: () => void
}) {
  const [events, setEvents] = createSignal<readonly RuntimeEvent[]>()
  const [older, setOlder] = createSignal<string>()
  const [failed, setFailed] = createSignal<string>()
  const [loadingOlder, setLoadingOlder] = createSignal(false)
  const [olderFailed, setOlderFailed] = createSignal(false)
  let alive = true
  let reading = false
  onCleanup(() => (alive = false))
  const read = async () => {
    if (reading || loadingOlder()) return
    reading = true
    try {
      const next = await catchUpRemoteEvents(events() ?? [], (cursor, limit) => {
        // A page already on its way can arrive after Chat closes. Do not start another one.
        if (!alive) throw new DOMException('Chat closed', 'AbortError')
        return readRemoteHistory(props.workspaceId, props.machine, props.session, cursor, limit)
      })
      if (!alive) return
      // Older pages may have arrived meanwhile.
      setEvents((current) =>
        next.restarted || !current ? next.events : mergeRemoteEvents(current, next.events)
      )
      if (next.restarted) setOlder(next.restarted.older)
      setFailed(undefined)
    } catch (error) {
      if (alive) setFailed(refusalText(error, 'The conversation could not be read.'))
    } finally {
      reading = false
    }
  }
  onSettled(() => void read())
  refreshWhileVisible(
    () => void read(),
    () => reading,
    CHAT_REFRESH_MS
  )
  /** The machine decides an answer; what it refuses is said under the request it was for. */
  const answer = async (send: () => Promise<void>) => {
    try {
      await send()
    } catch (error) {
      throw new Error(refusalText(error, 'The answer was not taken.'), { cause: error })
    } finally {
      props.onAnswered()
      void read()
    }
  }
  const loadOlder = async () => {
    const cursor = older()
    if (!cursor || loadingOlder()) return
    setLoadingOlder(true)
    setOlderFailed(false)
    try {
      const page = await readRemoteHistory(props.workspaceId, props.machine, props.session, cursor)
      if (!alive || older() !== cursor) return
      setEvents((current) => mergeRemoteEvents(page.items, current ?? []))
      setOlder(page.nextCursor)
    } catch {
      if (alive) setOlderFailed(true)
    } finally {
      if (alive) setLoadingOlder(false)
    }
  }
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <Show
        when={events()}
        fallback={
          <div class="min-h-0 flex-1 p-4">
            <Show
              when={failed()}
              fallback={
                <LoadingSkeleton
                  label="Loading the conversation"
                  shape="chat"
                  count={2}
                  class="my-2"
                />
              }
            >
              {(why) => (
                <EmptyState
                  announceAs="alert"
                  title="No conversation to show"
                  detail={why()}
                  actionLabel="Open the terminal"
                  action={() => props.onOpenTerminal()}
                />
              )}
            </Show>
          </div>
        }
      >
        {(list) => (
          <Show
            when={list().length > 0}
            fallback={
              <div class="min-h-0 flex-1 p-4">
                <EmptyState
                  title="No conversation yet"
                  detail="This session’s program has not recorded one. Its terminal shows what it does."
                  actionLabel="Open the terminal"
                  action={() => props.onOpenTerminal()}
                />
              </div>
            }
          >
            <div class="flex min-h-0 flex-1 flex-col">
              <Transcript
                events={list()}
                resetKey={`${props.session.id}:${props.session.generation}`}
                running={props.session.working}
                awaitingApproval={props.session.need === 'permission'}
                hasOlder={older() !== undefined}
                loadingOlder={loadingOlder()}
                historyFailed={olderFailed()}
                onLoadOlder={loadOlder}
                onResolveApproval={
                  props.canControl
                    ? (event, decision) =>
                        answer(async () => {
                          const approval = remoteApprovalOf(event)
                          if (!approval) throw new Error('This approval takes no answer.')
                          await answerRemoteApproval(
                            props.workspaceId,
                            props.machine,
                            props.session,
                            approval,
                            decision
                          )
                        })
                    : undefined
                }
                onAnswerQuestion={
                  props.canControl
                    ? (requestId, answers, _question, event) =>
                        answer(() =>
                          answerRemoteQuestion(
                            props.workspaceId,
                            props.machine,
                            event,
                            requestId,
                            answers
                          )
                        )
                    : undefined
                }
              />
            </div>
          </Show>
        )}
      </Show>
      <Show when={props.canControl}>
        <Composer
          workspaceId={props.workspaceId}
          machine={props.machine}
          session={props.session}
          draft={props.draft}
          onDraft={props.onDraft}
          onSent={() => void read()}
          onOpenTerminal={props.onOpenTerminal}
        />
      </Show>
    </div>
  )
}

const encoder = new TextEncoder()

/** The session's follow-up queue as a composer: what waits, and the next message. */
function Composer(props: {
  workspaceId: string
  machine: Machine
  session: RemoteDevSession
  draft: string
  onDraft: (text: string) => void
  onSent: () => void
  onOpenTerminal: () => void
}) {
  const [queue, setQueue] = createSignal<FollowUpQueueSnapshot>()
  const [unavailable, setUnavailable] = createSignal<string>()
  const text = () => props.draft
  const [busy, setBusy] = createSignal(false)
  const [notice, setNotice] = createSignal<string>()
  createNoticeToast(notice, { key: 'remote-dev-follow-up-error' })
  let alive = true
  onCleanup(() => (alive = false))
  const read = async () => {
    try {
      const next = await readRemoteFollowUps(props.workspaceId, props.machine, props.session)
      if (!alive) return
      setQueue(next)
      setUnavailable(undefined)
    } catch (error) {
      if (alive && !queue()) setUnavailable(refusalText(error, 'Follow-ups cannot be read here.'))
    }
  }
  onSettled(() => void read())
  refreshWhileVisible(() => void read(), busy, CHAT_REFRESH_MS)
  const tooLongId = createUniqueId()
  const tooLong = () => encoder.encode(text()).byteLength > FOLLOW_UP_TEXT_MAX_BYTES
  const change = async (work: (version: number) => Promise<FollowUpQueueSnapshot>) => {
    const current = queue()
    if (busy() || !current) return undefined
    setBusy(true)
    setNotice(undefined)
    try {
      const next = await work(current.version)
      if (alive) setQueue(next)
      return next
    } catch (error) {
      if (alive) setNotice(refusalText(error, 'That did not reach the session.'))
      await read()
      return undefined
    } finally {
      if (alive) setBusy(false)
    }
  }
  const deliver = () =>
    change((version) =>
      deliverRemoteFollowUp(props.workspaceId, props.machine, props.session, version)
    )
  let field: HTMLElement | undefined
  const send = async () => {
    const written = text()
    const message = written.trim()
    if (!message || tooLong()) return
    // The button goes off with the empty field, and must not take the keyboard's place with it.
    const byKeyboard = document.activeElement?.matches(':focus-visible') === true
    const queued = await change((version) =>
      queueRemoteFollowUp(props.workspaceId, props.machine, props.session, version, message)
    )
    if (!queued) return
    // Words written since stay: they are the next message.
    if (text() === written) props.onDraft('')
    if (alive && byKeyboard) field?.focus()
    // The person pressed Send: the message goes now when the agent can take it, else it waits.
    if (queued.delivery === 'ready' && queued.items.length === 1) await deliver()
    props.onSent()
  }
  const waiting = createMemo(() => queue()?.items.filter((item) => item.state === 'queued') ?? [])
  const ambiguous = () =>
    queue()?.lastDelivery?.status === 'ambiguous' ||
    queue()?.items.some((item) => item.state === 'ambiguous')
  createNoticeToast(
    () =>
      ambiguous() &&
      `${props.machine.name} could not confirm the last message arrived. Check the session before you send it again.`,
    { key: 'remote-dev-follow-up-ambiguous', tone: 'warning', persistent: true }
  )
  onCleanup(() => dismissNotice('remote-dev-follow-up-ambiguous'))
  const takes = () => {
    const current = queue()
    return current && (current.delivery !== 'unavailable' || current.items.length > 0)
  }
  return (
    <div ref={keepFocus} class="border-border flex shrink-0 flex-col gap-2 border-t p-3">
      <Show
        when={takes()}
        fallback={
          <Show when={queue() || unavailable()}>
            <div class="flex items-center justify-between gap-2">
              <p class="text-muted-foreground min-w-0 truncate text-sm">
                This session takes messages in its terminal.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                touchTarget="comfortable"
                onClick={() => props.onOpenTerminal()}
              >
                Open
              </Button>
            </div>
          </Show>
        }
      >
        <Show when={waiting().length > 0}>
          <ul aria-label="Queued messages" class="flex flex-col gap-1">
            <For each={waiting()} keyed={(item) => item.id}>
              {(item) => (
                <li class="bg-muted flex items-center gap-2 rounded-md ps-3 text-sm">
                  <span class="min-w-0 flex-1 truncate">{item().text}</span>
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    touchTarget="comfortable"
                    aria-label={`Remove queued message: ${item().text.slice(0, 80)}`}
                    tooltip="Remove"
                    disabled={busy()}
                    onClick={() =>
                      void change((version) =>
                        removeRemoteFollowUp(
                          props.workspaceId,
                          props.machine,
                          props.session,
                          version,
                          item().id
                        )
                      )
                    }
                  >
                    <X aria-hidden="true" />
                  </ActionButton>
                </li>
              )}
            </For>
          </ul>
          <Show when={queue()?.delivery === 'ready'}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              touchTarget="comfortable"
              class="self-end"
              disabled={busy()}
              onClick={() => void deliver().then(() => props.onSent())}
            >
              Send next
            </Button>
          </Show>
        </Show>
        <form
          class="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void send()
          }}
        >
          <Textarea
            ref={(element) => {
              field = element
            }}
            name="remote-follow-up"
            aria-label="Message"
            class="max-h-40 min-h-0 flex-1"
            rows={1}
            value={text()}
            placeholder={queue()?.delivery === 'busy' ? 'Queue a message' : 'Message the agent'}
            aria-invalid={tooLong() ? 'true' : undefined}
            aria-describedby={tooLong() ? tooLongId : undefined}
            onInput={(event) => props.onDraft(event.currentTarget.value)}
          />
          <ActionButton
            type="submit"
            variant="default"
            size="icon-sm"
            touchTarget="comfortable"
            aria-label={queue()?.delivery === 'busy' ? 'Queue message' : 'Send message'}
            tooltip={queue()?.delivery === 'busy' ? 'Queue' : 'Send'}
            disabled={busy() || !text().trim() || tooLong()}
          >
            <ArrowUp aria-hidden="true" />
          </ActionButton>
        </form>
        <Show when={tooLong()}>
          <p id={tooLongId} role="status" class="text-destructive text-xs">
            That message is too long to send at once.
          </p>
        </Show>
      </Show>
    </div>
  )
}
