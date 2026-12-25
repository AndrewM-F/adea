// Nobody can see or stop a reply once its conversation is deleted, so deleting stops it first.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { stopConversationTurns } = await import('../../src/stop-deleted-conversation')

beforeAll(() => GlobalRegistrator.register())
beforeEach(() => clearRecordedToasts())
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const channel = { id: 'c1', workspaceId: 'w' }
function host(states: readonly string[], cancel: () => Promise<unknown> = async () => ({})) {
  const stopped: string[] = []
  const client = {
    getChannelLeadTurns: async () => ({
      leadTurns: states.map((state) => ({ intentId: state, state })),
    }),
    cancelLeadTurn: async (_workspace: string, intentId: string) => {
      stopped.push(intentId)
      return cancel()
    },
  } as never
  return { client, stopped }
}

test('only the replies still running are stopped', async () => {
  const { client, stopped } = host(['prepared', 'running', 'completed', 'awaiting_input'])
  await stopConversationTurns(client, channel)
  expect(stopped).toEqual(['running', 'awaiting_input'])
  expect(recordedTitles()).toEqual([])
})

test('a machine that refuses or never answers does not hold the delete back', async () => {
  const refused = host(['running'], () => Promise.reject(new Error('offline')))
  await stopConversationTurns(refused.client, channel)
  expect(recordedTitles()).toEqual(['A reply in the deleted conversation may still be running'])
  const silent = host(['running'], () => Promise.withResolvers<never>().promise)
  await stopConversationTurns(silent.client, channel, 20)
  expect(silent.stopped).toEqual(['running'])
})
