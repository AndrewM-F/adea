import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { RoamAgentOps } from '../../src/roam/areas'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { RoamAgentView } = await import('../../src/roam/agent-view')
const { fakeRoam, settle } = await import('./roam-fake')
const { chooseHeaderOption } = await import('./header-options')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => dispose?.())
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const press = (name: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click()

test('Review and Terminals open beside the conversation and read the session shown', async () => {
  const { roam, made, live } = fakeRoam<RoamAgentOps>({
    'roam.identity': () => ({ personId: 'me' }),
    'reviews.stack': () => ({ kind: 'none' }),
  })
  dispose = render(
    () => <RoamAgentView roam={roam} session="s1" conversation="1" title="T" />,
    document.body
  )
  expect(live('terminals.watch')).toEqual([])
  expect(live('reviews.comments')).toEqual([])

  await chooseHeaderOption('review')
  await until(() => made.some(({ op }) => op === 'reviews.stack'), 'the review')
  expect(made.find(({ op }) => op === 'reviews.stack')?.input).toEqual({ session: 's1' })

  await chooseHeaderOption('terminals')
  await until(() => live('terminals.watch').length === 1, 'the terminals')
  expect(live('terminals.watch')[0]!.input).toEqual({ session: 's1' })
  await until(() => live('reviews.comments').length === 0, 'the review to close')

  press('Close terminals')
  await until(() => live('terminals.watch').length === 0, 'the terminals to close')
})

test('the changes are read again when a run of the agent ends, and not before', async () => {
  const { roam, made, live } = fakeRoam<RoamAgentOps>({
    'roam.identity': () => ({ personId: 'me' }),
    'reviews.stack': () => ({ kind: 'none' }),
  })
  dispose = render(
    () => <RoamAgentView roam={roam} session="s1" conversation="1" title="T" />,
    document.body
  )
  const reads = () => made.filter(({ op }) => op === 'reviews.stack').length
  const say = async (working: boolean) => {
    live('conversation.watch')[0]!.handlers.onEvent({
      type: 'snapshot',
      entries: [],
      live: { working, parts: [], tools: [], compactions: [] },
      queue: [],
      figures: { spent: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } },
      may: { send: true, stop: true, compact: true },
      returned: [],
    })
    await settle()
  }
  await chooseHeaderOption('review')
  await until(() => reads() === 1, 'the review')
  await say(false)
  await say(true)
  expect(reads()).toBe(1)
  await say(false)
  expect(reads()).toBe(2)
})
