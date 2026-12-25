import { createAsyncResource } from '@adea-ai/state/async-resource'

import { onReconnect } from './offline/refetch'
import { remoteUserId } from './remote-client'

/** The signed-in account's Adea user id, asked for again when a page opened without a connection. */
export function useRemoteUserId() {
  const [userId, { refetch }] = createAsyncResource(remoteUserId)
  onReconnect(() => {
    if (!userId()) refetch()
  })
  return userId
}
