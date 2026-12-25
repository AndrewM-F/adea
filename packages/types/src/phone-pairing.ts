// The link a machine shows, as a QR code, to pair a phone (adea#429). It holds nothing secret and
// grants nothing: it names a workspace, that workspace's public code, and when the machine stops
// showing it. The phone still makes its own key, asks for approval, and is approved by a person on
// a machine that compares the phone's code. What the link adds is that the phone knows the
// workspace's code before it asks, so it trusts only the workspace on the screen it scanned and the
// person has one code to compare instead of two.
//
// The values are in the fragment, which a browser never sends to a server or a proxy.

export const PHONE_PAIRING_PATH = '/machines/pair'
/** How long a shown link is good for. The machine draws a new one after it. */
export const PHONE_PAIRING_TTL_MS = 10 * 60_000
/** A phone's clock may be this far off the machine's. */
const CLOCK_SKEW_MS = 2 * 60_000

export type PhonePairing = Readonly<{
  workspaceId: string
  /** The workspace's code: its genesis machine's key fingerprint, `XXXX-XXXX-XXXX-XXXX`. */
  workspaceCode: string
  /** Milliseconds since the epoch. */
  expiresAt: number
}>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CODE_CHARACTERS = /^[0-9A-HJKMNP-TV-Z]{16}$/

/**
 * A typed or scanned workspace code in its canonical form, or undefined when it is not one. Codes
 * are Crockford base32, so a typed O, I or L is the digit it looks like.
 */
export function workspaceCode(text: string): string | undefined {
  const characters = text
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replaceAll('O', '0')
    .replace(/[IL]/g, '1')
  return CODE_CHARACTERS.test(characters) ? characters.match(/.{4}/g)!.join('-') : undefined
}

/** The link for a QR code, on the Octy site the account uses. */
export function phonePairingLink(origin: string, pairing: PhonePairing): string {
  const values = new URLSearchParams({
    v: '1',
    w: pairing.workspaceId,
    c: pairing.workspaceCode,
    e: String(Math.floor(pairing.expiresAt / 1000)),
  })
  return `${new URL(PHONE_PAIRING_PATH, origin).toString()}#${values.toString()}`
}

export type PhonePairingRead =
  | Readonly<{ state: 'ok'; pairing: PhonePairing }>
  | Readonly<{ state: 'expired' }>
  | Readonly<{ state: 'invalid' }>

/**
 * Reads a scanned link or a page's own address, strictly: only this site's pairing path, exactly
 * the four values, and not past its time.
 */
export function readPhonePairingLink(
  link: string,
  origin: string,
  now = Date.now()
): PhonePairingRead {
  const invalid = { state: 'invalid' } as const
  let url: URL
  try {
    url = new URL(link)
  } catch {
    return invalid
  }
  if (url.origin !== origin || url.pathname !== PHONE_PAIRING_PATH || url.search) return invalid
  const values = new URLSearchParams(url.hash.slice(1))
  const keys = [...values.keys()]
  if (keys.length !== 4 || new Set(keys).size !== 4 || values.get('v') !== '1') return invalid
  const workspaceId = values.get('w') ?? ''
  const code = values.get('c') ?? ''
  const expires = values.get('e') ?? ''
  if (!UUID.test(workspaceId) || workspaceCode(code) !== code || !/^\d{10}$/.test(expires))
    return invalid
  const expiresAt = Number(expires) * 1000
  // A link that claims to live longer than any machine makes one was not made by a machine.
  if (expiresAt > now + PHONE_PAIRING_TTL_MS + CLOCK_SKEW_MS) return invalid
  if (expiresAt + CLOCK_SKEW_MS < now) return { state: 'expired' }
  return { state: 'ok', pairing: { workspaceId, workspaceCode: code, expiresAt } }
}
