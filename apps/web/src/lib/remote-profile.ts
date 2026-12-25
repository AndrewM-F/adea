/** Who is signed in, for the shell's account button and the account page. */
export async function readRemoteProfile() {
  const { createAuthClientAdapter } = await import('@adea-ai/auth/client')
  return (await createAuthClientAdapter().getSession())?.profile ?? null
}
