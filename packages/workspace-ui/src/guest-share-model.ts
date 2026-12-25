// Guest links for one conversation (adea#409), as the owner's window drives them. The window picks
// the messages, seals them with a key it makes and keeps, and sends the relay ciphertext only. The
// key lives on this device alone, so suggestions a guest leaves open here and nowhere else.
import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import {
  type ApiGuestFeedback,
  type ApiGuestShare,
  GUEST_SNAPSHOT_MAX_MESSAGES,
  GUEST_SNAPSHOT_MAX_SEALED,
  GUEST_SNAPSHOT_MAX_TEXT,
  type GuestShareLifetime,
  type GuestSnapshot,
  guestLinkOriginFrom,
  guestLinkUrl,
  newGuestShareSecret,
  openGuestText,
  sealGuestText,
} from '@adea-ai/api-client/guest-shares'
import type { AgentSummary, OpenedMessage } from '@adea-ai/types'

import { createRetainedCommands } from './retained-command'

type Relay = Pick<AgentHqApiClient, 'relayJson'>

/** A message the owner can choose to show: only ones this window can read, with text. */
export type ShareableMessage = Readonly<{
  id: string
  author: string
  role: 'person' | 'agent'
  text: string
  at: string
}>

/** The latest messages with readable text, oldest first, labelled the way a guest will see them. */
export function shareableMessages(
  messages: readonly OpenedMessage[],
  agents: ReadonlyMap<string, AgentSummary>,
  currentUserId: string | undefined,
  sharedBy: string
): ShareableMessage[] {
  const shown = messages.flatMap((message): ShareableMessage[] => {
    const text = message.deleted ? '' : (message.bodyText ?? '').trim()
    if (!text || message.sender.kind === 'system') return []
    const sender = message.sender
    const agent = sender.kind === 'agent'
    const author =
      sender.kind === 'agent'
        ? (agents.get(sender.agentId)?.name ?? 'Agent')
        : sender.userId === currentUserId
          ? sharedBy
          : 'Teammate'
    return [
      {
        id: message.id,
        author,
        role: agent ? 'agent' : 'person',
        text: text.slice(0, GUEST_SNAPSHOT_MAX_TEXT),
        at: message.createdAt,
      },
    ]
  })
  return shown.slice(-GUEST_SNAPSHOT_MAX_MESSAGES)
}

/** The snapshot the guest opens: display text only, no ids or workspace metadata. */
export function guestSnapshot(
  title: string,
  sharedBy: string,
  chosen: readonly ShareableMessage[]
): GuestSnapshot {
  return {
    v: 1,
    title: title.slice(0, 200),
    sharedBy: sharedBy.slice(0, 120),
    messages: chosen.map(({ author, role, text, at }) => ({
      author: author.slice(0, 120),
      role,
      text,
      at,
    })),
  }
}

const KEYS = 'adea.guest-share-keys.v1'

/**
 * A kept key, with the conversation and expiry of its share so pruning never needs another
 * conversation's list. A bare string is a key kept before those were recorded.
 */
type KeptKey = Readonly<{ key: string; channelId?: string; expiresAt?: string }>

function readKeys(storage: Storage | undefined): Record<string, KeptKey> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(KEYS) ?? '{}')
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).flatMap(([id, value]): [string, KeptKey][] => {
        if (typeof value === 'string') return [[id, { key: value }]]
        if (typeof value !== 'object' || value === null) return []
        const { key, channelId, expiresAt } = value as Record<string, unknown>
        if (typeof key !== 'string') return []
        return [
          [
            id,
            {
              key,
              ...(typeof channelId === 'string' ? { channelId } : {}),
              ...(typeof expiresAt === 'string' ? { expiresAt } : {}),
            },
          ],
        ]
      })
    )
  } catch {
    return {}
  }
}

/** The sealing keys this device kept, by share. Only live shares keep theirs. */
export function guestShareKeys(storage: Storage | undefined = globalThis.localStorage) {
  const write = (keys: Record<string, KeptKey>) => storage?.setItem(KEYS, JSON.stringify(keys))
  return {
    get: (shareId: string): string | undefined => readKeys(storage)[shareId]?.key,
    set(shareId: string, key: string, share: Readonly<{ channelId: string; expiresAt: string }>) {
      write({ ...readKeys(storage), [shareId]: { key, ...share } })
    },
    /**
     * Drops the keys of shares that ended: any share past its expiry, and, of this conversation's
     * shares, the ones its list shows revoked or gone. Another conversation's live keys stay.
     */
    prune(channelId: string, listed: readonly ApiGuestShare[], now = Date.now()) {
      const live = new Set(
        listed.filter((share) => isLiveGuestShare(share, now)).map(({ id }) => id)
      )
      const shown = new Set(listed.map(({ id }) => id))
      const kept = Object.entries(readKeys(storage)).filter(([id, entry]) => {
        if (entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= now) return false
        // A key kept before its conversation was recorded is judged by the one list it appears in.
        if (entry.channelId === undefined) return !shown.has(id) || live.has(id)
        return entry.channelId !== channelId || live.has(id)
      })
      write(Object.fromEntries(kept))
    },
  }
}

