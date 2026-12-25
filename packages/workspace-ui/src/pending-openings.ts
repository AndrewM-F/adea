import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'
import { createSignal } from 'solid-js'
import { isWorkspaceLeadConversation } from './lead-conversation-model'
import type { LeadRequestedChoices } from './lead-model-request'
import type { ComposerSubmission } from './message-composer'
import { octyDefaultPayer } from './octy-payer'

/** The first message of a conversation started from New conversation. */
export type PendingOpening = Readonly<{
  channelId: string
  requestedChoices?: LeadRequestedChoices
  /** Sent from the keyboard: the conversation's message box takes over the focus. */
  fromKeyboard?: boolean
  submission: ComposerSubmission
}>

type Entry = Readonly<{ opening: PendingOpening; sent: boolean; returned?: boolean }>

/**
 * Opening messages kept by the workspace, outside any conversation view, until the server
 * acknowledges them. A conversation view can unmount mid-send (opening Agents or New conversation),
 * so the whole submission (text, attachments and idempotency key) lives here, keyed by
 * conversation: a retry after a lost answer reuses the same key wherever it is sent from.
 *
 * - `toSend(channelId)` offers an opening once, to the view that sends it.
 * - `taken` records that the send started; it is no longer offered.
 * - `retained(channelId)` is the sent but unacknowledged submission, for the composer's retry.
 * - `returned` records that its text went back to the person, who decides whether to send it again.
 * - `pending(channelId)` is true while it is on its way: messages written after it wait for that.
 * - `settle` forgets it once acknowledged; `clear` drops all (a workspace switch).
 */
export function createPendingOpenings() {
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
  return {
    start(opening: PendingOpening) {
      setOpenings((current) => new Map(current).set(opening.channelId, { opening, sent: false }))
    },
    toSend(channelId: string | undefined): PendingOpening | undefined {
      const entry = channelId ? openings().get(channelId) : undefined
      return entry && !entry.sent ? entry.opening : undefined
    },
    taken(channelId: string) {
      update(channelId, (next) => {
        const entry = next.get(channelId)
        if (entry) next.set(channelId, { ...entry, sent: true })
      })
    },
    retained(channelId: string | undefined): ComposerSubmission | undefined {
      const entry = channelId ? openings().get(channelId) : undefined
      return entry?.sent ? entry.opening.submission : undefined
    },
    /** The whole opening that `retained` belongs to, for a host that keeps it somewhere else. */
    unacknowledged(channelId: string): PendingOpening | undefined {
      const entry = openings().get(channelId)
      return entry?.sent ? entry.opening : undefined
    },
    returned(channelId: string) {
      update(channelId, (next) => next.set(channelId, { ...next.get(channelId)!, returned: true }))
    },
    pending(channelId: string): boolean {
      const entry = openings().get(channelId)
      return entry !== undefined && !entry.returned
    },
    settle(channelId: string) {
      update(channelId, (next) => next.delete(channelId))
    },
    clear() {
      setOpenings(new Map())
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
  if (created.leadTurn && current())
    void client.prepareLeadTurn(workspaceId, created.leadTurn.intentId).catch(() => undefined)
}
