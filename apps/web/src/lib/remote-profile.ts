import { remoteClient } from './remote-client'

/**
 * Who is signed in, for the shell's account button and the account page. The name is the one from
 * Settings › Account; the sign-in's own stands in while the account does not answer.
 */
export async function readRemoteProfile() {
  const { createAuthClientAdapter } = await import('@adea-ai/auth/client')
  const profile = (await createAuthClientAdapter().getSession())?.profile
  if (!profile) return null
  const displayName = await remoteClient()
    .getAccountProfile()
    .then(({ profile: account }) => account.displayName ?? account.name)
    .catch(() => null)
  // An account without a name is called by its email, which the profile already has.
  return displayName && displayName !== profile.email ? { ...profile, displayName } : profile
}
