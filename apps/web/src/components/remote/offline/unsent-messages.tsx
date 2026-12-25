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
import { besideDraft, changeAttachments } from '@adea-ai/workspace-ui/composer-keep'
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

/** Keeps a message that was not sent yet. False when it could not be kept. */
export const queueUnsent = (workspaceId: string, channelId: string, typed: Submission) =>
  offlineStore()
    .queue({
      ...typed,
      workspaceId,
      channelId,
      machineId: machineOf(workspaceId),
      queuedAt: Date.now(),
    })
    .catch(() => false)

/**
 * One conversation's messages written without a network (adea#432). Each keeps the key it was first
 * sent with, so one that arrived though its answer was lost is never posted twice. They go out in
 * order, one at a time, through the conversation's own composer path. One that is too old, or whose
 * workspace moved to another machine, comes back as a draft instead. `opening` is the key of the
 * conversation's first message while the page itself sends it: it is kept here only for a page that
 * ends before that is answered.
 */
export function useUnsentMessages(
  conversation: Conversation,
  ready: () => boolean,
  opening: () => string | undefined = () => undefined
) {
  const { workspaceId, channelId } = conversation
  const [kept, setKept] = createSignal<readonly UnsentMessage[]>([])
  const waiting = createMemo(() =>
    kept().filter(({ submission }) => submission.idempotencyKey !== opening())
  )
  const [sending, setSending] = createSignal<UnsentMessage>()
  const [held, setHeld] = createSignal(false)

  const reload = async () => {
    const all = await offlineStore()
      .unsent()
      .catch(() => [])
    setKept(all.filter((message) => message.channelId === channelId))
  }
  onSettled(() => void reload())

  const drop = (id: string) =>
    setKept((list) => list.filter(({ submission }) => submission.idempotencyKey !== id))

  async function remove(message: UnsentMessage) {
    const { idempotencyKey } = message.submission
    await offlineStore().dequeue(idempotencyKey)
    // Off the list in the same step that lets the next one go, or this one would go again.
    drop(idempotencyKey)
    setSending(undefined)
    await reload()
  }

  async function backToDraft(message: UnsentMessage) {
    const key = `${workspaceId}/${channelId}`
    const store = offlineStore()
    // The composer may not have its own kept text back yet.
    const before = await store.readDraft(key).catch(() => undefined)
    const draft = (workspaceStore.snapshot().drafts[channelId] ?? before)?.trim()
    const { bodyText, artifactIds } = message.submission
    const text = draft ? `${bodyText}\n\n${draft}` : bodyText
    workspaceStore.getState().setDraft(channelId, text)
    changeAttachments(channelId, (ids) => [...new Set([...artifactIds, ...ids])])
    // Kept as a draft before it leaves the unsent messages, or a page closed now would lose it.
    await store.saveDraft(key, text).catch(() => undefined)
    await remove(message)
  }

  async function queue(typed: Submission): Promise<boolean> {
    const taken = await queueUnsent(workspaceId, channelId, typed)
    if (taken) await reload()
    return taken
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
    /** The conversation's first message was taken, or given back to the composer. */
    openingSettled: (id: string) => {
      drop(id)
      return offlineStore()
        .dequeue(id)
        .catch(() => undefined)
    },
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

/**
 * Keeps one conversation's draft in this browser, sealed, and brings it back on the next visit, with
 * its attachments and the key of a send whose answer was lost: sent again it is the same message.
 */
export function useKeptDraft(conversation: Conversation): void {
  const { workspaceId, channelId } = conversation
  const beside = besideDraft(channelId)
  let restored = false
  const recordOf = (at: string) => `${workspaceId}/${at}`
  onSettled(() => {
    const reads = [channelId, ...beside].map((at) =>
      offlineStore()
        .readDraft(recordOf(at))
        .catch(() => undefined)
    )
    void Promise.all(reads).then(([text, ...others]) => {
      restored = true
      // An empty composer that was used says its text was sent.
      if (!text || workspaceStore.getState().drafts[channelId] !== undefined) return
      beside.forEach((at, index) => workspaceStore.getState().setDraft(at, others[index] ?? ''))
      workspaceStore.getState().setDraft(channelId, text)
    })
  })
  const keep = (at: string, restMs: number) => {
    const value = useWorkspaceState((state) => state.drafts[at])
    let resting: ReturnType<typeof setTimeout> | undefined
    let unsaved: string | undefined
    const save = () => {
      clearTimeout(resting)
      if (unsaved === undefined) return
      void offlineStore()
        .saveDraft(recordOf(at), unsaved)
        .catch(() => undefined)
      unsaved = undefined
    }
    createEffect(value, (text) => {
      // Until the kept draft was read, an empty composer says nothing about it.
      if (text === undefined || (!restored && !text)) return
      unsaved = text
      clearTimeout(resting)
      // Sent text goes at once: kept any longer it would come back and could be sent twice.
      if (text && restMs) resting = setTimeout(save, restMs)
      else save()
    })
    onCleanup(save)
  }
  keep(channelId, DRAFT_REST_MS)
  for (const at of beside) keep(at, 0)
}

/** What a Pi Roam chat keeps beside its text; a change of it means a message is on its way. */
const BESIDE_ROAM = 'roam-beside:'

/**
 * Keeps what was typed in Pi Roam chats on one machine, and the ids of messages that may have
 * arrived, in this browser. True once what was kept is back: the chat reads it as it opens.
 */
export function useKeptRoamDrafts(machine: Conversation, session: string): () => boolean {
  const record = `${machine.workspaceId}/${machine.channelId}`
  const [ready, setReady] = createSignal(false)
  const mine = (key: string) =>
    key.includes(`:${session}`) && /^roam(-beside:roam)?(-new)?:/.test(key)
  const drafts = useWorkspaceState((state) =>
    JSON.stringify(Object.entries(state.drafts).filter(([key, text]) => text && mine(key)))
  )
  let resting: ReturnType<typeof setTimeout> | undefined
  let unsaved: string | undefined
  let beside = ''
  const save = () => {
    clearTimeout(resting)
    if (unsaved === undefined) return
    void offlineStore()
      .saveDraft(record, unsaved)
      .catch(() => undefined)
    unsaved = undefined
  }
  onSettled(() => {
    void offlineStore()
      .readDraft(record)
      .catch(() => undefined)
      .then((kept) => {
        const { drafts: now, setDraft } = workspaceStore.getState()
        for (const [key, text] of kept ? (JSON.parse(kept) as [string, string][]) : [])
          if (now[key] === undefined) setDraft(key, text)
        setReady(true)
      })
  })
  createEffect(
    () => (ready() ? drafts() : undefined),
    (all) => {
      if (all === undefined) return
      const entries = JSON.parse(all) as [string, string][]
      const besideNow = JSON.stringify(entries.filter(([key]) => key.startsWith(BESIDE_ROAM)))
      const now = besideNow !== beside || entries.length === 0
      beside = besideNow
      unsaved = entries.length ? all : ''
      clearTimeout(resting)
      // At once for a message that goes or went: kept later it could be sent twice.
      if (now) save()
      else resting = setTimeout(save, DRAFT_REST_MS)
    }
  )
  onCleanup(save)
  return ready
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
                    aria-label={`Edit unsent message: ${message.submission.bodyText}`}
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
