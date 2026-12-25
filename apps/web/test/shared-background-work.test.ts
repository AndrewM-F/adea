import { expect, test } from 'bun:test'

import { ApiClientError } from '@adea-ai/api-client'
import type { AutomationsService, BackgroundWorkHold } from '@adea-ai/workspace-ui/platform'
import { sharedBackgroundWork } from '../src/lib/shared-background-work'

const agent = { id: 'octy', lead: true }

/** Adea's relay, with one member's rights over it. */
function relay() {
  let hold = { state: 'running', revision: 0, changedAt: null as string | null }
  const refuse = { read: 0, write: 0 }
  const client = {
    relayJson: async <T>(_path: string, init: RequestInit): Promise<T> => {
      const refused = init.method === 'PUT' ? refuse.write || refuse.read : refuse.read
      if (refused) throw new ApiClientError('refused', refused)
      if (init.method === 'PUT') {
        const change = JSON.parse(String(init.body))
        if (hold.revision > 0 && hold.revision !== change.expectedRevision)
          throw new ApiClientError('conflict', 409)
        hold = {
          state: change.state,
          revision: change.expectedRevision + 1,
          changedAt: '2026-12-25T00:20:42.000Z',
        }
      }
      return hold as T
    },
  }
  return { client, refuse }
}

/** One computer: its own agent host behind the shared hold. */
function computer(client: ReturnType<typeof relay>['client'], revision = 0, keptHere = false) {
  const host = {
    hold: { state: 'running', revision, lead: true, finishing: 0 } as BackgroundWorkHold,
    down: undefined as string | undefined,
  }
  const store = new Map<string, string>()
  const own = {
    background: async () => {
      if (host.down) throw new Error(host.down)
      return host.hold
    },
    setBackground: async (_w, _a, state, expected) => {
      if (host.down) throw new Error(host.down)
      if (expected !== host.hold.revision)
        throw new Error('AUTOMATION_BACKGROUND_REVISION_CONFLICT')
      return (host.hold = { ...host.hold, state, revision: expected + 1 })
    },
  } as Pick<AutomationsService, 'background' | 'setBackground'> as AutomationsService
  const service = sharedBackgroundWork(
    own,
    client,
    {
      get: (key) => store.get(key) ?? null,
      set: (key, value) => void store.set(key, value),
    },
    () => keptHere
  )
  return {
    host,
    read: () => service.background!('w', agent),
    set: (state: 'running' | 'paused', expected: number) =>
      service.setBackground!('w', agent, state, expected),
  }
}

test('a pause on one computer holds the other, and a resume there frees both', async () => {
  const { client } = relay()
  const laptop = computer(client, 5)
  const desk = computer(client, 2)
  const paused = await laptop.set('paused', (await laptop.read()).revision)
  expect(paused).toMatchObject({ state: 'paused', pausedAt: '2026-12-25T00:20:42.000Z' })
  expect(await desk.read()).toMatchObject({ state: 'paused', revision: paused.revision })
  // The other computer's own host holds its schedules too.
  expect(desk.host.hold.state).toBe('paused')
  await desk.set('running', paused.revision)
  expect(await laptop.read()).toMatchObject({ state: 'running' })
  expect([laptop.host.hold.state, desk.host.hold.state]).toEqual(['running', 'running'])
})

test('a change decided against an older revision is refused', async () => {
  const { client } = relay()
  const laptop = computer(client)
  const desk = computer(client)
  const shown = await desk.read()
  await laptop.set('paused', 0)
  await laptop.set('running', 1)
  await expect(desk.set('paused', shown.revision)).rejects.toThrow(
    'AUTOMATION_BACKGROUND_REVISION_CONFLICT'
  )
})

test('a shared pause holds queued tasks on a computer whose host cannot answer', async () => {
  const { client } = relay()
  const laptop = computer(client)
  const desk = computer(client)
  await laptop.set('paused', 0)
  desk.host.down = 'automations_unsupported'
  expect(await desk.read()).toMatchObject({ state: 'paused', finishing: 0 })
  await laptop.set('running', 1)
  await expect(desk.read()).rejects.toThrow('automations_unsupported')
})

test('while the shared hold cannot be read, only an own pause is known', async () => {
  const { client, refuse } = relay()
  const laptop = computer(client)
  await laptop.set('paused', 0)
  refuse.read = 503
  expect(await laptop.read()).toMatchObject({ state: 'paused' })
  refuse.read = 0
  await laptop.set('running', 1)
  refuse.read = 503
  await expect(laptop.read()).rejects.toThrow('refused')
})

test('signed out, or on an older server, the computer keeps its own hold', async () => {
  for (const status of [401, 404]) {
    const { client, refuse } = relay()
    refuse.read = status
    const laptop = computer(client, 3)
    expect(await laptop.set('paused', 3)).toMatchObject({ state: 'paused', revision: 4 })
    expect(await laptop.read()).toMatchObject({ state: 'paused', revision: 4 })
  }
})

test('a member who cannot pause for everyone pauses their own computer only', async () => {
  const { client, refuse } = relay()
  const owner = computer(client)
  const member = computer(client)
  await owner.set('paused', 0)
  await owner.set('running', 1)
  refuse.write = 404
  await member.read()
  expect(await member.set('paused', 2)).toMatchObject({ state: 'paused' })
  expect(await member.read()).toMatchObject({ state: 'paused' })
  expect(await owner.read()).toMatchObject({ state: 'running' })
})

test('a workspace kept on this computer answers from its own hold while Adea is unreachable', async () => {
  const { client, refuse } = relay()
  refuse.read = 502
  const here = computer(client, 3, true)
  expect(await here.read()).toMatchObject({ state: 'running', revision: 3 })
  expect(await here.set('paused', 3)).toMatchObject({ state: 'paused', revision: 4 })
  expect(await here.set('running', 4)).toMatchObject({ state: 'running', revision: 5 })
  // A hosted workspace's shared pause cannot be read now, so its queued work waits.
  await expect(computer(client, 3).read()).rejects.toThrow('refused')
})