const sharesPath = (workspaceId: string, channelId: string) =>
  `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/guest-shares`

/** The owner's shares of a conversation; `off` when this ADEA has guest links turned off. */
export async function listGuestShares(
  client: Relay,
  workspaceId: string,
  channelId: string
): Promise<readonly ApiGuestShare[] | 'off'> {
  try {
    const { shares } = await client.relayJson<{ shares: ApiGuestShare[] }>(
      sharesPath(workspaceId, channelId),
      { method: 'GET' }
    )
    return shares
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 404) return 'off'
    throw error
  }
}

/** Why a link could not be made, when the reason is the owner's to act on. */
export type GuestShareRefusal =
  | 'too_large'
  | 'too_many_here'
  | 'too_many_live'
  | 'too_many_recently'
  | 'account'
  | 'disabled'

export class GuestShareRefused extends Error {
  constructor(readonly reason: GuestShareRefusal) {
    super(`Guest share refused: ${reason}`)
    this.name = 'GuestShareRefused'
  }
}

type CreatedShare = Readonly<{ share: ApiGuestShare; token: string; linkOrigin?: unknown }>

/**
 * One request for a link: its key, the snapshot sealed under it and the request's own key. The same
 * three go out again when the answer was lost, so the relay answers the link it made; `sent` says
 * that they went out before.
 */
type ShareCommand = { key: string; requestKey: string; sealed?: string; sent?: true }
const newShareCommand = (): ShareCommand => ({
  key: newGuestShareSecret(),
  requestKey: newGuestShareSecret(),
})
const retainedShare = createRetainedCommands(newShareCommand)

/**
 * Seals the snapshot, creates the share and answers the link: shown once, never stored. A snapshot
 * that seals past the relay's bound is refused here, before anything is sent.
 */
export async function createGuestShare(
  client: Relay,
  input: Readonly<{
    workspaceId: string
    channelId: string
    origin: string
    snapshot: GuestSnapshot
    lifetime: GuestShareLifetime
    allowFeedback: boolean
    keys?: ReturnType<typeof guestShareKeys>
  }>
): Promise<Readonly<{ share: ApiGuestShare; link: string }>> {
  const path = sharesPath(input.workspaceId, input.channelId)
  const send = async (command: ShareCommand) => {
    command.sealed ??= await sealGuestText(command.key, 'snapshot', JSON.stringify(input.snapshot))
    if (command.sealed.length > GUEST_SNAPSHOT_MAX_SEALED) throw new GuestShareRefused('too_large')
    command.sent = true
    const created = await client.relayJson<CreatedShare>(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': command.requestKey },
      body: JSON.stringify({
        sealed: command.sealed,
        lifetime: input.lifetime,
        allowFeedback: input.allowFeedback,
      }),
    })
    return { created, key: command.key }
  }
  let made: Readonly<{ created: CreatedShare; key: string }>
  try {
    made = await retainedShare(
      path,
      [input.snapshot, input.lifetime, input.allowFeedback],
      async (command) => {
        const again = command.sent === true
        const first = await send(command)
        // The one made before was revoked or ran out since, so this asks for a new one.
        return again && !isLiveGuestShare(first.created.share, Date.now())
          ? send(newShareCommand())
          : first
      }
    )
  } catch (error) {
    if (error instanceof ApiClientError) {
      if (error.status === 409)
        throw new GuestShareRefused(
          error.code === 'guest_share_live_limit' ? 'too_many_live' : 'too_many_here'
        )
      if (error.status === 429) throw new GuestShareRefused('too_many_recently')
      if (error.status === 403 && error.code === 'guest_share_account_required')
        throw new GuestShareRefused('account')
      if (error.status === 403 && error.code === 'guest_shares_disabled')
        throw new GuestShareRefused('disabled')
    }
    throw error
  }
  const { created, key } = made
  const { share, token } = created
  ;(input.keys ?? guestShareKeys()).set(share.id, key, {
    channelId: input.channelId,
    expiresAt: share.expiresAt,
  })
  // The relay names its cookieless guest origin when it has one (#409 F4), and only one under this
  // app's own domain is taken; otherwise the link opens on the web origin this window was given.
  const origin = guestLinkOriginFrom(created.linkOrigin, input.origin) ?? input.origin
  return { share, link: guestLinkUrl(origin, { shareId: share.id, token, key }) }
}

