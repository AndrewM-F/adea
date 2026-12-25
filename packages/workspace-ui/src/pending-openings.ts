import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'
import { createSignal } from 'solid-js'
import { leadAttempts } from './composer-keep'
import { submissionIdentity } from './composer-submission-identity'
import { isWorkspaceLeadConversation } from './lead-conversation-model'
import type { LeadRequestedChoices } from './lead-model-request'
import type { ComposerSubmission } from './message-composer'
import { octyDefaultPayer } from './octy-payer'
import { leadRequestedChoicesKey } from './request-id'

/** The first message of a conversation started from New conversation. */
export type PendingOpening = Readonly<{
  channelId: string
  requestedChoices?: LeadRequestedChoices
  /** Sent from the keyboard: the conversation's message box takes over the focus. */
  fromKeyboard?: boolean
  submission: ComposerSubmission
}>

/**
 * Opening messages kept by the workspace, outside any conversation view, until the server
 * acknowledges them. A conversation view can unmount mid-send (opening Agents or New conversation),
 * so the whole submission (text, attachments and idempotency key) lives here, keyed by
 * conversation: a retry after a lost answer reuses the same key wherever it is sent from. `saved`
 * keeps each one until then, so closing the app before the answer does not lose the message.
 *
 * - `toSend(channelId)` offers an opening once, to the view that sends it.
 * - `taken` records that the send started; it is no longer offered.
 * - `retained(channelId)` is the sent but unacknowledged submission, for the composer's retry.
 * - `returned` records that a host gave its text back itself.
 * - `pending(channelId)` is true while it is on its way: messages written after it wait for that.
 * - `settle` forgets it once acknowledged.
 * - `failed` says its send did not go through, `clear` stops offering the ones never sent (a
 *   workspace switch), and `restore` brings back what an earlier launch left unacknowledged. The
 *   text of each goes back into its conversation's composer through `giveBack`, which answers
 *   whether it did; a conversation with other text in it gets it once that text is gone.
 * - `emptied` says the person's text in a conversation is gone: sent, or deleted.
 */
export function createPendingOpenings(
  options: Readonly<{
    giveBack?: (opening: PendingOpening) => boolean
    saved?: Readonly<{
      read(): readonly PendingOpening[]
      write(channelId: string, opening: PendingOpening | undefined): void
    }>
  }> = {}
) {
  type Entry = Readonly<{ opening: PendingOpening; state: 'waiting' | 'sent' | 'failed' | 'back' }>
  const { giveBack, saved } = options
  const [openings, setOpenings] = createSignal<ReadonlyMap<string, Entry>>(new Map())
  // A conversation without an opening is left alone: writing an equal map would make every view
  // that reads it offer its message again.
  const update = (channelId: string, change: (next: Map<string, Entry>) => void) =>
    setOpenings((current) => {
      if (!current.has(channelId)) return current
      const next = new Map(current)
      change(next)
      return next
    })
  const put = (opening: PendingOpening, state: Entry['state']) =>
    setOpenings((current) => new Map(current).set(opening.channelId, { opening, state }))
  /** As last written: a read outside a flush would miss this tick's writes. */
  const latest = () => {
    let entries: ReadonlyMap<string, Entry> = new Map()
    setOpenings((current) => (entries = current))
    return entries
  }
  const settle = (channelId: string) => {
    update(channelId, (next) => next.delete(channelId))
    saved?.write(channelId, undefined)
  }
  const back = (opening: PendingOpening) => {
    const state = giveBack?.(opening) === false ? 'failed' : 'back'
    put(opening, state)
  }
  return {
    start(opening: PendingOpening) {
      put(opening, 'waiting')
      saved?.write(opening.channelId, opening)
    },
    toSend(channelId: string | undefined): PendingOpening | undefined {
      const entry = channelId ? openings().get(channelId) : undefined
      return entry?.state === 'waiting' ? entry.opening : undefined
    },
    taken(channelId: string) {
      update(channelId, (next) => {
        const entry = next.get(channelId)
        if (entry) next.set(channelId, { ...entry, state: 'sent' })
      })
    },
    retained(channelId: string | undefined): ComposerSubmission | undefined {
      const entry = channelId ? openings().get(channelId) : undefined
      return entry && entry.state !== 'waiting' ? entry.opening.submission : undefined
    },
    /** The whole opening that `retained` belongs to, for a host that keeps it somewhere else. */
    unacknowledged(channelId: string): PendingOpening | undefined {
      const entry = openings().get(channelId)
      return entry && entry.state !== 'waiting' ? entry.opening : undefined
    },
    returned(channelId: string) {
      update(channelId, (next) => next.set(channelId, { ...next.get(channelId)!, state: 'back' }))
    },
    pending(channelId: string): boolean {
      const state = openings().get(channelId)?.state
      return state === 'waiting' || state === 'sent'
    },
    settle,
    failed(channelId: string) {
      const entry = latest().get(channelId)
      if (entry) back(entry.opening)
    },
    clear() {
      for (const { opening, state } of latest().values()) if (state === 'waiting') back(opening)
    },
    restore() {
      saved?.read().forEach(back)
    },
    emptied(channelId: string) {
      const entry = latest().get(channelId)
      if (entry?.state === 'back') settle(channelId)
      else if (entry?.state === 'failed') back(entry.opening)
    },
  }
}

