export interface EntryAccessOptions {
  readonly configured: boolean
  readonly resolveEmail: () => Promise<string | null | undefined>
  readonly isAllowed: (email: string) => boolean
}

/**
 * No framework, cookies, or environment access here. Keep the existing entry
 * policy identical for the Next page and the staged Start gateway.
 */
export async function evaluateEntryAccess({
  configured,
  resolveEmail,
  isAllowed,
}: EntryAccessOptions): Promise<'allowed' | 'sign-in' | 'denied'> {
  if (!configured) return 'allowed'
  let email: string | null | undefined
  try {
    email = await resolveEmail()
  } catch {
    return 'sign-in'
  }
  return entryAccessResult(email, isAllowed)
}

export function entryAccessResult(
  email: string | null | undefined,
  isAllowed: (email: string) => boolean
): 'allowed' | 'sign-in' | 'denied' {
  if (!email) return 'sign-in'
  return isAllowed(email) ? 'allowed' : 'denied'
}