export async function revokeGuestShare(
  client: Relay,
  workspaceId: string,
  shareId: string
): Promise<ApiGuestShare> {
  const { share } = await client.relayJson<{ share: ApiGuestShare }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/guest-shares/${encodeURIComponent(shareId)}`,
    { method: 'DELETE' }
  )
  return share
}

/** A suggestion opened with this device's key; `text` is absent when the key is not here. */
export type GuestSuggestion = Readonly<{ id: string; createdAt: string; text?: string }>

export async function readGuestSuggestions(
  client: Relay,
  workspaceId: string,
  shareId: string,
  key: string | undefined
): Promise<GuestSuggestion[]> {
  const { feedback } = await client.relayJson<{ feedback: ApiGuestFeedback[] }>(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/guest-shares/${encodeURIComponent(shareId)}/feedback`,
    { method: 'GET' }
  )
  return Promise.all(
    feedback.map(async (item) => ({
      id: item.id,
      createdAt: item.createdAt,
      text: key
        ? await openGuestText(key, 'feedback', item.sealed).catch(() => undefined)
        : undefined,
    }))
  )
}

/** The line that heads a guest's suggestion in the owner's draft and in the message it becomes. */
export const GUEST_SUGGESTION_LABEL = 'Guest suggestion, from outside the workspace:'

/**
 * A guest's suggestion as the owner's draft carries it (threat model follow-up F3): quoted under
 * `GUEST_SUGGESTION_LABEL`, every line prefixed, so the sent message, the transcript and any agent
 * reading the turn can tell a guest wrote it. The relay never reads the text (it is sealed under the
 * link's key), so the mark is made here, in the owner's window, and travels inside the message.
 * Prefixing every line keeps a guest's own blank lines or markdown inside the quote.
 */
export function guestSuggestionDraft(text: string): string {
  const lines = text.replace(/\r\n?/gu, '\n').trim().split('\n')
  return [GUEST_SUGGESTION_LABEL, ...lines].map((line) => (line ? `> ${line}` : '>')).join('\n')
}

export async function decideGuestSuggestion(
  client: Relay,
  workspaceId: string,
  feedbackId: string,
  decision: 'used' | 'dismissed'
): Promise<void> {
  await client.relayJson(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/guest-feedback/${encodeURIComponent(feedbackId)}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision }),
    }
  )
}

/** Where a share stands, in words. */
export function guestShareState(share: ApiGuestShare, now = Date.now()): string {
  if (share.revokedAt) return 'Revoked'
  if (Date.parse(share.expiresAt) <= now) return 'Expired'
  if (!share.firstOpenedAt) return 'Not opened yet'
  return share.openCount === 1 ? 'Opened once' : `Opened ${String(share.openCount)} times`
}

export const isLiveGuestShare = (share: ApiGuestShare, now = Date.now()) =>
  !share.revokedAt && Date.parse(share.expiresAt) > now

/**
 * How often the owner's open list of links is read again while one of them is still live, so a
 * link the guest has just opened reads as opened without closing the dialog (adea#454).
 */
export const GUEST_SHARE_POLL_MS = 10_000

/** Whether the owner's list can still change on its own: a live link may be opened at any time. */
export const guestSharesMayChange = (
  shares: readonly ApiGuestShare[] | 'off' | 'failed' | undefined,
  now = Date.now()
) => Array.isArray(shares) && shares.some((share) => isLiveGuestShare(share, now))

/**
 * A newer read of the list, keeping each row the owner already has where nothing about it changed,
 * so a row whose suggestions are open stays as it is when the list is read again.
 */
export function mergeGuestShares(
  previous: readonly ApiGuestShare[] | 'off' | 'failed' | undefined,
  next: readonly ApiGuestShare[]
): readonly ApiGuestShare[] {
  if (!Array.isArray(previous)) return next
  const kept = new Map(previous.map((share) => [share.id, share]))
  let changed = previous.length !== next.length
  const merged = next.map((share, index) => {
    const before = kept.get(share.id)
    const same = before !== undefined && JSON.stringify(before) === JSON.stringify(share)
    if (!same || previous[index] !== before) changed = true
    return same ? before : share
  })
  return changed ? merged : previous
}
