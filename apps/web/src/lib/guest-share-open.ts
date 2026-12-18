// The guest's side of a guest link (adea#409). The link's fragment carries the share, its token and
// the sealing key; none of them reaches a server log. This browser binds itself to the share with a
// secret it keeps, so a link copied elsewhere opens nowhere else. The snapshot is opened here and
// shown as plain text only.
import {
  type GuestLink,
  type GuestSnapshot,
  GUEST_FEEDBACK_MAX_TEXT,
  isGuestShareSecret,
  newGuestShareSecret,
  openGuestText,
  parseGuestLinkHash,
  parseGuestSnapshot,
  sealGuestText,
} from '@adea-ai/api-client/guest-shares'

const PENDING = 'adea.guest-link.v1'
const BINDING = 'adea.guest-binding.v1.'

/** Takes the link from the fragment once, clears it from the address bar, keeps it for reloads. */
export function takeGuestLink(win: Window = window): GuestLink | undefined {
  const fragment =
    (win as { __ADEA_INITIAL_HASH__?: string }).__ADEA_INITIAL_HASH__ ?? win.location.hash
  const fromHash = parseGuestLinkHash(fragment)
  win.history.replaceState(null, '', win.location.pathname)
  try {
    if (fromHash) {
      win.sessionStorage.setItem(PENDING, fragment)
      return fromHash
    }
    return parseGuestLinkHash(win.sessionStorage.getItem(PENDING) ?? '')
  } catch {
    return fromHash
  }
}

/**
 * Forgets a link that answered 404 (#409 F4): the kept fragment and this browser's binding for it.
 * A refusal is final (revoked, expired, forged or another browser's), so nothing that could open
 * the share again stays in this origin's storage.
 */
export function forgetGuestLink(
  shareId: string,
  session: Storage = sessionStorage,
  local: Storage = localStorage
): void {
  try {
    session.removeItem(PENDING)
  } catch {
    // Storage that cannot be read holds nothing to forget.
  }
  try {
    local.removeItem(BINDING + shareId)
  } catch {
    // As above.
  }
}

/** This browser's binding secret for a share, if it opened the share before. */
export function keptGuestBinding(
  shareId: string,
  storage: Storage = localStorage
): string | undefined {
  const kept = storage.getItem(BINDING + shareId)
  return isGuestShareSecret(kept) ? kept : undefined
}

/**
 * This browser's binding secret for a share, made the first time the guest chooses to open it. It
 * is never made on load, so a link scanner that fetches the page binds nothing.
 */
export function guestBinding(shareId: string, storage: Storage = localStorage): string {
  const kept = storage.getItem(BINDING + shareId)
  if (isGuestShareSecret(kept)) return kept
  const made = newGuestShareSecret()
  storage.setItem(BINDING + shareId, made)
  return made
}

export type GuestOpened = Readonly<{
  snapshot: GuestSnapshot
  expiresAt: string
  allowFeedback: boolean
}>

/** `gone` covers every refusal alike: revoked, expired, forged, or bound to another browser. */
export type GuestOpenOutcome =
  | Readonly<{ status: 'open'; opened: GuestOpened }>
  | Readonly<{ status: 'gone' }>
  | Readonly<{ status: 'unreachable' }>

type Fetch = (input: string, init: RequestInit) => Promise<Response>

const post = (fetcher: Fetch, path: string, body: unknown) =>
  fetcher(path, {
    method: 'POST',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

/**
 * Opens the share in this browser. `recheck` is the open page asking again while it shows: the
 * relay neither binds nor counts it.
 */
export async function openGuestShare(
  link: GuestLink,
  binding: string,
  fetcher: Fetch = fetch,
  options: Readonly<{ recheck?: boolean }> = {}
): Promise<GuestOpenOutcome> {
  let response: Response
  try {
    response = await post(fetcher, '/api/guest-shares/open', {
      shareId: link.shareId,
      token: link.token,
      binding,
      ...(options.recheck ? { recheck: true } : {}),
    })
  } catch {
    return { status: 'unreachable' }
  }
  if (response.status === 404) return { status: 'gone' }
  if (!response.ok) return { status: 'unreachable' }
  try {
    const body = (await response.json()) as {
      sealed: string
      expiresAt: string
      allowFeedback: boolean
    }
    const snapshot = parseGuestSnapshot(
      JSON.parse(await openGuestText(link.key, 'snapshot', body.sealed))
    )
    if (!snapshot) return { status: 'gone' }
    return {
      status: 'open',
      opened: { snapshot, expiresAt: body.expiresAt, allowFeedback: body.allowFeedback === true },
    }
  } catch {
    // A key that does not open the snapshot means the link was changed.
    return { status: 'gone' }
  }
}

export type GuestSuggestOutcome = 'sent' | 'too_many' | 'gone' | 'unreachable'

export async function suggestToOwner(
  link: GuestLink,
  binding: string,
  text: string,
  fetcher: Fetch = fetch
): Promise<GuestSuggestOutcome> {
  const trimmed = text.trim().slice(0, GUEST_FEEDBACK_MAX_TEXT)
  if (!trimmed) return 'unreachable'
  try {
    const response = await post(fetcher, '/api/guest-shares/feedback', {
      shareId: link.shareId,
      token: link.token,
      binding,
      sealed: await sealGuestText(link.key, 'feedback', trimmed),
    })
    if (response.status === 202) return 'sent'
    if (response.status === 429) {
      // The share's waiting suggestions are full; anything else is this address asking too often.
      const body = (await response.json().catch(() => ({}))) as { code?: unknown }
      return body.code === 'guest_feedback_limit' ? 'too_many' : 'unreachable'
    }
    if (response.status === 404) return 'gone'
    return 'unreachable'
  } catch {
    return 'unreachable'
  }
}
