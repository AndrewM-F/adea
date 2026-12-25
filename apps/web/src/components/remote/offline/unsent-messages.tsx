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

import { offlineStore, outboxChanges } from '../../../lib/offline/current'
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

const isMessage = (message: UnsentMessage) => (entry: UnsentMessage) =>
  entry.submission.idempotencyKey === message.submission.idempotencyKey

/** Keeps a message that never got an answer, to go out later. False when it was refused or not kept. */
export async function keepUnsent(
  { workspaceId, channelId }: Conversation,
  typed: Submission,
  error: unknown
): Promise<boolean> {
  if (!isUnsent(error)) return false
  return queueUnsent(workspaceId, channelId, typed)
}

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
  /** The workspace's machine was asked for with the server there, so having none means none. */
  machineRead: () => boolean = () => true,
  opening: () => string | undefined = () => undefined
) {
  const { workspaceId, channelId } = conversation
  const [kept, setKept] = createSignal<readonly UnsentMessage[]>([])
  const waiting = createMemo(() =>
    kept().filter(({ submission }) => submission.idempotencyKey !== opening())
  )
  const [sending, setSending] = createSignal<UnsentMessage>()
  const [held, setHeld] = createSignal(false)

  /** Sent or taken back, though the store may still answer with them. */
  const gone = new Set<string>()

  const reload = async () => {
    const all = await offlineStore()
      .unsent()
      .catch(() => [])
    setKept(
      all.filter(
        (message) => message.channelId === channelId && !gone.has(message.submission.idempotencyKey)
      )
    )
  }
  // One can be kept for this conversation elsewhere too, such as its first when it was left at once.
  createEffect(outboxChanges, () => void reload())

  const drop = (id: string) =>
    void setKept((list) => list.filter(({ submission }) => submission.idempotencyKey !== id))

  async function remove(message: UnsentMessage) {
    const { idempotencyKey } = message.submission
    // Off the list at once: the one before it may arrive while the store takes this one off, and
    // whatever is first on the list then is sent.
    gone.add(idempotencyKey)
    drop(idempotencyKey)
    await offlineStore().dequeue(idempotencyKey)
    // One taken back while another is on its way leaves that one to finish.
    setSending((current) =>
      current?.submission.idempotencyKey === idempotencyKey ? undefined : current
    )
    await reload()
  }

  /** The keys given back to the composer: no longer to send, whatever was read before that. */
  const takenBack = new Set<string>()
  async function backToDraft(message: UnsentMessage) {
    const { artifactIds, bodyText, idempotencyKey } = message.submission
    if (takenBack.has(idempotencyKey)) return
    takenBack.add(idempotencyKey)
    const key = `${workspaceId}/${channelId}`
    const store = offlineStore()
    // The composer may not have its own kept text back yet.
    const before = await store.readDraft(key).catch(() => undefined)
    const draft = (workspaceStore.snapshot().drafts[channelId] ?? before)?.trim()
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

  /** Sends or gives back the next one, unless another tab did while this one still listed it. */
  let turn = 0
  async function goOn(next: UnsentMessage | undefined) {
    const current = ++turn
    if (!next) return
    const stored = await offlineStore()
      .unsent()
      .catch(() => [next])
    if (current !== turn) return
    if (takenBack.has(next.submission.idempotencyKey) || !stored.some(isMessage(next)))
      return drop(next.submission.idempotencyKey)
    const machineId = untrack(() => machineOf(workspaceId))
    const verdict = unsentVerdict(next, machineId, Date.now())
    // Opened without a network, the page does not know the machine yet: that is not another one.
    // `ready` turns once more when the workspace has connected again.
    if (verdict === 'machine-changed' && machineId === null && !untrack(machineRead)) return
    if (verdict === 'send') return void setSending(() => next)
    notifyInfo(
      verdict === 'expired' ? 'An old message was not sent' : 'Octy moved to another machine',
      { key: 'octy-unsent-returned', description: 'Your message is back in the composer.' }
    )
    await backToDraft(next)
  }

  /** Which machine Octy runs on was read: until then nobody can say that it moved. */
  const machineKnown = (message: UnsentMessage) =>
    message.machineId === null || machineSelection(workspaceId) !== undefined

  createEffect(
    () => {
      const next = ready() && !isOffline() && !held() && !sending() ? waiting()[0] : undefined
      return next && machineKnown(next) ? next : undefined
    },
    (next) => void goOn(next)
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
    /** The conversation's first message was taken, or given back to the composer. */
    openingSettled: (id: string) => {
      gone.add(id)
      drop(id)
      return offlineStore()
        .dequeue(id)
        .catch(() => undefined)
    },
    /** Those that wait. The one being sent shows in the conversation, too late to edit. */
    waiting: () => {
      const message = sending()
      return message ? waiting().filter((entry) => !isMessage(message)(entry)) : waiting()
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
      // Refused for good: the person sees why, and gets the text back. After the sign-in ended a draft
      // is no longer kept here, so the message waits for the same person to sign in again.
      if (
        error instanceof ApiClientError &&
        error.status < 500 &&
        error.status !== 401 &&
        error.status !== 429
      ) {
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
    keep: async (typed: Submission, error: unknown): Promise<boolean> => {
      if (!isUnsent(error)) return false
      // Sent again as it was, it waits again.
      takenBack.delete(typed.submission.idempotencyKey)
      gone.delete(typed.submission.idempotencyKey)
      return queue(typed)
    },
  }
}

/**
 * Keeps one conversation's draft in this browser, sealed, and brings it back on the next visit, with
 * its attachments and the key of a send whose answer was lost: sent again it is the same message.
 */
export function useKeptDraft(conversation: Conversation): void {
  const { workspaceId, channelId } = conversation
  const beside = besideDraft(channelId)
  // A draft already open in this window is newer than its kept copy.
  const open = workspaceStore.getState().drafts[channelId] !== undefined
  let restored = false
  const recordOf = (at: string) => `${workspaceId}/${at}`
  const keep = (at: string, restMs: number) => {
    const value = useWorkspaceState((state) => state.drafts[at])
    let resting: ReturnType<typeof setTimeout> | undefined
    let unsaved: string | undefined
    const save = () => {
      clearTimeout(resting)
      // Saved before the kept draft was read, what is typed now would replace it.
      if (!restored || unsaved === undefined) return
      void offlineStore()
        .saveDraft(recordOf(at), unsaved)
        .catch(() => undefined)
      unsaved = undefined
    }
    createEffect(value, (text) => {
      // Until the kept draft was read, an empty composer says nothing about it.
      if (text === undefined || (!restored && !text && unsaved === undefined)) return
      unsaved = text
      clearTimeout(resting)
      // Sent text goes at once: kept any longer it would come back and could be sent twice.
      if (text && restMs) resting = setTimeout(save, restMs)
      else save()
    })
    onCleanup(save)
    return {
      save,
      /** Puts `text` in the composer, and saves it if what is there was not saved yet. */
      restore: (text: string) => {
        if (unsaved !== undefined) unsaved = text
        workspaceStore.getState().setDraft(at, text)
      },
    }
  }
  const text = keep(channelId, DRAFT_REST_MS)
  const others = beside.map((at) => keep(at, 0))
  onSettled(() => {
    const reads = [channelId, ...beside].map((at) =>
      offlineStore()
        .readDraft(recordOf(at))
        .catch(() => undefined)
    )
    void Promise.all(reads).then(([kept, ...keptBeside]) => {
      restored = true
      if (kept && !open) {
        const { drafts } = workspaceStore.getState()
        beside.forEach((at, index) => {
          if (drafts[at] === undefined) others[index]!.restore(keptBeside[index] ?? '')
        })
        // Text typed while this was read joins what was left last time.
        const typed = drafts[channelId]?.trim()
        text.restore(typed ? `${kept}\n\n${typed}` : kept)
      }
      for (const { save } of [text, ...others]) save()
    })
  })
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
