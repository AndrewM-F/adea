// Guest links for one conversation (adea#409), as the owner's window drives them. The window picks
// the messages, seals them with a key it makes and keeps, and sends the relay ciphertext only. The
// key lives on this device alone, so suggestions a guest leaves open here and nowhere else.
import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import {
  type ApiGuestFeedback,
  type ApiGuestShare,
  GUEST_SNAPSHOT_MAX_MESSAGES,
  GUEST_SNAPSHOT_MAX_TEXT,
  type GuestShareLifetime,
  type GuestSnapshot,
  guestLinkUrl,
  newGuestShareSecret,
  openGuestText,
  sealGuestText,
} from '@adea-ai/api-client/guest-shares'
import type { AgentSummary, OpenedMessage } from '@adea-ai/types'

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

function readKeys(storage: Storage | undefined): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(KEYS) ?? '{}')
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => {
        return typeof entry[1] === 'string'
      })
    )
  } catch {
    return {}
  }
}

/** The sealing keys this device kept, by share. Only live shares keep theirs. */
export function guestShareKeys(storage: Storage | undefined = globalThis.localStorage) {
  return {
    get: (shareId: string): string | undefined => readKeys(storage)[shareId],
    set(shareId: string, key: string) {
      storage?.setItem(KEYS, JSON.stringify({ ...readKeys(storage), [shareId]: key }))
    },
    keepOnly(shareIds: readonly string[]) {
      const kept = Object.entries(readKeys(storage)).filter(([id]) => shareIds.includes(id))
      storage?.setItem(KEYS, JSON.stringify(Object.fromEntries(kept)))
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

/** Seals the snapshot, creates the share and answers the link: shown once, never stored. */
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
  const key = newGuestShareSecret()
  const sealed = await sealGuestText(key, 'snapshot', JSON.stringify(input.snapshot))
  const { share, token } = await client.relayJson<{ share: ApiGuestShare; token: string }>(
    sharesPath(input.workspaceId, input.channelId),
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sealed,
        lifetime: input.lifetime,
        allowFeedback: input.allowFeedback,
      }),
    }
  )
  ;(input.keys ?? guestShareKeys()).set(share.id, key)
  return { share, link: guestLinkUrl(input.origin, { shareId: share.id, token, key }) }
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
