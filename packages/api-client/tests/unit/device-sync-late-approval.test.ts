import { expect, test } from 'bun:test'

import { generateRelaySigningKeyPair } from '@adea-ai/runtime-gateway-protocol/device-relay'
import { newSyncItemId } from '@adea-ai/runtime-gateway-protocol/device-sync'

import { syncWorld } from './support/device-sync-server'

/** Runs `act` when a log page is asked for, once: after the pull read its keyring. */
function beforeLogPage(w: Awaited<ReturnType<typeof syncWorld>>, act: () => Promise<unknown>) {
  const serve = w.server.fetch
  let pending: typeof act | undefined = act
  return Object.assign(w.server, {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const run = pending
      if (run && String(input).endsWith('/sync/log')) {
        pending = undefined
        await run()
      }
      return serve(input, init)
    }) as typeof fetch,
  })
}

// A pull that moved past the entry would never read it again: the file would be missing on this
// device for good, with only a code in the log.
test('a write by a device approved while a pull runs is read, not skipped for good', async () => {
  const w = await syncWorld()
  const added = await generateRelaySigningKeyPair('device')
  const itemId = newSyncItemId()
  const writer = w.client(added)
  beforeLogPage(w, async () => {
    await w.approve(added)
    await writer.putObject('files', itemId, new TextEncoder().encode('from the new machine'), {
      path: 'hello.txt',
    })
  })
  const pulled = await w.client(w.keys.laptop).pull(0)
  expect(pulled.rejected).toEqual([])
  expect(pulled.entries.map((entry) => entry.itemId)).toEqual([itemId])
})

test('an author no keyring lists is still refused, and the entries after it are read', async () => {
  const w = await syncWorld()
  const reader = w.client(w.keys.laptop)
  const writer = w.client(w.keys.primary)
  const put = (path: string) =>
    writer.putObject('files', newSyncItemId(), new TextEncoder().encode(path), { path })
  await put('one.txt')
  await put('two.txt')
  const stranger = await generateRelaySigningKeyPair('device')
  w.server.log[0] = { ...w.server.log[0]!, authorKeyId: stranger.keyId }
  const pulled = await reader.pull(0)
  expect(pulled.rejected.map(({ seq, code }) => ({ seq, code }))).toEqual([
    { seq: 1, code: 'SYNC_AUTHOR_UNKNOWN' },
  ])
  expect(pulled.entries).toHaveLength(1)
  expect(pulled.cursor).toBe(2)
})
