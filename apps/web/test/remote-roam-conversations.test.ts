import { expect, test } from 'bun:test'
import { flush } from 'solid-js'
import { RoamError, type RoamWatchHandlers } from '@adea-ai/types/roam'

import {
  createRoamConversations,
  roamChannelId,
  roamSessionAt,
  withRoamConversations,
} from '../src/lib/remote-roam-conversations'

type Handlers = RoamWatchHandlers<{
  sessions: { id: string; name: string; touchedAt: number; status?: string }[]
}>

const settle = async () => {
  await Bun.sleep(1)
  flush()
}

function account() {
  const watching = new Map<string, Handlers>()
  const called: unknown[][] = []
  const list = createRoamConversations({
    workspaces: async () => [
      { id: 'w1', name: 'Home' },
      { id: 'w2', name: 'Work' },
    ],
    machines: async (workspaceId) => {
      if (workspaceId === 'w2') throw new Error('this browser is not approved there')
      return [{ machineId: 'account:one' }, { machineId: 'account:two' }]
    },
    connect: async (_workspaceId, machineId) => ({
      async call(op, input) {
        called.push([machineId, op, input])
        return undefined as never
      },
      watch(_op, _input, handlers) {
        watching.set(machineId, handlers as unknown as Handlers)
        return () => watching.delete(machineId)
      },
    }),
  })
  return { list, watching, called }
}

test('a Roam conversation has an address of its own, and no other address is taken for one', () => {
  const at = { machineId: 'account:3f2b', session: '01a2aa82-a18a.x' }
  expect(roamSessionAt(roamChannelId(at))).toEqual(at)
  expect(roamSessionAt('chn_01ABC')).toBeUndefined()
  expect(roamSessionAt('roam.')).toBeUndefined()
})

test('lists follow every machine that offers Roam, and one workspace out of reach hides no other', async () => {
  const { list, watching } = account()
  expect(list.rows()).toEqual([])
  const stop = list.follow()
  await settle()
  expect([...watching.keys()]).toEqual(['account:one', 'account:two'])
  watching.get('account:one')!.onEvent({ sessions: [{ id: 's1', name: 'Plan', touchedAt: 1_000 }] })
  watching.get('account:two')!.onEvent({ sessions: [{ id: 's2', name: 'Trip', touchedAt: 3_000 }] })
  await settle()
  const old = {
    workspaceId: 'w2',
    workspaceName: 'Work',
    channelId: 'chn_1',
    title: 'Budget',
    savedTitle: 'Budget',
    kind: 'project',
    version: 1,
    unread: false,
    updatedAt: new Date(2_000).toISOString(),
  } as const
  expect(withRoamConversations([old], list.rows()).map(({ title }) => title)).toEqual([
    'Trip',
    'Budget',
    'Plan',
  ])
  expect(list.rows()[0]).toMatchObject({
    workspaceId: 'w1',
    workspaceName: 'Home',
    channelId: 'roam.account:one.s1',
  })
  stop()
})

test('one watch serves every list on screen; the last to leave ends it and the rows stay', async () => {
  const { list, watching } = account()
  const [drawer, rail] = [list.follow(), list.follow()]
  await settle()
  watching.get('account:one')!.onEvent({ sessions: [{ id: 's1', name: 'Plan', touchedAt: 1_000 }] })
  await settle()
  drawer()
  drawer()
  expect(watching.size).toBe(2)
  rail()
  expect(watching.size).toBe(0)
  expect(list.rows()).toHaveLength(1)
})

test('a list closed before its machines answered follows none of them', async () => {
  const { list, watching } = account()
  list.follow()()
  await settle()
  expect(watching.size).toBe(0)
})

test('conversations leave the list when access ends, and stay when only the connection does', async () => {
  const { list, watching } = account()
  list.follow()
  await settle()
  for (const [id, handlers] of watching)
    handlers.onEvent({ sessions: [{ id, name: id, touchedAt: 1_000 }] })
  watching.get('account:one')!.onEnd?.(new RoamError('forbidden', 'revoked'))
  watching.get('account:two')!.onEnd?.(new RoamError('unavailable'))
  await settle()
  expect(list.rows().map(({ title }) => title)).toEqual(['account:two'])
})

test('a conversation is renamed and deleted on the machine that keeps it, and nowhere else', async () => {
  const { list, watching, called } = account()
  list.follow()
  await settle()
  watching.get('account:two')!.onEvent({
    sessions: [{ id: 's2', name: 'Trip', touchedAt: 1_000, status: 'unread' }],
  })
  await settle()
  expect(called).toEqual([])
  const [row] = list.rows()
  expect(row).toMatchObject({ title: 'Trip', savedTitle: 'Trip', unread: true })
  await list.rename(row!, 'Holiday')
  await list.remove(row!)
  expect(called).toEqual([
    ['account:two', 'sessions.rename', { session: 's2', name: 'Holiday' }],
    ['account:two', 'sessions.remove', { session: 's2' }],
  ])
  await expect(list.remove({ ...row!, channelId: 'chn_1' })).rejects.toThrow()
  expect(called).toHaveLength(2)
})
