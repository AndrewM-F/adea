// Which account this computer's running terminals belong to. A sign-in as somebody else ends the
// earlier account's terminals; signing in to the same account again (after its session ended, or
// for a new credential) and switching workspaces must not. The saved session cannot tell those
// apart, since every sign-in makes a new one, so an account is known by its personal workspace.
export function createTerminalAccount(current: string | undefined) {
  let account = current
  return {
    /** The account left. What the next sign-in finds here is signed-out work, which it carries. */
    signedOut(): void {
      account = undefined
    },
    /** Notes the account now signed in, and answers whether it replaced a different one. */
    became(next: string | undefined): boolean {
      // An account that cannot be told yet proves nothing, so nothing is ended for it.
      if (next === undefined) return false
      const replaced = account !== undefined && account !== next
      account = next
      return replaced
    },
  }
}
