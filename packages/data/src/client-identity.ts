const identities = new WeakMap<object, number>()
let nextIdentity = 0

/**
 * A number naming one API client object for as long as it lives. Query keys carry it when a cached
 * answer is scoped to the client's authority: a replaced client (a reconnect, another signed
 * client for the same workspace) must not read the previous client's entries.
 */
export function clientIdentity(client: object): number {
  let identity = identities.get(client)
  if (identity === undefined) {
    identity = ++nextIdentity
    identities.set(client, identity)
  }
  return identity
}
