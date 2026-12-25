/** The account the server says is signed in, and which of its sign-ins this one is. */
export type SignedIn = Readonly<{ owner: string; sessionId: string }>

/** A session read on a connection that hardly works says nothing after this long. */
const SESSION_TIMEOUT_MS = 8_000

/**
 * Who the server says is signed in: an account, `null` for nobody, or `undefined` when it did not
 * say. The auth client answers "nobody" for a lost network too, which would close what is kept here
 * at the one moment it is needed.
 */
export async function readSignedIn(
  read: () => Promise<Response> = () =>
    fetch('/api/auth/get-session', {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
    })
): Promise<SignedIn | null | undefined> {
  try {
    const response = await read()
    if (!response.ok) return undefined
    const answer = (await response.json()) as {
      user?: { id?: unknown }
      session?: { id?: unknown }
    } | null
    if (answer === null) return null
    return typeof answer.user?.id === 'string'
      ? { owner: answer.user.id, sessionId: String(answer.session?.id ?? '') }
      : undefined
  } catch {
    return undefined
  }
}
