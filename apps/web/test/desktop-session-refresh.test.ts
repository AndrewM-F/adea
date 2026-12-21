import { expect, test } from 'bun:test'
import {
  createDesktopSessionManager,
  type DesktopSession,
  type DesktopSessionBroker,
} from '@adea-ai/auth/desktop'

import { withShellSessionRefresh } from '../src/lib/desktop-session-refresh'

const saved: DesktopSession = {
  credential: 'opaque-user-session-credential-0000001',
  expiresAt: '2030-01-01T00:00:00.000Z',
  sessionId: '018fc7c8-4a45-7e7c-9b92-3e5eafca4ed1',
}
const rotated: DesktopSession = { ...saved, credential: 'opaque-user-session-credential-0000002' }

function windowBroker(calls: string[]): DesktopSessionBroker {
  return {
    exchange: async () => {
      throw new Error('not used')
    },
    logout: async () => {},
    refresh: async (session) => {
      calls.push('window')
      return session
    },
    revoke: async () => {},
  }
}

function restoreWith(answer: () => Promise<unknown>) {
  const calls: string[] = []
  const cleared: unknown[] = []
  let stored: DesktopSession | null = saved
  const manager = createDesktopSessionManager({
    broker: withShellSessionRefresh(windowBroker(calls), async () => {
      calls.push('shell')
      return answer()
    }),
    vault: {
      clear: async (reason) => {
        cleared.push(reason)
        stored = null
      },
      load: async () => stored,
      save: async (session) => {
        stored = session
      },
    },
  })
  return { calls, cleared, stored: () => stored, restore: () => manager.restore() }
}

test('the window restores the session the shell refreshed and saved', async () => {
  const run = restoreWith(async () => ({ status: 'authenticated', session: rotated }))
  expect(await run.restore()).toEqual({ status: 'authenticated', session: rotated })
  expect(run.calls).toEqual(['shell'])
  expect(run.stored()).toEqual(rotated)
})

test('a shell that could not reach Adea keeps the sign-in, offline', async () => {
  const run = restoreWith(async () => ({ status: 'offline' }))
  expect(await run.restore()).toEqual({ reason: 'network_unavailable', status: 'offline' })
  expect(run.stored()).toEqual(saved)
})

test('only a refusal from Adea signs the window out, and says why', async () => {
  const run = restoreWith(async () => ({ status: 'refused', reason: 'revoked' }))
  expect(await run.restore()).toEqual({ ended: 'revoked', status: 'unauthenticated' })
  expect(run.stored()).toBeNull()
  expect(run.cleared).toEqual(['revoked'])

  const older = restoreWith(async () => ({ status: 'refused' }))
  expect(await older.restore()).toEqual({ ended: 'refused', status: 'unauthenticated' })
})

test('a refusal for an untrusted origin keeps the sign-in', async () => {
  const run = restoreWith(async () => ({ status: 'refused', reason: 'untrusted_origin' }))
  expect(await run.restore()).toEqual({ reason: 'network_unavailable', status: 'offline' })
  expect(run.stored()).toEqual(saved)
})

test('a shell without the command is refreshed from the window as before', async () => {
  const run = restoreWith(async () => {
    throw new Error('unknown command')
  })
  expect(await run.restore()).toEqual({ status: 'authenticated', session: saved })
  expect(run.calls).toEqual(['shell', 'window'])
})
