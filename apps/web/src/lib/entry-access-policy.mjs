/**
 * No framework, cookies, or environment access here. Keep the existing entry
 * policy identical for the Next page and the staged Start gateway.
 * @param {{ configured: boolean, resolveEmail: () => Promise<string | null | undefined>, isAllowed: (email: string) => boolean }} options
 * @returns {Promise<'allowed' | 'sign-in' | 'denied'>}
 */
export async function evaluateEntryAccess({ configured, resolveEmail, isAllowed }) {
  if (!configured) return 'allowed'
  let email
  try {
    email = await resolveEmail()
  } catch {
    return 'sign-in'
  }
  return entryAccessResult(email, isAllowed)
}

/** @param {string | null | undefined} email @param {(email: string) => boolean} isAllowed */
export function entryAccessResult(email, isAllowed) {
  if (!email) return 'sign-in'
  return isAllowed(email) ? 'allowed' : 'denied'
}