/**
 * The retry draft for a conversation whose opening send failed: its text, unless the person has
 * already written something there since, which is kept.
 */
export function openingRetryDraft(currentDraft: string, opening: ComposerSubmission) {
  return currentDraft.trim() ? undefined : opening.bodyText
}

/**
 * Sends the opening message of a direct conversation the person left before it existed, as its own
 * view would have (conversation-surface `submit`): a lead turn names its model and payer, and is
 * prepared but never started.
 */
export async function sendOpeningAway(
  input: Readonly<{
    agent: AgentSummary | undefined
    channel: ChannelSummary
    client: AgentHqApiClient
    /** Whether the workspace the message is for is still the open one. */
    current: () => boolean
    opening: PendingOpening
    post: (
      message: Parameters<AgentHqApiClient['createMessage']>[2]
    ) => ReturnType<AgentHqApiClient['createMessage']>
  }>
): Promise<void> {
  const { agent, channel, client, current, opening, post } = input
  const { submission } = opening
  const { workspaceId } = channel
  if (!isWorkspaceLeadConversation(channel, agent)) {
    await post(submission)
    return
  }
  const composed = opening.requestedChoices ?? {}
  // Its own view sends it again if this fails, and must ask for the same.
  leadAttempts.set(channel.id, submission.idempotencyKey, {
    choices: leadRequestedChoicesKey(composed),
    as: 'turn',
  })
  submissionIdentity.retain(
    {
      channelId: channel.id,
      ...submission,
      submissionContext: leadRequestedChoicesKey({
        payer: composed.payer ?? octyDefaultPayer(workspaceId),
      }),
    },
    submission.idempotencyKey
  )
  const picked =
    agent?.modelProfileId && !composed.lead
      ? await (
          await import('./agent-model-profile-choice')
        ).withAgentModelProfile(client, workspaceId, agent, composed)
      : composed
  const payer = picked.payer ?? octyDefaultPayer(workspaceId)
  const { createLeadModelRequestResolver } = await import('./lead-chat')
  const requestedModelSelections = await createLeadModelRequestResolver(client).resolve(
    workspaceId,
    submission.idempotencyKey,
    payer ? { ...picked, payer } : picked,
    current
  )
  if (!current()) throw new Error('The workspace changed before the message was sent.')
  const created = await post({
    ...submission,
    leadTurn: true,
    ...(requestedModelSelections ? { requestedModelSelections } : {}),
    ...(payer ? { requestedPayer: { fundingSource: payer } } : {}),
  })
  leadAttempts.settle(channel.id, submission.idempotencyKey)
  submissionIdentity.reset(channel.id, submission.idempotencyKey)
  if (created.leadTurn && current())
    void client.prepareLeadTurn(workspaceId, created.leadTurn.intentId).catch(() => undefined)
}
