// The desktop's Synced library: the shell's replies become the reader the Synced section draws
// from. Bytes arrive as base64 and are decoded here; a machine that cannot read the log yet is a
// typed refusal, not a failure.
import { expect, test } from 'bun:test'
import type { SyncedSnapshot } from '@adea-ai/api-client/synced-library'

import type { SyncedBridge } from '../../src/platform'
import { SyncedUnavailableError, syncedLibraryFromBridge } from '../../src/synced-bridge'

const snapshot: SyncedSnapshot = {
  items: [],
  waitingForKey: false,
  rejected: 0,
  lastWrite: {},
  authors: {},
}

function bridge(over: Partial<SyncedBridge> = {}): SyncedBridge {
  return {
    refresh: async () => ({ available: true, snapshot }),
    open: async () => ({ kind: 'text', text: 'hello', truncated: false }),
    download: async () => ({ bytes: Buffer.from([1, 2, 3]).toString('base64') }),
    ...over,
  }
}

test('a refresh returns the shell snapshot', async () => {
  expect(await syncedLibraryFromBridge(bridge()).refresh()).toBe(snapshot)
})

test('a machine with sync off or starting is a typed refusal the section can word', async () => {
  for (const reason of ['off', 'starting'] as const) {
    const library = syncedLibraryFromBridge(
      bridge({ refresh: async () => ({ available: false, reason }) })
    )
    const error = await library.refresh().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SyncedUnavailableError)
    expect((error as SyncedUnavailableError).reason).toBe(reason)
  }
})

test('text opens as text, and image and file bytes are decoded from base64', async () => {
  const library = syncedLibraryFromBridge(
    bridge({
      open: async (id) =>
        id === 'txt'
          ? { kind: 'text', text: 'hello', truncated: true }
          : {
              kind: 'image',
              contentType: 'image/png',
              bytes: Buffer.from([9, 8]).toString('base64'),
            },
    })
  )
  expect(await library.open({ id: 'txt' })).toEqual({
    kind: 'text',
    text: 'hello',
    truncated: true,
  })
  expect(await library.open({ id: 'img' })).toEqual({
    kind: 'image',
    contentType: 'image/png',
    bytes: new Uint8Array([9, 8]),
  })
  expect(await library.download({ id: 'img' })).toEqual(new Uint8Array([1, 2, 3]))
})

test('only the id of an item goes to the shell', async () => {
  const asked: string[] = []
  const library = syncedLibraryFromBridge(
    bridge({
      open: async (id) => {
        asked.push(id)
        return { kind: 'text', text: '', truncated: false }
      },
    })
  )
  await library.open({ id: 'sen_1', name: '../../etc/passwd', contentType: 'text/html' } as never)
  expect(asked).toEqual(['sen_1'])
})
