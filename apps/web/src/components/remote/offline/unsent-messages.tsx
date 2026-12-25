import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'
import { ApiClientError } from '@adea-ai/api-client'
import { notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  ItemDescription,
  ItemGroup,
  ItemGroupEntry,
  ItemTitle,
} from '@adea-ai/ui/components/ui/item'
import { machineSelection } from '@adea-ai/workspace-ui/machine-selection'

import { offlineStore } from '../../../lib/offline/current'
import { isOffline } from '../../../lib/offline/status'
import { alreadyArrived, isUnsent } from '../../../lib/offline/unsent'
import { unsentVerdict, type Submission, type UnsentMessage } from '../../../lib/offline/store'

type Conversation = Readonly<{ workspaceId: string; channelId: string }>

/** How long typing rests before the draft is kept. */
const DRAFT_REST_MS = 500
/** After a send that failed while the server answered, the next try waits this long. */
const RETRY_MS = 30_000

const machineOf = (workspaceId: string) =>
  machineSelection(workspaceId)?.choice?.machine?.deviceId ?? null

/**
 * One conversation's messages written without a network (adea#432). Each keeps the key it was first
 * sent with, so one that arrived though its answer was lost is never posted twice. They go out in
 * order, one at a time, through the conversation's own composer path. One that is too old, or whose
 * workspace moved to another machine, comes back as a draft instead.
 */
export function useUnsentMessages(conversation: Conversation, ready: () => boolean) {
  const { workspaceId, channelId } = conversation
  const [waiting, setWaiting] = createSignal<readonly UnsentMessage[]>([])
  const [sending, setSending] = createSignal<UnsentMessage>()
  const [held, setHeld] = createSignal(false)

  const reload = async () => {
    const kept = await offlineStore()
      .unsent()
      .catch(() => [])
    setWaiting(kept.filter((message) => message.channelId === channelId))
  }
  onSettled(() => void reload())

  async function remove(message: UnsentMessage) {
    const { idempotencyKey } = message.submission
    await offlineStore().dequeue(idempotencyKey)
    // Off the list in the same step that lets the next one go, or this one would go again.
    setWaiting((kept) => kept.filter((entry) => entry.submission.idempotencyKey !== idempotencyKey))
    setSending(undefined)
    await reload()
  }

  async function backToDraft(message: UnsentMessage) {
    const draft = workspaceStore.getState().drafts[channelId]?.trim()
    const { bodyText } = message.submission
    workspaceStore.getState().setDraft(channelId, draft ? `${bodyText}\n\n${draft}` : bodyText)
    await remove(message)
  }

  async function queue(typed: Submission): Promise<boolean> {
    const kept = await offlineStore()
      .queue({
        ...typed,
        workspaceId,
        channelId,
        machineId: machineOf(workspaceId),
        queuedAt: Date.now(),
      })
      .catch(() => false)
    if (kept) await reload()
    return kept
  }

  createEffect(held, (holding) => {
    if (!holding) return
    const timer = setTimeout(() => setHeld(false), RETRY_MS)
    return () => clearTimeout(timer)
  })

  /** Which machine Octy runs on was read: until then nobody can say that it moved. */
  const machineKnown = (message: UnsentMessage) =>
    message.machineId === null || machineSelection(workspaceId) !== undefined

  createEffect(
    () => {
      const next = ready() && !isOffline() && !held() && !sending() ? waiting()[0] : undefined
      return next && machineKnown(next) ? next : undefined
    },
    (next) => {
      if (!next) return
      const verdict = unsentVerdict(
        next,
        untrack(() => machineOf(workspaceId)),
        Date.now()
      )
      if (verdict === 'send') return void setSending(() => next)
      notifyInfo(
        verdict === 'expired' ? 'An old message was not sent' : 'Octy moved to another machine',
        { key: 'octy-unsent-returned', description: 'Your message is back in the composer.' }
      )
      void backToDraft(next)
    }
  )

  // One object per message: the conversation sends again whenever it is handed another.
  const submission = createMemo(() => {
    const message = sending()
    return (
      message && {
        channelId,
        submission: message.submission,
        ...(message.requestedChoices ? { requestedChoices: message.requestedChoices } : {}),
      }
    )
  })

  return {
    waiting,
    backToDraft: (message: UnsentMessage) => void backToDraft(message),
    /** What the conversation sends now. */
    submission,
    settled: () => {
      const message = untrack(sending)
      if (message) void remove(message)
    },
    /** Answers true when the message is still in good hands, so nothing is said about it. */
    failed: (error: unknown): boolean => {
      const message = untrack(sending)
      if (!message) return false
      if (alreadyArrived(error)) {
        void remove(message)
        return true
      }
      // Refused for good: the person sees why, and gets the text back.
      if (error instanceof ApiClientError && error.status < 500 && error.status !== 429) {
        void backToDraft(message)
        return false
      }
      setHeld(true)
      setSending(undefined)
      return true
    },
    /** Keeps a message typed while others wait, so it never arrives before them. */
    hold: async (typed: Submission): Promise<boolean> =>
      untrack(waiting).length > 0 && (await queue(typed)),
    /** Keeps a typed message that could not be sent. */
    keep: async (typed: Submission, error: unknown): Promise<boolean> =>
      isUnsent(error) && (await queue(typed)),
  }
}

/** Keeps one conversation's draft in this browser, sealed, and brings it back on the next visit. */
export function useKeptDraft(conversation: Conversation): void {
  const key = `${conversation.workspaceId}/${conversation.channelId}`
  const draft = useWorkspaceState((state) => state.drafts[conversation.channelId])
  let restored = false
  let resting: ReturnType<typeof setTimeout> | undefined
  let unsaved: string | undefined
  const save = () => {
    clearTimeout(resting)
    if (unsaved === undefined) return
    void offlineStore()
      .saveDraft(key, unsaved)
      .catch(() => undefined)
    unsaved = undefined
  }
  onSettled(() => {
    void offlineStore()
      .readDraft(key)
      .catch(() => undefined)
      .then((kept) => {
        restored = true
        // An empty composer that was used says its text was sent.
        if (kept && workspaceStore.getState().drafts[conversation.channelId] === undefined)
          workspaceStore.getState().setDraft(conversation.channelId, kept)
      })
  })
  createEffect(draft, (text) => {
    // Until the kept draft was read, an empty composer says nothing about it.
    if (text === undefined || (!restored && !text)) return
    unsaved = text
    clearTimeout(resting)
    // Sent text goes at once: kept any longer it would come back and could be sent twice.
    if (text) resting = setTimeout(save, DRAFT_REST_MS)
    else save()
  })
  onCleanup(save)
}

/** The messages that wait, above the composer. */
export function UnsentMessages(props: {
  messages: readonly UnsentMessage[]
  onEdit: (message: UnsentMessage) => void
}) {
  return (
    <Show when={props.messages.length > 0}>
      <div class="px-4 pb-2">
        <ItemGroup listLabel="Waiting to send">
          <For each={props.messages}>
            {(message) => (
              <ItemGroupEntry
                variant="outline"
                trailing={
                  <Button
                    variant="outline"
                    size="sm"
                    touchTarget="comfortable"
                    onClick={() => props.onEdit(message)}
                  >
                    Edit
                  </Button>
                }
              >
                <ItemTitle>{message.submission.bodyText}</ItemTitle>
                <ItemDescription>
                  {isOffline() ? "Sends when you're back online" : 'Waiting to send'}
                </ItemDescription>
              </ItemGroupEntry>
            )}
          </For>
        </ItemGroup>
      </div>
    </Show>
  )
}
