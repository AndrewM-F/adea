import { afterEach, expect, test } from 'bun:test'
import type { PeerDevAnswer } from '@adea-ai/types/peer-dev-answer'
import type { AccountPeerLink } from '@adea-ai/workspace-ui/account-peer-link'
import { flush } from 'solid-js'

import { createRemoteRoam, pageShown } from '../src/lib/remote-roam'

const online = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
afterEach(() => {
  if (online) Object.defineProperty(globalThis, 'navigator', online)
})

/** A page whose visibility and network the test sets. */
function page(state: { visible: boolean; onLine: boolean }) {
  const target = new EventTarget()
  const doc = Object.assign(target, {})
  Object.defineProperty(doc, 'visibilityState', {
    get: () => (state.visible ? 'visible' : 'hidden'),
  })
  const before = { document: globalThis.document, window: globalThis.window }
  Object.assign(globalThis, { document: doc, window: target })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get onLine() {
        return state.onLine
      },
    },
  })
  return {
    set(next: Partial<typeof state>, event: string) {
      Object.assign(state, next)
      target.dispatchEvent(new Event(event))
    },
    restore: () => Object.assign(globalThis, before),
  }
}

test('nothing is followed while the page is hidden or has no network', async () => {
  const at = page({ visible: true, onLine: false })
  try {
    let resumed = 0
    const wait = pageShown().then(() => (resumed += 1))
    at.set({ visible: false, onLine: true }, 'online')
    await Bun.sleep(1)
    expect(resumed).toBe(0)
    at.set({ visible: true }, 'visibilitychange')
    await wait
    expect(resumed).toBe(1)
    await pageShown()
  } finally {
    at.restore()
  }
})

test('waiters for a hidden page share one listener set and release it once shown', async () => {
  const state = { visible: false, onLine: false }
  const target = new EventTarget()
  let visibilityListeners = 0
  let onlineListeners = 0
  const add = target.addEventListener.bind(target)
  const remove = target.removeEventListener.bind(target)
  target.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject) => {
    if (type === 'visibilitychange') visibilityListeners += 1
    if (type === 'online') onlineListeners += 1
    add(type, listener)
  }) as typeof target.addEventListener
  target.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject) => {
    if (type === 'visibilitychange') visibilityListeners -= 1
    if (type === 'online') onlineListeners -= 1
    remove(type, listener)
  }) as typeof target.removeEventListener
  const doc = Object.assign(target, {})
  Object.defineProperty(doc, 'visibilityState', {
    get: () => (state.visible ? 'visible' : 'hidden'),
  })
  const before = { document: globalThis.document, window: globalThis.window }
  Object.assign(globalThis, { document: doc, window: target })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get onLine() {
        return state.onLine
      },
    },
  })
  try {
    const waits = [pageShown(), pageShown(), pageShown()]
    expect(visibilityListeners).toBe(1)
    expect(onlineListeners).toBe(1)
    state.visible = true
    state.onLine = true
    target.dispatchEvent(new Event('visibilitychange'))
    await Promise.all(waits)
    expect(visibilityListeners).toBe(0)
    expect(onlineListeners).toBe(0)
  } finally {
    Object.assign(globalThis, before)
  }
})

const refused = (reason: 'host_offline' | 'busy') =>
  ({ kind: 'refused', reason, code: 'X' }) as unknown as PeerDevAnswer

test('a machine that stops answering is away until it answers again', async () => {
  let answer: PeerDevAnswer
  const link = { machines: async () => [], send: async () => answer } as unknown as AccountPeerLink
  const roam = createRemoteRoam({
    link: async () => link,
    shown: async () => {},
    ownCode: async () => '',
  })
  const connection = await roam.connect('w1', 'm1')
  const call = async () => {
    await connection.call('sessions.machines', {}).catch(() => undefined)
    flush()
    return roam.away('w1', 'm1')
  }

  answer = refused('host_offline')
  expect(await call()).toBe(true)
  expect(roam.away('w1', 'm2')).toBe(false)
  answer = { kind: 'answered', status: 200, body: { ok: {} } } as unknown as PeerDevAnswer
  expect(await call()).toBe(false)
  // Its own limits are not an absence.
  answer = refused('host_offline')
  await call()
  answer = refused('busy')
  expect(await call()).toBe(true)
})

test('a machine that asks its person about this device gives the code to compare', async () => {
  let reason = 'pending'
  const link = {
    machines: async () => [{ machineId: 'm1', name: 'vm', state: 'online' }],
    send: async () => ({ kind: 'refused', reason, code: 'X' }),
  } as unknown as AccountPeerLink
  const roam = createRemoteRoam({
    link: async () => link,
    shown: async () => {},
    ownCode: async (workspaceId) => `CODE-${workspaceId}`,
  })
  expect(await roam.standing('w1', 'm1')).toEqual({ state: 'asking', name: 'vm', code: 'CODE-w1' })
  // One that was refused is not asked about again, so there is no code to wait on.
  reason = 'revoked'
  expect(await roam.standing('w1', 'm1')).toEqual({ state: 'closed', name: 'vm' })
})
