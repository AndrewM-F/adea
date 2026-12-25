import { createSignal } from 'solid-js'

import { readSignedIn } from './session'
import { createOfflineStore, type OfflineStore } from './store'

/** Counts the times an unsent message was added or taken away. */
const [changes, setChanges] = createSignal(0)
export const outboxChanges = changes

let store: OfflineStore | undefined

/** The one store of the account signed in here. */
export const offlineStore = (): OfflineStore =>
  (store ??= createOfflineStore({
    onOutbox: () => setChanges((count) => count + 1),
    owner: async () => {
      const signedIn = await readSignedIn()
      return signedIn && signedIn.owner
    },
  }))
