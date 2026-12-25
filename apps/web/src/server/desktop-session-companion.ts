import type { AgentHqDatabase, DesktopSessionLookup, DesktopSessionWith } from '@adea-ai/db'
import type { UserPrincipalRef } from '@adea-ai/types'

import type { DesktopSessionRead } from './desktop-auth'

/**
 * A route's data read in the same statement as the request's desktop session (adea#292).
 *
 * `desktopSessionRead` goes to the principal resolver, which uses it in place of its own session
 * lookup; the credential parsing, the session service and the allowlist stay the resolver's. The data
 * is held for this one request only: the companion is made inside the route call and dropped with it,
 * and nothing is kept across requests.
 *
 * `for` gives the data only for the principal the resolver returned, and only when the session the
 * read found belongs to that principal. A cookie session, a refused session, a resolver that did not
 * call the read (a test double, say) or any mismatch gives undefined, and the route reads its data
 * separately exactly as before.
 */
export type DesktopSessionCompanion<T> = Readonly<{
  desktopSessionRead: DesktopSessionRead
  for: (principal: UserPrincipalRef) => T | undefined
}>

export function desktopSessionCompanion<T>(
  read: (
    database: AgentHqDatabase,
    lookup: DesktopSessionLookup,
    allowedEmails: readonly string[] | null
  ) => Promise<DesktopSessionWith<T>>
): DesktopSessionCompanion<T> {
  let held: Readonly<{ data: T; userId: string }> | undefined
  return Object.freeze({
    desktopSessionRead: async (database, lookup, allowedEmails) => {
      const { data, session } = await read(database, lookup, allowedEmails)
      held = session ? Object.freeze({ data, userId: session.userId }) : undefined
      return session
    },
    for: (principal: UserPrincipalRef) =>
      held && held.userId === principal.userId ? held.data : undefined,
  })
}
