import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { createRoot, createSignal } = await import('solid-js')
const { relaySessionAccess, useRelayAccess } = await import('../../src/relay-access')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const reader = (state: 'pending' | 'confirm_primary' | 'approved', keyring: unknown) => {
  const paths: string[] = []
  const read = relaySessionAccess(
    {
      relayJson: async <T>(path: string) => {
        paths.push(path)
        return { keyring } as T
      },
    },
    'ws 1',
    async () => ({ approval: async () => ({ state }) as never })
  )
  return { read, paths }
}

test('a pending browser waits only when the workspace has a keyring to share', async () => {
  const sealed = reader('pending', { entries: [] })
  expect(await sealed.read()).toBe('pending')
  expect(sealed.paths).toEqual(['/v1/workspaces/ws%201/relay/keyring'])
  expect(await reader('pending', null).read()).toBeNull()
})

test('an approved or confirming browser reads its state without a keyring read', async () => {
  const approved = reader('approved', null)
  expect(await approved.read()).toBe('approved')
  expect(approved.paths).toEqual([])
  expect(await reader('confirm_primary', null).read()).toBe('confirm_primary')
})

test('the hook shows the state, and a workspace that seals nothing shows none', async () => {
  await createRoot(async (dispose) => {
    // A function given to createSignal is a compute, so the reader is returned from one.
    const [read, setRead] = createSignal<(() => Promise<'pending' | null>) | undefined>(
      () => async () => 'pending'
    )
    const state = useRelayAccess(read)
    await settle()
    expect(state()).toBe('pending')
    setRead(() => async () => null)
    await settle()
    expect(state()).toBeUndefined()
    setRead(undefined)
    await settle()
    expect(state()).toBeUndefined()
    dispose()
  })
})

test('a read that fails shows nothing', async () => {
  await createRoot(async (dispose) => {
    const called = Promise.withResolvers<void>()
    let readCalls = 0
    const state = useRelayAccess(() => async () => {
      readCalls++
      called.resolve()
      throw new Error('relay unreachable')
    })
    await called.promise
    await settle()
    expect(readCalls).toBe(1)
    expect(state()).toBeUndefined()
    dispose()
  })
})

const show = async (visibility: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: visibility })
  document.dispatchEvent(new Event('visibilitychange'))
  await settle()
}

test('a waiting browser reads again when its tab is shown, and never once it is approved', async () => {
  await createRoot(async (dispose) => {
    const answers = ['pending', 'approved'] as const
    let reads = 0
    const state = useRelayAccess(() => async () => answers[reads++] ?? 'pending')
    await settle()
    expect(state()).toBe('pending')
    await show('hidden')
    expect(reads).toBe(1)
    await show('visible')
    expect(reads).toBe(2)
    expect(state()).toBe('approved')
    await show('hidden')
    await show('visible')
    expect(reads).toBe(2)
    dispose()
  })
})

test('a browser that waits for approval keeps asking after one read fails', async () => {
  await createRoot(async (dispose) => {
    let reads = 0
    const state = useRelayAccess(() => async () => {
      reads++
      if (reads === 2) throw new Error('relay unreachable')
      return reads === 1 ? 'pending' : 'approved'
    })
    await settle()
    expect(state()).toBe('pending')
    await show('hidden')
    await show('visible')
    expect(reads).toBe(2)
    expect(state()).toBe('pending')
    await show('hidden')
    await show('visible')
    expect(state()).toBe('approved')
    dispose()
  })
})
