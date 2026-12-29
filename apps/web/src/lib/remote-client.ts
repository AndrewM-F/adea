import { createApiClient } from '@adea-ai/api-client'

import { offlineStore } from './offline/current'
import { createOfflineFetch } from './offline/fetch'
import { readAgain, reportOffline, reportOnline } from './offline/status'

type RemoteClient = ReturnType<typeof createApiClient>

let client: RemoteClient | undefined

/**
 * The one API client the remote access pages share. Connecting a workspace's machine registers its
 * relay on the client, so every page has to read and decide through the same instance. Without a
 * network its reads answer with what this account kept here (`offline/fetch`).
 */
export function remoteClient(): RemoteClient {
  client ??= createApiClient({
    fetchImpl: createOfflineFetch({
      fetch: (url, init) => fetch(url, init),
      store: offlineStore(),
      onOnline: reportOnline,
      onOffline: reportOffline,
      onNewer: readAgain,
    }) as typeof fetch,
  })
  return client
}

let userId: Promise<string | undefined> | undefined

/**
 * The signed-in account's Adea user id, read once from the replay-safe workspace bootstrap. The
 * conversation surface uses it to offer Stop on the turns this person addressed. The bootstrap
 * would mint a temporary principal for a visitor with no session, so it runs only while the
 * account session holds.
 */
export function remoteUserId(): Promise<string | undefined> {
  userId ??= signedIn()
    .then((session) => (session ? remoteClient().bootstrapWorkspace() : null))
    .then((answer) => (answer && !answer.principal.temporary ? answer.principal.userId : undefined))
    .catch(() => undefined)
    .then((id) => {
      // A lost network reads as nobody too, so only an account is kept.
      if (!id) userId = undefined
      return id
    })
  return userId
}

async function signedIn(): Promise<boolean> {
  const { createAuthClientAdapter } = await import('@adea-ai/auth/client')
  return (await createAuthClientAdapter().readSession()) !== null
}

/** Any read tells whether the server is back; this one is the smallest every page needs. */
export const tryServer = () =>
  void remoteClient()
    .listWorkspaces()
    .catch(() => undefined)
