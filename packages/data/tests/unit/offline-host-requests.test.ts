// The desktop app's requests go to the shell on this computer, which answers with no network. A
// window that lost Wi-Fi must still read and write its local workspace.
import { afterEach, expect, test } from 'bun:test'
import { onlineManager, type QueryClient, useQueryClient } from '@tanstack/solid-query'
import { createComponent, createRoot, flush } from 'solid-js'

import { AgentHqQueryProvider, WorkspacePrincipalQueryProvider } from '../../src/provider'

afterEach(() => onlineManager.setOnline(true))

/** Draws what a provider returned, so its children mount. */
function read(value: unknown): void {
  if (typeof value === 'function') read((value as () => unknown)())
  else if (Array.isArray(value)) value.forEach(read)
}

/** The query client each provider gives its children, with `worksOffline` as the host sets it. */
function clients(worksOffline: boolean): { all: QueryClient[]; dispose: () => void } {
  const all: QueryClient[] = []
  const capture = () => {
    all.push(useQueryClient())
    return undefined
  }
  const dispose = createRoot((end) => {
    read(
      createComponent(AgentHqQueryProvider, {
        worksOffline,
        get children() {
          return [
            createComponent(capture, {}),
            createComponent(WorkspacePrincipalQueryProvider, {
              identity: null,
              worksOffline,
              get children() {
                return createComponent(capture, {})
              },
            }),
          ]
        },
      })
    )
    return end
  })
  flush()
  return { all, dispose }
}

async function askOffline(client: QueryClient): Promise<string[]> {
  const asked: string[] = []
  onlineManager.setOnline(false)
  // A held read is cancelled when the provider goes.
  client.query({ queryKey: ['local'], queryFn: () => asked.push('read') }).catch(() => undefined)
  void client
    .getMutationCache()
    .build(client, { mutationFn: async () => asked.push('write') })
    .execute(undefined)
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
  return asked.toSorted()
}

test('a host that answers without a network is asked while the window is offline', async () => {
  const { all, dispose } = clients(true)
  try {
    expect(all).toHaveLength(2)
    for (const client of all) {
      expect(await askOffline(client)).toEqual(['read', 'write'])
      // What failed meanwhile is read again once the connection is back.
      expect(client.defaultQueryOptions({ queryKey: ['local'] }).refetchOnReconnect).toBe(true)
    }
  } finally {
    dispose()
  }
})

test('the web app holds its reads until the browser is back online, and never a save', async () => {
  const { all, dispose } = clients(false)
  try {
    expect(all).toHaveLength(2)
    for (const client of all) expect(await askOffline(client)).toEqual(['write'])
  } finally {
    dispose()
  }
})
